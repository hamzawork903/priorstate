/**
 * One backup run: read changes from a connector, write what actually changed
 * to the store, find deletions, and leave a manifest behind.
 *
 * The rules that shape it, in order of how much damage breaking them does:
 *
 * 1. A cursor is never saved before the records it covers are written. Saved
 *    first, an interrupted run skips those records and no later run goes back.
 * 2. A run that stops early says so. "incomplete" is a status, not a failure,
 *    and partial data is never recorded as a complete backup.
 * 3. A record is only written when its content hash changes. Vendors touch
 *    timestamps constantly; storing a version for each would bury the real
 *    changes and make every detector useless.
 * 4. A deletion the vendor confirms is recorded as confirmed. A record that
 *    merely stopped appearing is recorded as missing, because it may have been
 *    moved, filtered or hidden by a permission change.
 */
import { hostname } from "node:os";
import type { Connector, FetchedRecord, TypeInfo } from "../connectors/types.js";
import { attachmentFrom } from "../connectors/types.js";
import { HttpError, QuotaExhaustedError } from "../connectors/http.js";
import type { Attachment, ConnectorState, Manifest, RunStatus, TypeCounts } from "./format.js";
import { FORMAT_VERSION, toJsonBytes } from "./format.js";
import type { ActorCount, RunSummary } from "./detect.js";
import type { FieldSummary } from "./diff.js";
import { diffFields, FieldTally } from "./diff.js";
import { contentHashExcluding } from "./hash.js";
import { timestampForPath } from "./paths.js";
import type { Store, WrittenFile } from "../store/store.js";
import { RunLock, LockLostError } from "../store/lock.js";

export const TOOL = "saas-backup";

/**
 * How far before the last deletion scan the next one starts. Covers clock
 * skew between the vendor and this host, and a vendor that dates a deletion
 * slightly before it becomes visible.
 */
export const DELETION_SCAN_REWIND_MS = 24 * 60 * 60 * 1000;

export interface RunOptions {
  store: Store;
  connector: Connector;
  /** Overridden in tests. */
  now?: () => Date;
  /**
   * Run a full listing to find records that vanished without the vendor
   * reporting it. Expensive, so by default it runs only when the connector
   * cannot list deletions itself.
   */
  fullListing?: "auto" | "always" | "never";
  /**
   * Download attachments and store them by content hash. "never" keeps the
   * metadata and skips the bytes, for a store that would otherwise be mostly
   * other people's files.
   */
  attachments?: "auto" | "never";
  /**
   * Snapshot the vendor's configuration: pipelines, property definitions,
   * issue types, statuses. "never" skips it.
   */
  config?: "auto" | "never";
  /**
   * Asked between pages. Returning true stops the run at a clean point: a
   * container killed mid-run should release its lock and record what it
   * stored, not leave the store locked and the cursors ahead of the data.
   */
  shouldStop?: () => boolean;
  /** Save cursors every this many records. A crash loses at most this much work. */
  checkpointEvery?: number;
  /** Progress, for the CLI. Called often; it must not throw. */
  onProgress?: (progress: Progress) => void;
  /** Injected so tests do not wait on the lock's real clock. */
  lock?: RunLock;
}

export interface Progress {
  type: string;
  read: number;
  written: number;
}

/** What one run did, per type. This is what the detectors read. */
export interface TypeResult extends TypeCounts {
  type: string;
  /** Records stored for this type before the run. Shares are measured against it. */
  totalBefore: number;
  /** Ids whose content changed, for the detectors. */
  changedIds: string[];
  createdIds: string[];
  deletedIds: string[];
  missingIds: string[];
  /** Per field: how many records changed it, and how concentrated the new values were. */
  fields: FieldSummary[];
  /** Who made the changes, where the vendor reports it. */
  actors: ActorCount[];
  /**
   * True when the actors were counted from a sample of the changed records
   * rather than all of them. Reported, never hidden: a share drawn from a
   * sample is an estimate and the finding has to say so.
   */
  actorsSampled: boolean;
  actorSampleSize: number;
}

