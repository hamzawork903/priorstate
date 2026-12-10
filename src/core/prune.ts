/**
 * `prune`: make an old store smaller without making it a liar.
 *
 * A backup that grows forever is one someone eventually turns off, so this has
 * to exist. It is also the only operation here that destroys data, so it is
 * built to three rules:
 *
 * 1. **A plan is produced before anything is deleted**, and the command shows
 *    it. Nothing is removed by a tool guessing what you meant.
 * 2. **Every record stays readable at every moment inside the window.** That
 *    means keeping not only the versions written inside the window but also
 *    the newest version written *before* it, because that is the one in force
 *    at the window's start. Dropping it would silently change what the store
 *    says a record looked like.
 * 3. **What was removed is written down.** A prune record lists every deleted
 *    path and chains to the prune before it, so `verify` can tell a file
 *    removed on purpose from one that was lost, and a prune record quietly
 *    deleted afterwards shows up as a break.
 *
 * Manifests are never removed. They are tiny and they are the integrity chain;
 * removing one would break every later run's evidence.
 */
import { hashBytes } from "./hash.js";
import type { PruneReason, PruneRecord } from "./format.js";
import {
  FORMAT_VERSION,
  parseJson,
  pruneRecordSchema,
  toJsonBytes,
} from "./format.js";
import { joinPath, prunePath, recordDir, runDir, timestampFromPath } from "./paths.js";
import type { Store } from "../store/store.js";
import { NotFoundError } from "../store/backend.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RetentionPolicy {
  /**
   * Keep every version fetched within this many days, plus the one version in
   * force at the start of that window. Below 1 is refused: a window of zero
   * days would leave only the newest version of every record, which is not a
   * backup with history, it is a copy.
   */
  keepVersionsForDays: number;
  /**
   * Remove run reports and change lists older than this. Manifests are kept
   * whatever this says. Omitted, no run file is removed.
   */
  keepRunFilesForDays?: number;
  /**
   * Also remove attachments no surviving version refers to. Off by default: it
   * reads every surviving version to build the reference set, which on a large
   * store costs as much as a backup run.
   */
  blobs?: boolean;
}

export interface PruneCandidate {
  path: string;
  reason: PruneReason;
  size?: number;
}

export interface PrunePlan {
  prunedAt: Date;
  policy: RetentionPolicy;
  /** Versions written at or after this are all kept. */
  versionCutoff: Date;
  candidates: PruneCandidate[];
  /** Records looked at, and versions that will survive. */
  recordsScanned: number;
  versionsKept: number;
  warnings: string[];
}

export interface PlanOptions {
  store: Store;
  policy: RetentionPolicy;
  now?: () => Date;
}

/** Work out what would be removed. Reads only; deletes nothing. */
export async function planPrune(options: PlanOptions): Promise<PrunePlan> {
  const { store, policy } = options;
  const now = (options.now ?? (() => new Date()))();

  if (!Number.isFinite(policy.keepVersionsForDays) || policy.keepVersionsForDays < 1) {
    throw new RangeError(
      "keepVersionsForDays must be at least 1; a shorter window would leave only the newest " +
        "version of every record, which is a copy, not a backup with history",
    );
  }

  const versionCutoff = new Date(now.getTime() - policy.keepVersionsForDays * DAY_MS);
  const candidates: PruneCandidate[] = [];
  const warnings: string[] = [];
  let recordsScanned = 0;
  let versionsKept = 0;

  for await (const connector of store.listConnectors()) {
    for await (const type of store.listTypes(connector)) {
      for await (const id of store.listRecordIds(connector, type)) {
        recordsScanned += 1;
        const names = await store.listVersionFiles(connector, type, id);
        if (names.length <= 1) {
          versionsKept += names.length;
          continue;
        }

        // The newest version at or before the cutoff is the one in force at
        // the start of the window, so it and everything after it stay.
        let boundary = 0;
        for (const [index, name] of names.entries()) {
          if (timestampFromPath(name).getTime() <= versionCutoff.getTime()) boundary = index;
          else break;
        }

        for (const name of names.slice(0, boundary)) {
          candidates.push({
            path: joinPath(recordDir(connector, type, id), name),
            reason: "superseded-version",
          });
        }
        versionsKept += names.length - boundary;
      }
    }
  }

  if (policy.keepRunFilesForDays !== undefined) {
    const runCutoff = now.getTime() - policy.keepRunFilesForDays * DAY_MS;
    for (const runId of await store.listRunIds()) {
      let at: number;
      try {
        at = timestampFromPath(runId).getTime();
      } catch {
        warnings.push(`run ${runId} has a name that is not a timestamp; its files were left alone`);
        continue;
      }
      if (at >= runCutoff) continue;

      for await (const path of store.backend.list(runDir(runId))) {
        // Never the manifest: it is the integrity chain, and it is small.
        if (path.endsWith("/manifest.json")) continue;
        candidates.push({ path, reason: "old-run-file" });
      }
    }
  }

  if (policy.blobs === true) {
    candidates.push(...(await unreferencedBlobs(store, candidates, warnings)));
  }

  return {
    prunedAt: now,
    policy,
    versionCutoff,
    candidates,
    recordsScanned,
    versionsKept,
    warnings,
  };
}

/**
 * Blobs no surviving version refers to.
 *
 * Every version that will still exist after the prune is read, because an
 * attachment referenced by one old version and no other must not be removed
 * while that version survives. Missing one reference here deletes a file
 * someone's record still points at, so this errs the only way it can afford
 * to: a version it cannot read is reported and the prune keeps every blob.
 */
