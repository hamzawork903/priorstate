import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeHubSpot } from "./fakes/hubspot.js";
import { HubSpotConnector } from "../src/connectors/hubspot.js";
import { QuotaExhaustedError } from "../src/connectors/http.js";
import type { ChangePage, Connector, TypeCursor } from "../src/connectors/types.js";
import { runBackup } from "../src/core/run.js";
import { openLocalBackend } from "../src/store/local.js";
import { PlaintextCipher } from "../src/store/cipher.js";
import { Store } from "../src/store/store.js";
import { RunLock } from "../src/store/lock.js";

let root: string;
let store: Store;
let fake: FakeHubSpot;
let t = Date.parse("2026-06-01T08:00:00.000Z");

const now = (): Date => new Date(t);
const tick = (ms: number): void => {
  t += ms;
};

beforeEach(async () => {
  t = Date.parse("2026-06-01T08:00:00.000Z");
  root = await mkdtemp(join(tmpdir(), "saas-backup-run-"));
  const backend = await openLocalBackend(root);
  store = await Store.create(backend, new PlaintextCipher(), { createdBy: "test", now: now() });

  fake = new FakeHubSpot();
  fake.now = () => t;
  await fake.start();
});

afterEach(async () => {
  await fake.stop();
  await rm(root, { recursive: true, force: true });
});

function connector(options: { types?: string[] } = {}): HubSpotConnector {
  return new HubSpotConnector({
    token: "pat-test-token",
    baseUrl: fake.url,
    types: options.types ?? ["deals"],
    searchLagMs: 0,
    clock: { now: () => t, sleep: async (ms) => { tick(ms); await Promise.resolve(); } },
  });
}

async function run(c: Connector = connector(), extra: Record<string, unknown> = {}) {
  return runBackup({ store, connector: c, now, ...extra });
}

/** A change stream that fails as soon as it is read. */
function failingChanges(error: Error): AsyncIterable<ChangePage> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(error),
    }),
  };
}

/** Wrap a connector, replacing only its change stream. */
function withChanges(
  base: Connector,
  changes: Connector["changes"],
): Connector {
  return {
    info: base.info,
    check: () => base.check(),
    listIds: (type) => base.listIds(type),
    ...(base.listDeleted ? { listDeleted: base.listDeleted.bind(base) } : {}),
    get: (type, id) => base.get(type, id),
    snapshotConfig: () => base.snapshotConfig(),
    changes,
  };
}

describe("runBackup, first run", () => {
  it("stores every record and reports them as created", async () => {
    fake.seedMany("deals", 3, (i) => ({ dealname: `Deal ${String(i + 1)}` }));

    const result = await run();
    const deals = result.types.find((x) => x.type === "deals");

    expect(result.status).toBe("complete");
    expect(deals?.created).toBe(3);
    expect(deals?.updated).toBe(0);
    expect(deals?.unchanged).toBe(0);
  });

  it("writes a manifest with no previous run to link to", async () => {
    fake.seedMany("deals", 2, (i) => ({ dealname: String(i) }));
    const result = await run();

    expect(result.manifest.previousRunId).toBeNull();
    expect(result.manifest.previousManifestHash).toBeNull();
    expect(result.manifest.files.length).toBeGreaterThan(0);
    expect(result.manifest.counts.hubspot?.deals?.created).toBe(3 - 1);
  });

  it("the stored record can be read back as the vendor returned it", async () => {
    fake.properties.deals = [{ name: "dealname" }, { name: "amount" }];
    fake.seed("deals", { dealname: "Acme", amount: "5000" }, { id: "d1" });

    await run();

    const version = await store.currentVersion("hubspot", "deals", "d1");
    const data = version?.data as { properties: Record<string, string> };
    expect(data.properties.dealname).toBe("Acme");
    expect(data.properties.amount).toBe("5000");
    expect(version?.deleted).toBe(false);
  });

  it("saves a cursor so the next run reads less", async () => {
    fake.seedMany("deals", 2, (i) => ({ dealname: String(i) }));
    await run();

    const state = await store.readState("hubspot");
    expect(state?.cursors.deals).toBeDefined();
  });
});

