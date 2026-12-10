/**
 * A rough benchmark against the fake vendor, to see where a run's time goes.
 *
 * Not a test and not a guarantee. It exists so that claims about speed in the
 * README and in commit messages come from a measurement rather than a guess,
 * and so a change that makes a run ten times slower is noticed.
 *
 *   npx tsx scripts/bench.ts [recordCount]
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeHubSpot } from "../test/fakes/hubspot.js";
import { HubSpotConnector } from "../src/connectors/hubspot.js";
import { runBackup } from "../src/core/run.js";
import { PlaintextCipher } from "../src/store/cipher.js";
import { openLocalBackend } from "../src/store/local.js";
import { Store } from "../src/store/store.js";

const count = Number(process.argv[2] ?? "2000");

const root = await mkdtemp(join(tmpdir(), "saas-backup-bench-"));
const fake = new FakeHubSpot();
fake.properties.deals = [{ name: "dealname" }, { name: "amount" }, { name: "dealstage" }];
await fake.start();

function connector(): HubSpotConnector {
  return new HubSpotConnector({
    token: "pat-test-token",
    baseUrl: fake.url,
    types: ["deals"],
    searchLagMs: 0,
  });
}

try {
  const store = await Store.create(await openLocalBackend(root), new PlaintextCipher(), {
    createdBy: "bench",
  });

  fake.seedMany("deals", count, (i) => ({
    dealname: `Deal ${String(i + 1)}`,
    amount: String((i + 1) * 100),
    dealstage: "qualified",
  }));

  const firstStart = performance.now();
  const first = await runBackup({ store, connector: connector() });
  const firstMs = performance.now() - firstStart;

  // The common case by far: a daily run where almost nothing changed.
  const secondStart = performance.now();
  const second = await runBackup({ store, connector: connector() });
  const secondMs = performance.now() - secondStart;

  const row = (label: string, ms: number, records: number): string =>
    `${label.padEnd(26)} ${ms.toFixed(0).padStart(7)}ms  ${((ms / records) * 1000).toFixed(0).padStart(6)}µs/record`;

  console.log(`${String(count)} records\n`);
  console.log(row("First run (all new)", firstMs, count));
  console.log(row("Second run (no changes)", secondMs, count));
  console.log("");
  console.log(`  first:  created ${String(first.types[0]?.created ?? 0)}`);
  console.log(`  second: unchanged ${String(second.types[0]?.unchanged ?? 0)}`);
  console.log("");
  console.log(
    `At this rate a 50,000-record portal takes about ` +
      `${((secondMs / count) * 50_000 / 1000).toFixed(0)}s for a run with no changes.`,
  );
} finally {
  await fake.stop();
  await rm(root, { recursive: true, force: true });
}
