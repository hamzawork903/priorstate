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
import { QuotaExhaustedError } from "../connectors/http.js";
import type { ConnectorState, Manifest, RunStatus, TypeCounts } from "./format.js";
import { FORMAT_VERSION, toJsonBytes } from "./format.js";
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

/** What one run did, per type. */
export interface TypeResult extends TypeCounts {
  type: string;
  /** Ids whose content changed, for the detectors. */
  changedIds: string[];
  createdIds: string[];
  deletedIds: string[];
  missingIds: string[];
}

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
      changedIds: [],
      createdIds: [],
      deletedIds: [],
      missingIds: [],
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

    try {
      await readChanges({ store, connector, type, state, result, files, now, checkpointEvery, lock, onProgress: options.onProgress });
      await findDeletions({ store, connector, type, state, result, files, now, notes, mode: options.fullListing ?? "auto" });
    } catch (error) {
      status = stopStatus(error, type.name, notes);
      if (status === "failed") break;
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
  });
  files.push(written);

  if (current === undefined) {
    result.created += 1;
    result.createdIds.push(record.id);
  } else {
    // A record coming back after a tombstone counts as updated, not created:
    // its history is unbroken and the earlier versions are still there.
    result.updated += 1;
    result.changedIds.push(record.id);
  }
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

/** The per-run change list, which the detectors and `show` read. */
function changesFile(connector: string, results: TypeResult[]): unknown {
  return {
    format: FORMAT_VERSION,
    connector,
    types: results.map((r) => ({
      type: r.type,
      counts: counts(r),
      created: r.createdIds,
      updated: r.changedIds,
      deleted: r.deletedIds,
      missing: r.missingIds,
    })),
  };
}

/** A tombstone whose deletion was only inferred can be withdrawn by a later run. */
export function isConfirmedDeletion(kind: string | undefined): boolean {
  return kind === "confirmed";
}