describe("runBackup, a second run", () => {
  it("writes nothing for a record that did not change", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    await run();

    tick(60_000);
    const second = await run();
    const deals = second.types.find((x) => x.type === "deals");

    expect(deals?.created).toBe(0);
    expect(deals?.updated).toBe(0);
    expect(second.manifest.files).toHaveLength(0);
    expect(await store.listVersionFiles("hubspot", "deals", "d1")).toHaveLength(1);
  });

  it("writes nothing when only the modification timestamp moved", async () => {
    fake.properties.deals = [{ name: "dealname" }];
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    await run();

    // A touch: same values, new timestamp. Vendors do this constantly, and
    // storing a version for each would bury the real changes.
    tick(60_000);
    fake.update("deals", "d1", { dealname: "Acme" });

    tick(60_000);
    const second = await run();
    expect(second.types[0]?.unchanged).toBe(1);
    expect(await store.listVersionFiles("hubspot", "deals", "d1")).toHaveLength(1);
  });

  it("writes a new version when a value really changed, keeping the old one", async () => {
    fake.properties.deals = [{ name: "dealname" }];
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    await run();

    tick(60_000);
    fake.update("deals", "d1", { dealname: "Acme Corp" });

    tick(60_000);
    const second = await run();
    expect(second.types[0]?.updated).toBe(1);

    const versions = await store.listVersionFiles("hubspot", "deals", "d1");
    expect(versions).toHaveLength(2);

    // The earlier value is still there, which is the whole point.
    const first = await store.readVersion("hubspot", "deals", "d1", versions[0] ?? "");
    expect((first.data as { properties: { dealname: string } }).properties.dealname).toBe("Acme");
  });

  it("links each manifest to the one before it", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    const first = await run();

    tick(60_000);
    const second = await run();

    expect(second.manifest.previousRunId).toBe(first.runId);
    expect(second.manifest.previousManifestHash).toBe(await store.manifestHash(first.runId));
  });
});

describe("runBackup, deletions", () => {
  it("records a vendor-confirmed deletion as confirmed, with its date", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    await run();

    tick(60_000);
    const deletedAt = t;
    fake.archive("deals", "d1", deletedAt);

    tick(60_000);
    const second = await run();
    expect(second.types[0]?.deleted).toBe(1);

    const versions = await store.listVersionFiles("hubspot", "deals", "d1");
    const latest = await store.readVersion("hubspot", "deals", "d1", versions.at(-1) ?? "");
    expect(latest.deleted).toBe(true);
    expect(latest.deletedKind).toBe("confirmed");
    expect(latest.data).toBeNull();
  });

  it("does not report the same deletion again on every later run", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    await run();

    tick(60_000);
    fake.archive("deals", "d1");

    tick(60_000);
    expect((await run()).types[0]?.deleted).toBe(1);

    tick(60_000);
    expect((await run()).types[0]?.deleted).toBe(0);
  });

  it("keeps the record readable as it was before the deletion", async () => {
    fake.properties.deals = [{ name: "dealname" }];
    const before = t;
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    await run();

    tick(60_000);
    fake.archive("deals", "d1");
    tick(60_000);
    await run();

    expect(await store.versionAt("hubspot", "deals", "d1", new Date(before + 1000))).toBeDefined();
    expect(await store.versionAt("hubspot", "deals", "d1", new Date(t))).toBeUndefined();
  });

  it("marks a record that merely stopped appearing as missing, not deleted", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    await run();

    // Removed outright, with no archive record: the vendor reports nothing.
    tick(60_000);
    fake.purge("deals", "d1");

    tick(60_000);
    const second = await run(connector(), { fullListing: "always" });
    expect(second.types[0]?.missing).toBe(1);
    expect(second.types[0]?.deleted).toBe(0);

    const versions = await store.listVersionFiles("hubspot", "deals", "d1");
    const latest = await store.readVersion("hubspot", "deals", "d1", versions.at(-1) ?? "");
    expect(latest.deletedKind).toBe("missing");
  });

  it("does not run a full listing when the vendor lists its own deletions", async () => {
    fake.seedMany("deals", 2, (i) => ({ dealname: String(i) }));
    await run();

    const before = fake.requests.length;
    tick(60_000);
    await run();

    // Only the search and the archived listing, no walk of every id.
    const paths = fake.requests.slice(before).map((r) => r.path);
    expect(paths.filter((p) => p === "/crm/v3/objects/deals")).toHaveLength(1);
  });
});