async function unreferencedBlobs(
  store: Store,
  removing: readonly PruneCandidate[],
  warnings: string[],
): Promise<PruneCandidate[]> {
  const doomed = new Set(removing.map((c) => c.path));
  const referenced = new Set<string>();
  let unreadable = 0;

  for await (const connector of store.listConnectors()) {
    for await (const type of store.listTypes(connector)) {
      for await (const id of store.listRecordIds(connector, type)) {
        for (const name of await store.listVersionFiles(connector, type, id)) {
          if (doomed.has(joinPath(recordDir(connector, type, id), name))) continue;
          try {
            const version = await store.readVersion(connector, type, id, name);
            for (const attachment of version.attachments ?? []) referenced.add(attachment.sha256);
          } catch {
            unreadable += 1;
          }
        }
      }
    }
  }

  if (unreadable > 0) {
    warnings.push(
      `${String(unreadable)} stored version(s) could not be read, so no attachment was removed; ` +
        "a blob referenced only by an unreadable version would otherwise be deleted",
    );
    return [];
  }

  const candidates: PruneCandidate[] = [];
  for await (const path of store.backend.list("blobs")) {
    const hex = /([0-9a-f]{64})(\.age)?$/.exec(path)?.[1];
    if (hex === undefined) {
      warnings.push(`${path} is under blobs/ but is not a content-addressed file; left alone`);
      continue;
    }
    if (referenced.has(`sha256:${hex}`)) continue;
    candidates.push({ path, reason: "unreferenced-blob" });
  }
  return candidates;
}

export interface PruneResult {
  removed: number;
  failed: { path: string; detail: string }[];
  /** The prune record written, or undefined when nothing was removed. */
  recordPath?: string;
}

/**
 * Carry out a plan.
 *
 * The prune record is written **after** the deletions, so a crash halfway
 * leaves files already gone and unrecorded. That is the right way round: the
 * record is written from what actually succeeded, and a record claiming a
 * deletion that did not happen would be worse than one that is incomplete.
 * `verify` reports an unrecorded missing file, which is what should happen.
 */
export async function applyPrune(store: Store, plan: PrunePlan, tool: string): Promise<PruneResult> {
  const recordPath = prunePath(plan.prunedAt);

  // Checked before anything is deleted. A prune record is named for the second
  // it was written, so two prunes in one second would see the second overwrite
  // the first and leave its deletions unrecorded for ever.
  if (await store.backend.has(recordPath)) {
    throw new Error(
      `a prune record already exists at ${recordPath}; two prunes in the same second would ` +
        "overwrite it and lose the record of what the first one removed",
    );
  }

  const removed: PruneRecord["removed"] = [];
  const failed: { path: string; detail: string }[] = [];

  for (const candidate of plan.candidates) {
    try {
      await store.backend.delete(candidate.path);
      removed.push({
        path: candidate.path,
        reason: candidate.reason,
        ...(candidate.size === undefined ? {} : { size: candidate.size }),
      });
    } catch (error) {
      failed.push({ path: candidate.path, detail: error instanceof Error ? error.message : String(error) });
    }
  }

  if (removed.length === 0) return { removed: 0, failed };

  const previous = await lastPrune(store);
  const record: PruneRecord = {
    format: FORMAT_VERSION,
    prunedAt: plan.prunedAt.toISOString(),
    tool,
    previousPruneId: previous?.id ?? null,
    previousPruneHash: previous?.hash ?? null,
    policy: { ...plan.policy },
    removed,
  };

  await store.backend.put(recordPath, toJsonBytes(record));
  return { removed: removed.length, failed, recordPath };
}

async function lastPrune(store: Store): Promise<{ id: string; hash: string } | undefined> {
  const paths: string[] = [];
  for await (const path of store.backend.list("prunes")) paths.push(path);
  const latest = paths.sort().at(-1);
  if (latest === undefined) return undefined;
  return { id: latest, hash: hashBytes(await store.backend.get(latest)) };
}

/**
 * Every path a prune removed, so `verify` can tell "removed on purpose" from
 * "lost". A prune record that will not parse is reported rather than ignored:
 * silently treating it as empty would turn a tampered record into a clean
 * verify.
 */
export async function prunedPaths(store: Store): Promise<{
  paths: Map<string, string>;
  problems: { path: string; detail: string }[];
}> {
  const paths = new Map<string, string>();
  const problems: { path: string; detail: string }[] = [];

  const records: string[] = [];
  for await (const path of store.backend.list("prunes")) records.push(path);
  records.sort();

  let expectedPrevious: { id: string; hash: string } | undefined;
  for (const recordPath of records) {
    let bytes: Uint8Array;
    try {
      bytes = await store.backend.get(recordPath);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      continue;
    }

    let record: PruneRecord;
    try {
      record = parseJson(pruneRecordSchema, recordPath, bytes);
    } catch (error) {
      problems.push({
        path: recordPath,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    // The oldest record left names one older than itself, so the one it names
    // was removed. Without this check, deleting the first prune record would
    // leave a chain that verifies.
    if (expectedPrevious === undefined && record.previousPruneId !== null) {
      problems.push({
        path: recordPath,
        detail: `names an earlier prune ${record.previousPruneId}, which is no longer in the store`,
      });
    }

    if (expectedPrevious !== undefined && record.previousPruneHash !== expectedPrevious.hash) {
      problems.push({
        path: recordPath,
        detail:
          `records the previous prune as ${record.previousPruneHash ?? "none"}, ` +
          `but ${expectedPrevious.id} hashes to ${expectedPrevious.hash}`,
      });
    }

    for (const entry of record.removed) paths.set(entry.path, recordPath);
    expectedPrevious = { id: recordPath, hash: hashBytes(bytes) };
  }

  return { paths, problems };
}