/**
 * How many changed records are asked about when attributing changes to actors.
 *
 * Vendors return change history one record at a time, so attributing a
 * 50,000-record run would cost 50,000 requests. A sample answers "did one
 * actor do nearly all of this" without that.
 */
export const ACTOR_SAMPLE_SIZE = 200;

export interface RunResult {
  runId: string;
  status: RunStatus;
  startedAt: Date;
  finishedAt: Date;
  connector: string;
  types: TypeResult[];
  notes: string[];
  manifest: Manifest;
}

const EMPTY_COUNTS = { created: 0, updated: 0, unchanged: 0, missing: 0, deleted: 0 };

export async function runBackup(options: RunOptions): Promise<RunResult> {
  const { store } = options;
  const now = options.now ?? (() => new Date());
  const checkpointEvery = options.checkpointEvery ?? 500;

  const startedAt = now();
  const runId = timestampForPath(startedAt);
  const notes: string[] = [];

  const lock = options.lock ?? new RunLock(store.backend, runId, { now });
  await lock.acquire();

  const stale = lock.tookOverFrom;
  if (stale !== undefined) {
    // Not silent: a lock left behind means a previous run ended badly, and its
    // cursors may be behind what it actually wrote.
    notes.push(
      `took over a stale lock from run ${stale.runId} on ${stale.host}; ` +
        "that run did not finish, so some records may be re-read",
    );
  }

  try {
    return await runInsideLock({ ...options, now, checkpointEvery }, { runId, startedAt, notes, lock });
  } finally {
    await lock.release();
  }
}

interface Inner {
  runId: string;
  startedAt: Date;
  notes: string[];
  lock: RunLock;
}

