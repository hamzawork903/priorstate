/**
 * End to end, against the fake vendor: an incident happens, a run notices it,
 * and the data that was overwritten is still readable afterwards.
 *
 * These are the scenarios the project exists for. If one of them regresses,
 * nothing else being green matters.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeHubSpot } from "./fakes/hubspot.js";
import { HubSpotConnector } from "../src/connectors/hubspot.js";
import { detect, type Finding } from "../src/core/detect.js";
import { runBackup, toRunSummary } from "../src/core/run.js";
import { openLocalBackend } from "../src/store/local.js";
import { PlaintextCipher } from "../src/store/cipher.js";
import { Store } from "../src/store/store.js";

let root: string;
let store: Store;
let fake: FakeHubSpot;
let t = Date.parse("2026-08-03T02:00:00.000Z");

const now = (): Date => new Date(t);
const tick = (ms: number): void => {
  t += ms;
};

beforeEach(async () => {
  t = Date.parse("2026-08-03T02:00:00.000Z");
  root = await mkdtemp(join(tmpdir(), "saas-backup-incident-"));
  store = await Store.create(await openLocalBackend(root), new PlaintextCipher(), {
    createdBy: "test",
    now: now(),
  });

  fake = new FakeHubSpot();
  fake.now = () => t;
  fake.properties.deals = [{ name: "dealname" }, { name: "amount" }, { name: "dealstage" }];
  await fake.start();
});

afterEach(async () => {
  await fake.stop();
  await rm(root, { recursive: true, force: true });
});

function connector(): HubSpotConnector {
  return new HubSpotConnector({
    token: "pat-test-token",
    baseUrl: fake.url,
    types: ["deals"],
    searchLagMs: 0,
    clock: {
      now: () => t,
      sleep: async (ms) => {
        tick(ms);
        await Promise.resolve();
      },
    },
  });
}

async function backup(): Promise<Finding[]> {
  const result = await runBackup({ store, connector: connector(), now });
  return detect({ run: toRunSummary(result), now: now() });
}

/**
 * These tests write every record to a real store on disk, so they are slower
 * than the unit tests and need a timeout to match.
 */
const SLOW = 120_000;

/** A portal with deals, each with its own amount. */
function seedPortal(count = 500): void {
  fake.seedMany(
    "deals",
    count,
    (i) => ({
      dealname: `Deal ${String(i + 1)}`,
      amount: String((i + 1) * 100),
      dealstage: i % 3 === 0 ? "qualified" : "proposal",
    }),
    { stepMs: 1000 },
  );
}

describe("a bad import sets one field to the same value on every deal", () => {
  it(
    "is caught, named, and quantified",
    async () => {
      seedPortal();
      expect(await backup()).toEqual([]);

      // The incident: an integration writes amount 0 across the portal.
      tick(60 * 60_000);
      for (let i = 1; i <= 500; i += 1) {
        fake.update(
          "deals",
          `deals-${String(i)}`,
          { amount: "0" },
          { sourceType: "API", sourceId: "integration:88", sourceLabel: "Revenue Sync" },
          t,
        );
      }

      tick(60 * 60_000);
      const findings = await backup();
      const overwrite = findings.find((f) => f.detector === "bulk-overwrite");

      expect(overwrite).toBeDefined();
      expect(overwrite?.severity).toBe("critical");
      expect(overwrite?.summary).toContain("properties.amount");
      expect(overwrite?.evidence.records).toBe(500);
      expect(overwrite?.evidence.sameValue).toBe(500);
      expect(overwrite?.evidence.concentration).toBe(1);
    },
    SLOW,
  );

  it("leaves the values from before the incident readable", async () => {
    seedPortal(50);
    const before = t;
    await backup();

    tick(60 * 60_000);
    for (let i = 1; i <= 50; i += 1) {
      fake.update("deals", `deals-${String(i)}`, { amount: "0" }, {}, t);
    }
    tick(60 * 60_000);
    await backup();

    // What the tool is for: read the record as it was before the incident.
    const was = await store.versionAt("hubspot", "deals", "deals-7", new Date(before + 1000));
    const nowStored = await store.currentVersion("hubspot", "deals", "deals-7");

    expect((was?.data as { properties: { amount: string } }).properties.amount).toBe("700");
    expect((nowStored?.data as { properties: { amount: string } }).properties.amount).toBe("0");
  });

  it(
    "names the integration that did it",
    async () => {
      seedPortal(150);
      await backup();

      tick(60 * 60_000);
      for (let i = 1; i <= 150; i += 1) {
        fake.update(
          "deals",
          `deals-${String(i)}`,
          { amount: "0" },
          { sourceType: "API", sourceId: "integration:88", sourceLabel: "Revenue Sync" },
          t,
        );
      }

      tick(60 * 60_000);
      const spike = (await backup()).find((f) => f.detector === "actor-spike");

      expect(spike?.summary).toContain("Revenue Sync");
      expect(spike?.evidence.source).toBe("API");
    },
    SLOW,
  );

  it(
    "stays quiet when the same number of deals were edited individually",
    async () => {
      seedPortal();
      await backup();

      // The same volume, but real work: every deal gets a different value.
      tick(60 * 60_000);
      for (let i = 1; i <= 500; i += 1) {
        fake.update("deals", `deals-${String(i)}`, { amount: String(i * 7 + 3) }, {}, t);
      }

      tick(60 * 60_000);
      const findings = await backup();
      expect(findings.find((f) => f.detector === "bulk-overwrite")).toBeUndefined();
    },
    SLOW,
  );
});

