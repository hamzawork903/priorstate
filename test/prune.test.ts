/**
 * Pruning is the only operation here that destroys data, so these tests are
 * mostly about what it must *not* remove.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyPrune, planPrune, prunedPaths } from "../src/core/prune.js";
import { verifyStore } from "../src/core/verify.js";
import { contentHash } from "../src/core/hash.js";
import { toJsonBytes, FORMAT_VERSION } from "../src/core/format.js";
import type { Manifest } from "../src/core/format.js";
import { openLocalBackend } from "../src/store/local.js";
import { PlaintextCipher } from "../src/store/cipher.js";
import { Store } from "../src/store/store.js";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-08-03T02:00:00.000Z");

let root: string;
let store: Store;

const at = (days: number): Date => new Date(T0 + days * DAY);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "saas-backup-prune-"));
  store = await Store.create(await openLocalBackend(root), new PlaintextCipher(), {
    createdBy: "test",
    now: at(0),
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(id: string, data: unknown, day: number): Promise<string> {
  const written = await store.putVersion({
    connector: "jira",
    type: "issues",
    id,
    fetchedAt: at(day),
    modifiedAt: at(day),
    contentHash: contentHash(data),
    data,
  });
  return written.path;
}

async function versionCount(id: string): Promise<number> {
  return (await store.listVersionFiles("jira", "issues", id)).length;
}

describe("planning a prune", () => {
  it("refuses a window that would leave no history", async () => {
    await expect(
      planPrune({ store, policy: { keepVersionsForDays: 0 }, now: () => at(100) }),
    ).rejects.toThrow(/at least 1/);
  });

  it("keeps the version in force at the start of the window", async () => {
    // Written on day 0, 10, 20 and 95. With a 30-day window from day 100,
    // only the day-95 version was written inside it — but the day-20 one is
    // what the record looked like on day 70, so it has to stay.
    for (const day of [0, 10, 20, 95]) await put("1", { v: day }, day);

    const plan = await planPrune({
      store,
      policy: { keepVersionsForDays: 30 },
      now: () => at(100),
    });

    expect(plan.candidates).toHaveLength(2);
    expect(plan.versionsKept).toBe(2);

    await applyPrune(store, plan, "test");

    expect(await versionCount("1")).toBe(2);
    const stillThere = await store.versionAt("jira", "issues", "1", at(70));
    expect(stillThere?.data).toEqual({ v: 20 });
  });

  it("never removes a record's only version, however old", async () => {
    await put("1", { v: 0 }, 0);

    const plan = await planPrune({
      store,
      policy: { keepVersionsForDays: 1 },
      now: () => at(1000),
    });

    expect(plan.candidates).toEqual([]);
  });

  it("removes nothing when every version is inside the window", async () => {
    for (const day of [90, 95, 99]) await put("1", { v: day }, day);

    const plan = await planPrune({
      store,
      policy: { keepVersionsForDays: 30 },
      now: () => at(100),
    });

    expect(plan.candidates).toEqual([]);
    expect(plan.versionsKept).toBe(3);
  });

  it("leaves a run's manifest alone while removing its report", async () => {
    await store.putManifest(manifest("2026-08-03T02-00-00Z"));
    await store.putRunFile("2026-08-03T02-00-00Z", "report.md", toJsonBytes("a report"));

    const plan = await planPrune({
      store,
      policy: { keepVersionsForDays: 30, keepRunFilesForDays: 30 },
      now: () => at(100),
    });

    // The manifest is the integrity chain. Removing one would break every
    // later run's evidence, so it is not a candidate whatever the policy says.
    expect(plan.candidates.map((c) => c.path)).toEqual([
      "runs/2026-08-03T02-00-00Z/report.md",
    ]);
  });
});

describe("attachments", () => {
  async function putWithAttachment(id: string, day: number, sha256: string): Promise<void> {
    await store.putVersion({
      connector: "jira",
      type: "issues",
      id,
      fetchedAt: at(day),
      modifiedAt: at(day),
      contentHash: contentHash({ id, day }),
      data: { id, day },
      attachments: [{ name: "spec.txt", sha256, size: 3, ref: "att-1" }],
    });
  }

  it("keeps a blob a surviving version still refers to", async () => {
    const { sha256 } = await store.putBlob(new Uint8Array([1, 2, 3]));
    await putWithAttachment("1", 0, sha256);
    await putWithAttachment("1", 95, sha256);

    const plan = await planPrune({
      store,
      policy: { keepVersionsForDays: 30, blobs: true },
      now: () => at(100),
    });

    expect(plan.candidates.filter((c) => c.reason === "unreferenced-blob")).toEqual([]);
  });

  it("removes a blob only the pruned versions referred to", async () => {
    const gone = await store.putBlob(new Uint8Array([9, 9, 9]));
    const kept = await store.putBlob(new Uint8Array([1, 2, 3]));
    // Only the day-0 version refers to `gone`, and the day-0 version is the
    // only one a 30-day window from day 100 removes: day 10 is the version in
    // force at the window's start, so it stays.
    await putWithAttachment("1", 0, gone.sha256);
    await putWithAttachment("1", 10, kept.sha256);
    await putWithAttachment("1", 95, kept.sha256);

    const plan = await planPrune({
      store,
      policy: { keepVersionsForDays: 30, blobs: true },
      now: () => at(100),
    });
    await applyPrune(store, plan, "test");

    await expect(store.getBlob(gone.sha256)).rejects.toThrow();
    expect(await store.getBlob(kept.sha256)).toBeDefined();
  });

  it("leaves blobs alone entirely when a version cannot be read", async () => {
    const { sha256 } = await store.putBlob(new Uint8Array([1, 2, 3]));
    await putWithAttachment("1", 95, sha256);

    // Corrupt the surviving version. A blob referenced only by a version we
    // cannot read must not be deleted on the strength of not seeing it.
    const names = await store.listVersionFiles("jira", "issues", "1");
    await store.backend.put(
      `records/jira/issues/1/${names[0]!}`,
      new TextEncoder().encode("{ not json"),
    );

    const plan = await planPrune({
      store,
      policy: { keepVersionsForDays: 30, blobs: true },
      now: () => at(100),
    });

    expect(plan.candidates.filter((c) => c.reason === "unreferenced-blob")).toEqual([]);
    expect(plan.warnings.join(" ")).toContain("could not be read");
  });
});

describe("the prune record", () => {
  it("lists what was removed and chains to the prune before it", async () => {
    for (const day of [0, 10, 20, 95]) await put("1", { v: day }, day);

    const first = await applyPrune(
      store,
      await planPrune({ store, policy: { keepVersionsForDays: 30 }, now: () => at(100) }),
      "test",
    );
    expect(first.removed).toBe(2);

    for (const day of [101, 102, 200]) await put("2", { v: day }, day);

    const second = await applyPrune(
      store,
      await planPrune({ store, policy: { keepVersionsForDays: 30 }, now: () => at(205) }),
      "test",
    );
    // The day-20 version of record 1, now outside the window, and the day-101
    // version of record 2.
    expect(second.removed).toBe(2);

    const pruned = await prunedPaths(store);
    expect(pruned.problems).toEqual([]);
    expect(pruned.paths.size).toBe(4);
  });

  it("reports a prune record that was edited after the fact", async () => {
    for (const day of [0, 10, 95]) await put("1", { v: day }, day);
    await applyPrune(
      store,
      await planPrune({ store, policy: { keepVersionsForDays: 30 }, now: () => at(100) }),
      "test",
    );
    await applyPrune(
      store,
      await planPrune({ store, policy: { keepVersionsForDays: 30 }, now: () => at(200) }),
      "test",
    );

    // Rewrite the first record. The second one's hash of it no longer matches.
    const paths: string[] = [];
    for await (const path of store.backend.list("prunes")) paths.push(path);
    const firstPath = paths.sort()[0]!;
    const edited = JSON.parse(new TextDecoder().decode(await store.backend.get(firstPath))) as {
      removed: unknown[];
    };
    edited.removed = [];
    await store.backend.put(firstPath, toJsonBytes(edited));

    const pruned = await prunedPaths(store);

    expect(pruned.problems).toHaveLength(1);
    expect(pruned.problems[0]?.detail).toContain("hashes to");
  });
});

describe("verify after a prune", () => {
  it("counts a pruned file as pruned, not missing", async () => {
    const paths = [await put("1", { v: 0 }, 0), await put("1", { v: 10 }, 10), await put("1", { v: 95 }, 95)];

    await store.putManifest({
      ...manifest("2026-08-03T02-00-00Z"),
      files: await Promise.all(
        paths.map(async (path) => ({
          path,
          sha256: await fileHash(path),
          size: await fileSize(path),
        })),
      ),
    });

    const clean = await verifyStore({ store });
    expect(clean.ok).toBe(true);
    expect(clean.filesPruned).toBe(0);

    await applyPrune(
      store,
      await planPrune({ store, policy: { keepVersionsForDays: 30 }, now: () => at(100) }),
      "test",
    );

    const afterPrune = await verifyStore({ store });

    // The whole point: a tidied store still verifies, and the one signal that
    // matters — a file that went missing on its own — is not buried.
    expect(afterPrune.ok).toBe(true);
    expect(afterPrune.filesPruned).toBe(1);
    expect(afterPrune.filesChecked).toBe(2);
  });

  it("still reports a file that went missing without a prune record", async () => {
    const path = await put("1", { v: 0 }, 0);
    await store.putManifest({
      ...manifest("2026-08-03T02-00-00Z"),
      files: [{ path, sha256: await fileHash(path), size: await fileSize(path) }],
    });

    await store.backend.delete(path);

    const result = await verifyStore({ store });

    expect(result.ok).toBe(false);
    expect(result.problems[0]?.kind).toBe("missing-file");
  });
});

function manifest(runId: string): Manifest {
  return {
    format: FORMAT_VERSION,
    runId,
    startedAt: at(0).toISOString(),
    finishedAt: at(0).toISOString(),
    tool: "test",
    status: "complete",
    previousRunId: null,
    previousManifestHash: null,
    files: [],
    counts: {},
  };
}

async function fileHash(path: string): Promise<string> {
  const { hashBytes } = await import("../src/core/hash.js");
  return hashBytes(await store.backend.get(path));
}

async function fileSize(path: string): Promise<number> {
  return (await store.backend.get(path)).length;
}

describe("tampering with the prune history", () => {
  async function twoPrunes(): Promise<void> {
    for (const day of [0, 10, 95]) await put("1", { v: day }, day);
    await applyPrune(
      store,
      await planPrune({ store, policy: { keepVersionsForDays: 30 }, now: () => at(100) }),
      "test",
    );
    await applyPrune(
      store,
      await planPrune({ store, policy: { keepVersionsForDays: 30 }, now: () => at(200) }),
      "test",
    );
  }

  it("notices the first prune record being deleted outright", async () => {
    await twoPrunes();

    const paths: string[] = [];
    for await (const path of store.backend.list("prunes")) paths.push(path);
    await store.backend.delete(paths.sort()[0]!);

    const pruned = await prunedPaths(store);

    // The remaining record names a prune older than itself. Without that
    // check, destroying the evidence would leave a chain that verifies.
    expect(pruned.problems).toHaveLength(1);
    expect(pruned.problems[0]?.detail).toContain("no longer in the store");
  });

  it("refuses to overwrite a prune record written in the same second", async () => {
    for (const day of [0, 10, 95]) await put("1", { v: day }, day);
    const plan = await planPrune({
      store,
      policy: { keepVersionsForDays: 30 },
      now: () => at(100),
    });
    await applyPrune(store, plan, "test");

    for (const day of [101, 102, 300]) await put("2", { v: day }, day);
    const second = await planPrune({
      store,
      policy: { keepVersionsForDays: 30 },
      now: () => at(100),
    });

    // Same second, so the record would land on the first one and the first
    // prune's deletions would go unrecorded for ever. Checked before anything
    // is deleted, so nothing is lost by refusing.
    await expect(applyPrune(store, second, "test")).rejects.toThrow(/already exists/);
  });
});