async function runInsideLock(
  options: RunOptions & { now: () => Date; checkpointEvery: number },
  inner: Inner,
): Promise<RunResult> {
  const { store, connector, now, checkpointEvery } = options;
  const { runId, startedAt, notes, lock } = inner;

  const state: ConnectorState = (await store.readState(connector.info.id)) ?? {
    connector: connector.info.id,
    updatedAt: startedAt.toISOString(),
    cursors: {},
    lastFullListing: {},
  };

  const files: WrittenFile[] = [];
  const results: TypeResult[] = [];
  let status: RunStatus = "complete";

  for (const type of connector.info.types) {
    const result: TypeResult = {
      type: type.name,
      ...EMPTY_COUNTS,
      totalBefore: 0,
      changedIds: [],
      createdIds: [],
      deletedIds: [],
      missingIds: [],
      fields: [],
      actors: [],
      actorsSampled: false,
      actorSampleSize: 0,
    };
    // Pushed even when skipped, so the manifest shows a type with no counts
    // rather than omitting it. A missing type reads as "nothing to back up".
    results.push(result);

    if (status !== "complete") {
      // Stopped on an earlier type. Do not start another: the cursor for this
      // one stays where it is and the next run picks it up.
      notes.push(`${type.name} was not read; the run stopped earlier`);
      continue;
    }

    const tally = new FieldTally();
    const base = {
      store,
      connector,
      type,
      state,
      result,
      files,
      now,
      tally,
      notes,
      attachments: options.attachments ?? "auto",
      shouldStop: options.shouldStop,
    };

    try {
      // Counted before anything is written, so a share is measured against
      // what was there, not against what this run has already added.
      result.totalBefore = await countStored(store, connector.info.id, type.name);

      await readChanges({
        ...base,
        checkpointEvery,
        lock,
        onProgress: options.onProgress,
      });
      await findDeletions({ ...base, notes, mode: options.fullListing ?? "auto" });
      await attributeActors(base);
    } catch (error) {
      status = stopStatus(error, type.name, notes);
      if (status === "failed") break;
    } finally {
      result.fields = tally.summarise();
    }
  }

  // Configuration last, and only when the records it describes were read.
  // A property definition is worth little without the records using it, and
  // an interrupted run has better things to spend its remaining quota on.
  if (status === "complete" && (options.config ?? "auto") !== "never") {
    try {
      await snapshotConfig({ store, connector, state, files, now, notes });
    } catch (error) {
      // Not a failed backup: the records are stored, and most of these
      // endpoints need rights a backup account should not have.
      notes.push(
        `configuration was not snapshotted: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // The state is saved inside the loop as work completes, and once more here
  // so a full listing time or a final page is not lost.
  state.updatedAt = now().toISOString();
  await store.putState(state);

  const previousRunId = (await store.listRunIds()).filter((id) => id !== runId).at(-1) ?? null;
  const previousManifestHash =
    previousRunId === null ? null : await store.manifestHash(previousRunId);

  const finishedAt = now();
  const manifest: Manifest = {
    format: FORMAT_VERSION,
    runId,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    tool: `${TOOL} (${hostname()})`,
    status,
    previousRunId,
    previousManifestHash,
    files,
    counts: { [connector.info.id]: Object.fromEntries(results.map((r) => [r.type, counts(r)])) },
    ...(notes.length === 0 ? {} : { notes }),
  };

  await store.putManifest(manifest);
  await store.putRunFile(runId, "changes.json", toJsonBytes(changesFile(connector.info.id, results)));

  return {
    runId,
    status,
    startedAt,
    finishedAt,
    connector: connector.info.id,
    types: results,
    notes,
    manifest,
  };
}

/**
 * Decide what a thrown error means for the run.
 *
 * A quota is not a failure: the vendor is asking us to stop, the cursor is
 * already saved, and the next run continues from there. Recording it as a
 * complete backup would be the real fault.
 */
function stopStatus(error: unknown, type: string, notes: string[]): RunStatus {
  if (error instanceof QuotaExhaustedError) {
    notes.push(`stopped reading ${type}: the vendor's rate limit was not clearing`);
    return "incomplete";
  }
  if (error instanceof StopRequestedError) {
    notes.push(`stopped reading ${type}: this run was asked to stop`);
    return "incomplete";
  }
  if (error instanceof LockLostError) {
    notes.push(`stopped reading ${type}: another run took this store's lock`);
    return "failed";
  }
  notes.push(`stopped reading ${type}: ${error instanceof Error ? error.message : String(error)}`);
  return "failed";
}

interface TypeContext {
  store: Store;
  connector: Connector;
  type: TypeInfo;
  state: ConnectorState;
  result: TypeResult;
  files: WrittenFile[];
  now: () => Date;
  tally: FieldTally;
  notes: string[];
  attachments: "auto" | "never";
  shouldStop?: (() => boolean) | undefined;
}

/**
 * Snapshot the vendor's configuration.
 *
 * Written in full, with no diffing: these objects are small and change rarely.
 * An identical snapshot is not written again, so a store backed up every
 * fifteen minutes does not accumulate 96 copies of the same list each day.
 */
async function snapshotConfig(ctx: {
  store: Store;
  connector: Connector;
  state: ConnectorState;
  files: WrittenFile[];
  now: () => Date;
  notes: string[];
}): Promise<void> {
  const { store, connector, state, files, now } = ctx;
  const hashes = (state.configHashes ??= {});
  const fetchedAt = now();

  for await (const object of connector.snapshotConfig()) {
    const key = `${connector.info.id}/${object.name}`;
    const hash = contentHashExcluding(object.data, []);
    if (hashes[key] === hash) continue;

    files.push(await store.putConfig(connector.info.id, fetchedAt, object.name, object.data));
    hashes[key] = hash;
  }
}

/** How many records are stored for a type right now. */
async function countStored(store: Store, connector: string, type: string): Promise<number> {
  let count = 0;
  for await (const id of store.listRecordIds(connector, type)) {
    if (id !== "") count += 1;
  }
  return count;
}

/**
 * Attribute this run's changes to actors, from a sample of the records that
 * changed.
 *
 * Only a sample, because vendors return change history one record at a time:
 * attributing a 50,000-record run would cost 50,000 requests. The sample is
 * enough to answer "did one actor do nearly all of this", and the result says
 * plainly that it came from a sample.
 */
async function attributeActors(ctx: TypeContext): Promise<void> {
  const { connector, type, result } = ctx;
  if (!connector.info.capabilities.reportsActor || !connector.fetchChangeHistory) return;

  // Updates only. A record stored for the first time is not a change somebody
  // made; counting creations would make every first run look like one actor
  // rewrote the entire portal.
  const changed = result.changedIds;
  if (changed.length === 0) return;

  const sample = changed.slice(0, ACTOR_SAMPLE_SIZE);
  result.actorsSampled = sample.length < changed.length;
  result.actorSampleSize = sample.length;

  const history = await connector.fetchChangeHistory(type.name, sample);
  const counts = new Map<string, ActorCount>();

  for (const entries of history.values()) {
    // One entry per record, not per field: a person who edited six fields on
    // one record made one change, or every multi-field edit would look like a
    // spike.
    const newest = entries[0];
    if (newest === undefined) continue;

    const key = newest.actor.id ?? newest.actor.label ?? newest.actor.type;
    const existing = counts.get(key);
    if (existing) {
      existing.changes += 1;
    } else {
      counts.set(key, {
        actor: key,
        ...(newest.actor.label === undefined ? {} : { label: newest.actor.label }),
        ...(newest.actor.source === undefined ? {} : { source: newest.actor.source }),
        changes: 1,
      });
    }
  }

  result.actors = [...counts.values()].sort((a, b) => b.changes - a.changes);
}

async function readChanges(
  ctx: TypeContext & {
    checkpointEvery: number;
    lock: RunLock;
    onProgress?: ((progress: Progress) => void) | undefined;
  },
): Promise<void> {
  const { store, connector, type, state, files, now, lock } = ctx;

  const stored = state.cursors[type.name];
  const cursor = { modifiedAfter: stored === undefined ? null : new Date(stored) };

  let read = 0;
  let sinceCheckpoint = 0;

  for await (const page of connector.changes(type.name, cursor)) {
    for (const record of page.records) {
      await writeRecord(ctx, record);
      read += 1;
      sinceCheckpoint += 1;
    }

    // Only now, with the page's records written, may the cursor move.
    if (page.cursor.modifiedAfter !== null) {
      state.cursors[type.name] = page.cursor.modifiedAfter.toISOString();
    }

    if (sinceCheckpoint >= ctx.checkpointEvery || page.done) {
      // Confirm we still hold the lock before saving a cursor. A run that was
      // taken over must not move cursors the new run is also moving.
      await lock.refresh();
      state.updatedAt = now().toISOString();
      await store.putState(state);
      sinceCheckpoint = 0;
    }

    ctx.onProgress?.({ type: type.name, read, written: files.length });

    // Checked here and nowhere else: the page's records are written and its
    // cursor is saved, so stopping now loses nothing and the next run picks
    // up exactly where this one left off.
    if (ctx.shouldStop?.() === true) throw new StopRequestedError();
  }
}

/**
 * The host asked the run to stop — a SIGTERM from a container runtime or a
 * scheduler. Not a failure: the run stops at a clean point, records what it
 * stored, and reports "incomplete".
 */
export class StopRequestedError extends Error {
  constructor() {
    super("the run was asked to stop");
    this.name = "StopRequestedError";
  }
}

/** Write a record, but only if its content differs from what is stored. */
async function writeRecord(ctx: TypeContext, record: FetchedRecord): Promise<void> {
  const { store, connector, type, result, files, now } = ctx;

  const hash = contentHashExcluding(record.data, type.volatileFields);
  const current = await store.currentVersion(connector.info.id, type.name, record.id);

  if (current !== undefined && !current.deleted && current.contentHash === hash) {
    result.unchanged += 1;
    return;
  }

  // Only after the hash check: an unchanged record's attachments are already
  // stored, and downloading them again every run would cost more than the
  // data is worth.
  const attachments = await storeAttachments(ctx, record, current?.attachments);

  const written = await store.putVersion({
    connector: connector.info.id,
    type: type.name,
    id: record.id,
    fetchedAt: now(),
    modifiedAt: record.modifiedAt ?? null,
    apiVersion: connector.info.apiVersion,
    contentHash: hash,
    data: record.data,
    ...(record.changedBy === undefined ? {} : { changedBy: record.changedBy }),
    ...(record.related === undefined ? {} : { related: record.related }),
    ...(attachments === undefined ? {} : { attachments }),
  });
  files.push(written);

  if (current === undefined) {
    result.created += 1;
    result.createdIds.push(record.id);
    return;
  }

  // A record coming back after a tombstone counts as updated, not created:
  // its history is unbroken and the earlier versions are still there.
  result.updated += 1;
  result.changedIds.push(record.id);

  // Which fields moved, so "4,200 deals changed" can become "`amount` was set
  // to the same value on 4,200 deals". Only hashes of the new values are kept.
  ctx.tally.add(diffFields(current.data, record.data, type.volatileFields));
}

/**
 * Fetch and store a record's attachments, and return what to record on the
 * version.
 *
 * Attachments are stored by content hash, so the same file attached to twenty
 * issues costs one copy. A file already stored under the same vendor id is not
 * downloaded again: vendors give an attachment an immutable id and immutable
 * bytes, so the id is a safe answer to "is this the same file".
 *
 * A file the vendor no longer serves is left out, with a note. The rest of the
 * record is still worth storing, and failing the run over one dead link would
 * mean no backup at all.
 */
async function storeAttachments(
  ctx: TypeContext,
  record: FetchedRecord,
  previous: readonly Attachment[] | undefined,
): Promise<Attachment[] | undefined> {
  const { store, connector, files } = ctx;
  const refs = record.attachments;
  if (refs === undefined || refs.length === 0) return undefined;
  if (ctx.attachments === "never") return undefined;

  const fetchAttachment = connector.fetchAttachment?.bind(connector);
  if (fetchAttachment === undefined) return undefined;

  const alreadyStored = new Map(
    (previous ?? []).filter((a) => a.ref !== undefined).map((a) => [a.ref, a] as const),
  );

  const stored: Attachment[] = [];
  for (const ref of refs) {
    const known = alreadyStored.get(ref.ref);
    if (known !== undefined) {
      stored.push(known);
      continue;
    }

    let bytes: Uint8Array;
    try {
      bytes = await fetchAttachment(ref);
    } catch (error) {
      if (error instanceof HttpError && (error.isNotFound || error.isAuth)) {
        ctx.notes.push(
          `${ctx.type.name} ${record.id}: the attachment "${ref.name}" could not be read ` +
            `(${String(error.status)}); the record was stored without it`,
        );
        continue;
      }
      throw error;
    }

    const { sha256, written } = await store.putBlob(bytes);
    if (written !== undefined) files.push(written);
    stored.push(attachmentFrom(ref, sha256, bytes.length));
  }

  return stored.length === 0 ? undefined : stored;
}

/**
 * Find records that are gone.
 *
 * Two kinds, kept apart on purpose. A vendor that reports its deletions gives
 * a fact with a date. A record that merely stopped appearing in listings is
 * only "missing": it may have been moved, filtered out, or hidden by a
 * permission change, and calling that a deletion would raise false alarms on
 * exactly the tool people are meant to trust.
 */
async function findDeletions(
  ctx: TypeContext & { notes: string[]; mode: "auto" | "always" | "never" },
): Promise<void> {
  const { store, connector, type, state, result, notes, mode } = ctx;
  const listDeleted = connector.info.capabilities.listsDeleted
    ? connector.listDeleted?.bind(connector)
    : undefined;

  if (listDeleted) {
    const last = state.lastDeletionScan?.[type.name];
    // Rewound generously. Re-reading a deletion costs nothing, because a
    // tombstone is only written once; missing one is the failure this tool
    // exists to prevent, so the cutoff errs on the side of reading too much.
    const since =
      last === undefined ? null : new Date(Date.parse(last) - DELETION_SCAN_REWIND_MS);

    const startedScanAt = ctx.now();
    for await (const deleted of listDeleted(type.name, since)) {
      await writeTombstone(ctx, deleted.id, "confirmed", deleted.deletedAt);
    }
    (state.lastDeletionScan ??= {})[type.name] = startedScanAt.toISOString();
  }

  const wantsListing = mode === "always" || (mode === "auto" && listDeleted === undefined);
  if (!wantsListing) return;

  const live = new Set<string>();
  for await (const id of connector.listIds(type.name)) live.add(id);

  for await (const storedId of store.listRecordIds(connector.info.id, type.name)) {
    if (live.has(storedId)) continue;
    const current = await store.currentVersion(connector.info.id, type.name, storedId);
    if (current === undefined || current.deleted) continue;
    await writeTombstone(ctx, storedId, "missing", null);
  }

  (state.lastFullListing ??= {})[type.name] = ctx.now().toISOString();
  if (live.size === 0 && result.created === 0) {
    notes.push(`${type.name}: the full listing returned nothing; no deletions were recorded`);
  }
}

async function writeTombstone(
  ctx: TypeContext,
  id: string,
  kind: "confirmed" | "missing",
  deletedAt: Date | null,
): Promise<void> {
  const { store, connector, type, result, files, now } = ctx;

  const current = await store.currentVersion(connector.info.id, type.name, id);
  // Nothing was ever stored, or it is already a tombstone. Writing another
  // would report the same deletion again on every run.
  if (current === undefined || current.deleted) return;

  const written = await store.putVersion({
    connector: connector.info.id,
    type: type.name,
    id,
    fetchedAt: now(),
    modifiedAt: deletedAt,
    apiVersion: connector.info.apiVersion,
    contentHash: contentHashExcluding(null, []),
    deleted: true,
    deletedKind: kind,
    data: null,
  });
  files.push(written);

  if (kind === "confirmed") {
    result.deleted += 1;
    result.deletedIds.push(id);
  } else {
    result.missing += 1;
    result.missingIds.push(id);
  }
}

function counts(result: TypeResult): TypeCounts {
  return {
    created: result.created,
    updated: result.updated,
    unchanged: result.unchanged,
    missing: result.missing,
    deleted: result.deleted,
  };
}

/**
 * The per-run change list, which the detectors and `show` read.
 *
 * Record ids and field names, never field values. This file is not encrypted,
 * and the records it describes are.
 */
function changesFile(connector: string, results: TypeResult[]): unknown {
  return {
    format: FORMAT_VERSION,
    connector,
    types: results.map((r) => ({
      type: r.type,
      counts: counts(r),
      totalBefore: r.totalBefore,
      created: r.createdIds,
      updated: r.changedIds,
      deleted: r.deletedIds,
      missing: r.missingIds,
      fields: r.fields,
      actors: r.actors,
      actorsSampled: r.actorsSampled,
      actorSampleSize: r.actorSampleSize,
    })),
  };
}

/** A run in the shape the detectors read. */
export function toRunSummary(result: RunResult): RunSummary {
  return {
    runId: result.runId,
    connector: result.connector,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    status: result.status,
    types: result.types.map((t) => ({
      type: t.type,
      created: t.created,
      updated: t.updated,
      unchanged: t.unchanged,
      missing: t.missing,
      deleted: t.deleted,
      totalBefore: t.totalBefore,
      fields: t.fields,
      actors: t.actors,
      actorsSampled: t.actorsSampled,
      deletedIds: t.deletedIds,
      missingIds: t.missingIds,
      changedIds: t.changedIds,
    })),
  };
}