describe("someone deletes most of a pipeline", () => {
  it(
    "is caught and counted as confirmed deletions",
    async () => {
      seedPortal(400);
      const first = await runBackup({ store, connector: connector(), now });
      expect(first.types[0]?.created).toBe(400);

      tick(60 * 60_000);
      for (let i = 1; i <= 300; i += 1) fake.archive("deals", `deals-${String(i)}`, t);

      tick(60 * 60_000);
      const finding = (await backup()).find((f) => f.detector === "mass-deletion");

      expect(finding?.severity).toBe("critical");
      expect(finding?.evidence.deleted).toBe(300);
      expect(finding?.evidence.missing).toBe(0);
      expect(finding?.evidence.totalBefore).toBe(400);
    },
    SLOW,
  );

  it("keeps every deleted record readable as it was", async () => {
    seedPortal(20);
    const before = t;
    await backup();

    tick(60 * 60_000);
    for (let i = 1; i <= 20; i += 1) fake.archive("deals", `deals-${String(i)}`, t);
    tick(60 * 60_000);
    await backup();

    for (let i = 1; i <= 20; i += 1) {
      const was = await store.versionAt("hubspot", "deals", `deals-${String(i)}`, new Date(before + 1000));
      expect((was?.data as { properties: { dealname: string } }).properties.dealname).toBe(
        `Deal ${String(i)}`,
      );
      // And it is gone now, which is what makes the deletion visible.
      expect(await store.versionAt("hubspot", "deals", `deals-${String(i)}`, now())).toBeUndefined();
    }
  });

  it(
    "does not raise the same alert again on the next run",
    async () => {
      seedPortal(300);
      await backup();

      tick(60 * 60_000);
      for (let i = 1; i <= 250; i += 1) fake.archive("deals", `deals-${String(i)}`, t);
      tick(60 * 60_000);
      expect((await backup()).some((f) => f.detector === "mass-deletion")).toBe(true);

      tick(60 * 60_000);
      expect((await backup()).some((f) => f.detector === "mass-deletion")).toBe(false);
    },
    SLOW,
  );
});

describe("an ordinary week", () => {
  it(
    "produces no findings at all across repeated quiet runs",
    async () => {
      seedPortal(200);
      await backup();

      for (let day = 0; day < 5; day += 1) {
        tick(24 * 60 * 60_000);
        // A handful of real edits, as a team would make.
        for (let i = 1; i <= 8; i += 1) {
          fake.update(
            "deals",
            `deals-${String(day * 8 + i)}`,
            { dealname: `Edited ${String(i)}` },
            {},
            t,
          );
        }
        tick(60_000);
        expect(await backup()).toEqual([]);
      }
    },
    SLOW,
  );
});