describe("runBackup, stopping", () => {
  /** A connector that reads a page, then hits the vendor's limit. */
  function quotaConnector(): Connector {
    const real = connector();
    return withChanges(real, async function* (type: string, cursor: TypeCursor) {
      let pages = 0;
      for await (const page of real.changes(type, cursor)) {
        yield page;
        pages += 1;
        if (pages === 1) throw new QuotaExhaustedError("https://api.hubapi.com", 600_000, "");
      }
    });
  }

  it("reports incomplete rather than recording a partial read as a backup", async () => {
    fake.seedMany("deals", 50, (i) => ({ dealname: String(i) }));

    const result = await run(quotaConnector());

    expect(result.status).toBe("incomplete");
    expect(result.manifest.status).toBe("incomplete");
    expect(result.notes.join(" ")).toContain("rate limit");
  });

  it("keeps the cursor it reached, so the next run carries on", async () => {
    fake.seedMany("deals", 50, (i) => ({ dealname: String(i) }));

    const stopped = await run(quotaConnector());
    const state = await store.readState("hubspot");
    expect(state?.cursors.deals).toBeDefined();

    // The records it did read are stored, not lost.
    const written = stopped.types[0]?.created ?? 0;
    expect(written).toBeGreaterThan(0);

    tick(60_000);
    const second = await run();
    expect(second.status).toBe("complete");
    expect((second.types[0]?.created ?? 0) + written).toBe(50);
  });

  it("does not start a later type after stopping on an earlier one", async () => {
    fake.seedMany("deals", 50, (i) => ({ dealname: String(i) }));
    fake.seedMany("contacts", 5, (i) => ({ email: `p${String(i)}@example.test` }));

    const base = connector({ types: ["deals", "contacts"] });
    const limited = withChanges(base, async function* (type: string, cursor: TypeCursor) {
      if (type === "deals") throw new QuotaExhaustedError("https://api.hubapi.com", null, "");
      yield* base.changes(type, cursor);
    });

    const result = await run(limited);
    expect(result.status).toBe("incomplete");
    expect(result.notes.join(" ")).toContain("contacts was not read");
    expect(result.types.find((x) => x.type === "contacts")?.created).toBe(0);
  });

  it("records a failure as failed, not as a backup that happened", async () => {
    const broken = withChanges(connector(), () =>
      failingChanges(new Error("the connector broke")),
    );

    const result = await run(broken);
    expect(result.status).toBe("failed");
    expect(result.notes.join(" ")).toContain("the connector broke");
  });
});

describe("runBackup, the lock", () => {
  it("refuses to start while another run holds the lock", async () => {
    const held = new RunLock(store.backend, "other-run", { now });
    await held.acquire();

    await expect(run()).rejects.toThrow(/another run holds the lock/);
    await held.release();
  });

  it("releases the lock even when the run fails", async () => {
    const broken = withChanges(connector(), () => failingChanges(new Error("boom")));

    await run(broken);

    // A later run can start, which it could not if the lock were still held.
    tick(60_000);
    await expect(run()).resolves.toBeDefined();
  });

  it("says so in the run notes when it took over a stale lock", async () => {
    const abandoned = new RunLock(store.backend, "crashed-run", { now });
    await abandoned.acquire();

    // Two hours later, with no refresh, the lock is stale.
    tick(2 * 60 * 60 * 1000);
    const result = await run();

    expect(result.notes.join(" ")).toContain("crashed-run");
    expect(result.notes.join(" ")).toContain("did not finish");
  });
});

describe("runBackup, the change list", () => {
  it("writes a change list a person and a detector can both read", async () => {
    fake.properties.deals = [{ name: "dealname" }];
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    const first = await run();

    tick(60_000);
    fake.update("deals", "d1", { dealname: "Acme Corp" });
    fake.seed("deals", { dealname: "New" }, { id: "d2" });

    tick(60_000);
    const second = await run();

    const bytes = await store.backend.get(`runs/${second.runId}/changes.json`);
    const changes = JSON.parse(new TextDecoder().decode(bytes)) as {
      connector: string;
      types: { type: string; updated: string[]; created: string[] }[];
    };

    expect(changes.connector).toBe("hubspot");
    expect(changes.types[0]?.updated).toEqual(["d1"]);
    expect(changes.types[0]?.created).toEqual(["d2"]);
    expect(first.runId).not.toBe(second.runId);
  });
});

describe("stopping on request", () => {
  it("stops at a clean point, keeps what it read, and resumes next run", async () => {
    const fake = new FakeHubSpot();
    fake.properties.deals = [{ name: "dealname" }];
    await fake.start();
    try {
      fake.seedMany("deals", 25, (i) => ({ dealname: `Deal ${String(i)}` }));

      const connector = new HubSpotConnector({
        token: "pat-test-token",
        baseUrl: fake.url,
        types: ["deals"],
        searchLagMs: 0,
        pageSize: 5,
      });

      // Ask to stop once the first page is written.
      let pages = 0;
      const first = await runBackup({
        store,
        connector,
        now,
        shouldStop: () => ++pages >= 1,
      });

      // "incomplete", not "failed": the records read are stored and the
      // cursor covers exactly them.
      expect(first.status).toBe("incomplete");
      expect(first.notes.join(" ")).toContain("asked to stop");
      const stored = first.types[0]?.created ?? 0;
      expect(stored).toBeGreaterThan(0);
      expect(stored).toBeLessThan(25);

      tick(1500);
      const second = await runBackup({ store, connector, now });

      expect(second.status).toBe("complete");
      expect((second.types[0]?.created ?? 0) + stored).toBe(25);
    } finally {
      await fake.stop();
    }
  }, 30_000);
});
