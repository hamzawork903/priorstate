/**
 * `verify`: prove the store is intact without needing the private key.
 *
 * A backup nobody has checked is a hope, not a backup. Two things are
 * checked, and they catch different failures:
 *
 * - **Every file is the bytes the manifest recorded.** Catches corruption,
 *   truncation and silent storage faults.
 * - **The manifest chain is unbroken.** Each manifest names the hash of the
 *   one before it, so a run that was deleted or edited after the fact shows up
 *   as a break, and `verify` says where.
 *
 * Manifests are never encrypted, and file hashes are of the bytes as stored,
 * so this works on a store nobody can decrypt. That matters: the person
 * checking the backups is often not the person holding the key.
 */
import { NotFoundError } from "../store/backend.js";
import type { Store } from "../store/store.js";
import { hashBytes } from "./hash.js";
import { prunedPaths } from "./prune.js";

export type ProblemKind =
  | "missing-file"
  | "wrong-hash"
  | "broken-chain"
  | "unreadable-manifest"
  | "unreadable-prune";

export interface VerifyProblem {
  kind: ProblemKind;
  runId: string;
  path?: string;
  detail: string;
}

export interface VerifyResult {
  ok: boolean;
  runsChecked: number;
  filesChecked: number;
  /** Files a run recorded that a prune removed on purpose. Not a problem. */
  filesPruned: number;
  problems: VerifyProblem[];
}

export interface VerifyOptions {
  store: Store;
  /** Check only the most recent runs. Undefined checks all of them. */
  lastRuns?: number;
  /** Skip re-hashing file contents and check only the chain. */
  chainOnly?: boolean;
  onProgress?: (runId: string, index: number, total: number) => void;
}

export async function verifyStore(options: VerifyOptions): Promise<VerifyResult> {
  const { store } = options;
  const problems: VerifyProblem[] = [];

  const allRunIds = await store.listRunIds();
  const runIds =
    options.lastRuns === undefined ? allRunIds : allRunIds.slice(-options.lastRuns);

  let filesChecked = 0;
  let filesPruned = 0;
  let runsChecked = 0;

  // What a prune removed on purpose. Without this, a pruned store reports a
  // missing file for every version it tidied away, and the one signal that
  // matters — a file that went missing on its own — drowns in it.
  const pruned = await prunedPaths(store);
  for (const problem of pruned.problems) {
    problems.push({
      kind: "unreadable-prune",
      runId: "(prune)",
      path: problem.path,
      detail: problem.detail,
    });
  }

  // The chain is only meaningful read in order, oldest first.
  for (const [index, runId] of runIds.entries()) {
    options.onProgress?.(runId, index, runIds.length);

    let manifest;
    try {
      manifest = await store.readManifest(runId);
    } catch (error) {
      problems.push({
        kind: "unreadable-manifest",
        runId,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    runsChecked += 1;

    // The chain. Only checked when the previous run is inside the range being
    // verified, or a partial check would report a break that is not one.
    if (manifest.previousRunId !== null && allRunIds.includes(manifest.previousRunId)) {
      try {
        const actual = await store.manifestHash(manifest.previousRunId);
        if (actual !== manifest.previousManifestHash) {
          problems.push({
            kind: "broken-chain",
            runId,
            detail:
              `run ${runId} records the previous manifest as ${short(manifest.previousManifestHash)}, ` +
              `but run ${manifest.previousRunId} now hashes to ${short(actual)}. ` +
              "That run was changed or replaced after it was written.",
          });
        }
      } catch {
        problems.push({
          kind: "broken-chain",
          runId,
          detail: `run ${runId} points at run ${manifest.previousRunId}, which cannot be read`,
        });
      }
    } else if (manifest.previousRunId !== null && !allRunIds.includes(manifest.previousRunId)) {
      problems.push({
        kind: "broken-chain",
        runId,
        detail: `run ${runId} points at run ${manifest.previousRunId}, which is no longer in the store`,
      });
    }

    if (options.chainOnly === true) continue;

    for (const file of manifest.files) {
      let bytes: Uint8Array;
      const prunedBy = pruned.paths.get(file.path);

      try {
        bytes = await store.backend.get(file.path);
      } catch (error) {
        if (error instanceof NotFoundError && prunedBy !== undefined) {
          filesPruned += 1;
          continue;
        }
        problems.push({
          kind: error instanceof NotFoundError ? "missing-file" : "wrong-hash",
          runId,
          path: file.path,
          detail:
            error instanceof NotFoundError
              ? "the file recorded by this run is not in the store"
              : `the file could not be read: ${error instanceof Error ? error.message : ""}`,
        });
        continue;
      }

      filesChecked += 1;

      if (bytes.length !== file.size) {
        problems.push({
          kind: "wrong-hash",
          runId,
          path: file.path,
          detail: `recorded as ${String(file.size)} bytes, found ${String(bytes.length)}`,
        });
        continue;
      }

      const actual = hashBytes(bytes);
      if (actual !== file.sha256) {
        problems.push({
          kind: "wrong-hash",
          runId,
          path: file.path,
          detail: `recorded as ${short(file.sha256)}, found ${short(actual)}`,
        });
      }
    }
  }

  return { ok: problems.length === 0, runsChecked, filesChecked, filesPruned, problems };
}

function short(hash: string | null): string {
  if (hash === null) return "none";
  const hex = hash.startsWith("sha256:") ? hash.slice("sha256:".length) : hash;
  return `sha256:${hex.slice(0, 12)}…`;
}
