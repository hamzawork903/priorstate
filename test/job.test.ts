import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeHubSpot } from "./fakes/hubspot.js";
import { HubSpotConnector } from "../src/connectors/hubspot.js";
import { CollectingChannel } from "../src/core/alert.js";
import { loadHistory, runJob, type JobOptions } from "../src/core/job.js";
import { openLocalBackend } from "../src/store/local.js";
import { PlaintextCipher } from "../src/store/cipher.js";
import { Store } from "../src/store/store.js";

const SLOW = 60_000;

let root: string;
let store: Store;
let fake: FakeHubSpot;
let channel: CollectingChannel;
let t = Date.parse("2026-10-05T02:00:00.000Z");

const now = (): Date => new Date(t);
const tick = (ms: number): void => {
  t += ms;
};

beforeEach(async () => {
  t = Date.parse("2026-10-05T02:00:00.000Z");
  root = await mkdtemp(join(tmpdir(), "saas-backup-job-"));
  store = await Store.create(await openLocalBackend(root), new PlaintextCipher(), {
    createdBy: "test",
    now: now(),
  });

  fake = new FakeHubSpot();
  fake.now = () => t;
  fake.properties.deals = [{ name: "dealname" }, { name: "amount" }];
  channel = new CollectingChannel();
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

async function job(extra: Partial<JobOptions> = {}) {
  return runJob({ store, connector: connector(), now, channels: [channel], ...extra });
}

async function readRunFile(runId: string, name: string): Promise<string> {
  return new TextDecoder().decode(await store.backend.get(`runs/${runId}/${name}`));
}

/** Overwrite one field across every seeded deal. */
function overwriteAll(count: number): void {
  for (let i = 1; i <= count; i += 1) {
    fake.update("deals", `deals-${String(i)}`, { amount: "0" }, {}, t);
  }
}

describe("runJob", () => {
  it("writes a readable report for a quiet run", async () => {
    fake.seedMany("deals", 5, (i) => ({ dealname: `Deal ${String(i + 1)}`, amount: "100" }));
    const result = await job();

    const report = await readRunFile(result.run.runId, "report.md");
    expect(report).toContain(`# Backup run ${result.run.runId}`);
    expect(report).toContain("Nothing to report");
    expect(result.alerted).toBe(false);
    expect(channel.sent).toHaveLength(0);
  });

  it(
    "finds an overwrite, reports it and alerts once",
    async () => {
      fake.seedMany("deals", 250, (i) => ({ dealname: `Deal ${String(i + 1)}`, amount: String(i + 1) }));
      await job();

      tick(60 * 60_000);
      overwriteAll(250);
      tick(60 * 60_000);
      const result = await job();

      expect(result.findings.some((f) => f.detector === "bulk-overwrite")).toBe(true);
      expect(result.alerted).toBe(true);
      expect(channel.sent).toHaveLength(1);
      expect(channel.sent[0]?.text).toContain("properties.amount");

      const report = await readRunFile(result.run.runId, "report.md");
      expect(report).toContain("bulk-overwrite");
      expect(report).toContain("| deals |");
    },
    SLOW,
  );

  it(
    "does not page again for the same incident on the next run",
    async () => {
      fake.seedMany("deals", 250, (i) => ({ dealname: String(i), amount: String(i + 1) }));
      await job();

      tick(60 * 60_000);
      overwriteAll(250);
      tick(60 * 60_000);
      expect((await job()).alerted).toBe(true);

      // It is still true that amount is 0 everywhere, but it is the same
      // incident and nobody needs paging about it twice.
      tick(60 * 60_000);
      for (let i = 1; i <= 250; i += 1) {
        fake.update("deals", `deals-${String(i)}`, { amount: "0", dealname: `x${String(i)}` }, {}, t);
      }
      tick(60 * 60_000);
      const third = await job();

      expect(channel.sent).toHaveLength(1);
      expect(third.alerted).toBe(false);
    },
    SLOW,
  );

  it(
    "pages again once the suppression window has passed",
    async () => {
      fake.seedMany("deals", 250, (i) => ({ dealname: String(i), amount: String(i + 1) }));
      await job({ suppressionMs: 60_000 });

      tick(60 * 60_000);
      overwriteAll(250);
      tick(60 * 60_000);
      await job({ suppressionMs: 60_000 });

      tick(24 * 60 * 60_000);
      for (let i = 1; i <= 250; i += 1) {
        fake.update("deals", `deals-${String(i)}`, { amount: "0", dealname: `y${String(i)}` }, {}, t);
      }
      tick(60_000);
      await job({ suppressionMs: 60_000 });

      expect(channel.sent).toHaveLength(2);
    },
    SLOW,
  );

  it("records what it alerted on, including when nothing was sent", async () => {
    fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));
    const result = await job();

    const alerts = JSON.parse(await readRunFile(result.run.runId, "alerts.json")) as {
      alerted: boolean;
      deliveries: unknown[];
    };
    expect(alerts.alerted).toBe(false);
    expect(alerts.deliveries).toEqual([]);
  });

  it("still writes a report when detection is turned off", async () => {
    fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));
    const result = await job({ detect: false });

    expect(result.findings).toEqual([]);
    expect(await readRunFile(result.run.runId, "report.md")).toContain("Backup run");
  });

  it("a failing alert channel does not fail the backup", async () => {
    fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));

    const result = await job({
      channels: [{ name: "broken", send: () => Promise.reject(new Error("no route to host")) }],
      // Force something worth sending.
      minSeverity: "info",
    });

    expect(result.run.status).toBe("complete");
  });

  it("reports an incomplete run as a finding of its own", async () => {
    fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));
    await job();

    // Two days later, with no run in between.
    tick(48 * 60 * 60_000);
    const result = await job();

    const health = result.findings.find((f) => f.detector === "run-health");
    expect(health?.summary).toContain("No run completed");
    expect(channel.sent).toHaveLength(1);
  });
});

describe("loadHistory", () => {
  it("returns earlier runs newest first, excluding the current one", async () => {
    fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));
    const first = await job();
    tick(60 * 60_000);
    const second = await job();

    const history = await loadHistory(store, "hubspot", second.run.runId);
    expect(history.map((h) => h.runId)).toEqual([first.run.runId]);
    expect(history[0]?.types[0]?.type).toBe("deals");
    expect(history[0]?.types[0]?.created).toBe(3);
  });

  it("skips a run whose files are unreadable rather than failing", async () => {
    fake.seedMany("deals", 2, (i) => ({ dealname: String(i) }));
    const first = await job();
    tick(60 * 60_000);
    await job();

    await store.backend.put(`runs/${first.run.runId}/manifest.json`, new TextEncoder().encode("{"));

    const history = await loadHistory(store, "hubspot");
    expect(history.map((h) => h.runId)).not.toContain(first.run.runId);
    expect(history.length).toBeGreaterThan(0);
  });

  it("ignores runs from a different connector", async () => {
    fake.seedMany("deals", 2, (i) => ({ dealname: String(i) }));
    await job();
    expect(await loadHistory(store, "jira")).toEqual([]);
  });
});
