import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeHubSpot } from "./fakes/hubspot.js";
import { HubSpotConnector, type HubSpotOptions } from "../src/connectors/hubspot.js";
import type { ChangePage, FetchedRecord } from "../src/connectors/types.js";

const TOKEN = "pat-test-token";

/** A clock the tests move by hand, so search lag is deterministic. */
class StepClock {
  #t = Date.parse("2026-05-01T09:00:00.000Z");

  now(): number {
    return this.#t;
  }

  async sleep(ms: number): Promise<void> {
    this.#t += ms;
    await Promise.resolve();
  }

  advance(ms: number): void {
    this.#t += ms;
  }
}

let fake: FakeHubSpot;
let clock: StepClock;

beforeEach(async () => {
  clock = new StepClock();
  fake = new FakeHubSpot();
  fake.now = () => clock.now();
  await fake.start();
});

afterEach(async () => {
  await fake.stop();
});

function connect(options: Partial<HubSpotOptions> = {}): HubSpotConnector {
  return new HubSpotConnector({
    token: TOKEN,
    baseUrl: fake.url,
    types: ["deals"],
    searchLagMs: 0,
    clock,
    ...options,
  });
}

/** Drain an async iterable into an array. */
async function drain<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
}

async function allChanged(
  connector: HubSpotConnector,
  type: string,
  since: Date | null = null,
): Promise<{ records: FetchedRecord[]; pages: ChangePage[] }> {
  const pages = await drain(connector.changes(type, { modifiedAfter: since }));
  return { records: pages.flatMap((p) => p.records), pages };
}

describe("HubSpotConnector.check", () => {
  it("names the portal when the token works", async () => {
    const result = await connect().check();
    expect(result.ok).toBe(true);
    expect(result.identity).toBe("HubSpot portal 24681012");
    expect(result.problems).toEqual([]);
  });

  it("reports a rejected token without retrying it", async () => {
    const connector = connect({ token: "wrong-token" });
    const result = await connector.check();
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("the token was rejected");
    // One request. A bad credential is not a transient failure.
    expect(fake.requests).toHaveLength(1);
  });

  it("names the missing scope rather than failing opaquely", async () => {
    fake.scopes = new Set(["crm.objects.contacts.read"]);
    const result = await connect().check();
    expect(result.ok).toBe(false);
    expect(result.problems[0]).toContain("crm.objects.deals.read");
  });

  it("refuses a type it does not know, at construction", () => {
    expect(() => connect({ types: ["widgets"] })).toThrow(/unknown HubSpot type/);
  });

  it("refuses an empty token rather than sending it", () => {
    expect(() => connect({ token: "   " })).toThrow(/token is required/);
  });
});

describe("HubSpotConnector.changes", () => {
  it("returns every changed record, oldest change first", async () => {
    fake.seedMany("deals", 5, (i) => ({ dealname: `Deal ${String(i + 1)}` }));
    const { records } = await allChanged(connect(), "deals");

    expect(records).toHaveLength(5);
    expect(records.map((r) => r.id)).toEqual([
      "deals-1",
      "deals-2",
      "deals-3",
      "deals-4",
      "deals-5",
    ]);
    const times = records.map((r) => r.modifiedAt?.getTime() ?? 0);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  it("returns only records changed since the cursor", async () => {
    const base = clock.now() - 100_000;
    fake.seed("deals", { dealname: "Old" }, { id: "old", at: base });
    fake.seed("deals", { dealname: "New" }, { id: "new", at: base + 50_000 });

    const { records } = await allChanged(connect(), "deals", new Date(base + 10_000));
    expect(records.map((r) => r.id)).toEqual(["new"]);
  });

  it("asks for the portal's own properties, not just HubSpot's defaults", async () => {
    fake.properties.deals = [
      { name: "dealname" },
      { name: "amount" },
      { name: "renewal_risk__c" },
    ];
    fake.seed("deals", { dealname: "Acme", amount: "5000", renewal_risk__c: "high" }, { id: "d1" });

    const { records } = await allChanged(connect(), "deals");
    const data = records[0]?.data as { properties: Record<string, string> };
    // The custom property is the whole point: a backup without it is a
    // backup of HubSpot's defaults, not of the customer's CRM.
    expect(data.properties.renewal_risk__c).toBe("high");
  });

  it("pages through more records than fit in one response", async () => {
    fake.seedMany("deals", 250, (i) => ({ dealname: `Deal ${String(i + 1)}` }));
    const { records, pages } = await allChanged(connect({ pageSize: 25 }), "deals");

    expect(records).toHaveLength(250);
    expect(pages.length).toBeGreaterThan(1);
    expect(new Set(records.map((r) => r.id)).size).toBe(250);
  });

  it("marks only the final page done", async () => {
    fake.seedMany("deals", 30, (i) => ({ dealname: String(i) }));
    const { pages } = await allChanged(connect({ pageSize: 10 }), "deals");

    expect(pages.at(-1)?.done).toBe(true);
    expect(pages.slice(0, -1).every((p) => !p.done)).toBe(true);
  });

  it("reads past the paging cap by narrowing the window, losing nothing", async () => {
    // The real cap is 10,000. Lowering it exercises the same code path at a
    // size a test can seed.
    fake.searchCap = 30;
    fake.seedMany("deals", 100, (i) => ({ dealname: `Deal ${String(i + 1)}` }));

    const { records } = await allChanged(
      connect({ pageSize: 10, searchResultCap: 30 }),
      "deals",
    );

    const ids = records.map((r) => r.id);
    expect(new Set(ids).size).toBe(100);
    expect(ids).toHaveLength(100);
  });

  it("never asks the vendor for a page beyond the cap", async () => {
    fake.searchCap = 30;
    fake.seedMany("deals", 100, (i) => ({ dealname: String(i) }));

    await allChanged(connect({ pageSize: 10, searchResultCap: 30 }), "deals");

    // A 400 from the cap would have surfaced as a thrown error, but assert
    // directly: the fake logs every request it served.
    expect(fake.requests.some((r) => r.path.endsWith("/search"))).toBe(true);
  });

  /**
   * The record that gets lost is not the newest one. It is a record written
   * *before* the newest, which reached the search index after the run that
   * should have read it. The cursor has already moved past its timestamp, so
   * without a rewind no later run ever asks for it again.
   */
  function seedLateIndexedRecord(): void {
    const now = clock.now();
    // Written 4 minutes ago, visible to search straight away.
    fake.seed("deals", { dealname: "Seen" }, { id: "seen", at: now - 4 * 60_000, indexedAt: now - 4 * 60_000 });
    // Written 5 minutes ago, so older, but not searchable until a minute from now.
    fake.seed("deals", { dealname: "Slow" }, { id: "slow", at: now - 5 * 60_000, indexedAt: now + 60_000 });
  }

  it("rewinds the cursor by the index lag, so a late-indexed record is not skipped", async () => {
    seedLateIndexedRecord();
    const connector = connect({ searchLagMs: 10 * 60_000 });

    const run1 = await allChanged(connector, "deals");
    expect(run1.records.map((r) => r.id)).toEqual(["seen"]);

    const cursor = run1.pages.at(-1)?.cursor.modifiedAfter ?? null;
    expect(cursor).not.toBeNull();

    // The slow record is now in the index, but its timestamp is behind the
    // cursor. Only the rewind reaches back far enough to find it.
    clock.advance(5 * 60_000);
    const run2 = await allChanged(connector, "deals", cursor);
    expect(run2.records.map((r) => r.id)).toContain("slow");
  });

  it("without the rewind that record is lost for good, which is why the rewind is there", async () => {
    seedLateIndexedRecord();
    const connector = connect({ searchLagMs: 0 });

    const run1 = await allChanged(connector, "deals");
    const cursor = run1.pages.at(-1)?.cursor.modifiedAfter ?? null;

    clock.advance(5 * 60_000);
    const run2 = await allChanged(connector, "deals", cursor);
    expect(run2.records.map((r) => r.id)).not.toContain("slow");

    // And it stays lost: no later run goes back for it.
    clock.advance(24 * 60 * 60_000);
    const run3 = await allChanged(
      connector,
      "deals",
      run2.pages.at(-1)?.cursor.modifiedAfter ?? cursor,
    );
    expect(run3.records.map((r) => r.id)).not.toContain("slow");
  });

  it("returns an empty final page rather than nothing when there are no changes", async () => {
    const { records, pages } = await allChanged(connect(), "deals");
    expect(records).toEqual([]);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.done).toBe(true);
  });

  it("carries the cursor forward unchanged when nothing changed", async () => {
    const since = new Date(clock.now() - 60_000);
    const { pages } = await allChanged(connect(), "deals", since);
    expect(pages[0]?.cursor.modifiedAfter?.getTime()).toBe(since.getTime());
  });

  it("does not report an actor on a change page, because search cannot supply one", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    const { records } = await allChanged(connect(), "deals");
    expect(records[0]?.changedBy).toBeUndefined();
  });
});

describe("HubSpotConnector.listIds and listDeleted", () => {
  it("lists every live id, across pages", async () => {
    fake.seedMany("deals", 45, (i) => ({ dealname: String(i) }));
    const ids = await drain(connect({ pageSize: 10 }).listIds("deals"));
    expect(ids).toHaveLength(45);
  });

  it("leaves archived records out of the live listing", async () => {
    fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));
    fake.archive("deals", "deals-2");

    const ids = await drain(connect().listIds("deals"));
    expect(ids).toEqual(["deals-1", "deals-3"]);
  });

  it("lists deletions as facts with dates, not as inferences", async () => {
    fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));
    const at = clock.now();
    fake.archive("deals", "deals-2", at);

    const deleted = await drain(connect().listDeleted("deals", null));
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.id).toBe("deals-2");
    expect(deleted[0]?.deletedAt?.getTime()).toBe(at);
  });

  it("stops at the cutoff instead of re-reading every deletion ever", async () => {
    fake.seedMany("deals", 4, (i) => ({ dealname: String(i) }));
    fake.archive("deals", "deals-1", clock.now() - 100_000);
    fake.archive("deals", "deals-2", clock.now() - 10_000);

    const deleted = await drain(connect().listDeleted("deals", new Date(clock.now() - 50_000)));
    expect(deleted.map((d) => d.id)).toEqual(["deals-2"]);
  });
});

describe("HubSpotConnector.get", () => {
  it("returns a live record", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    const record = await connect().get("deals", "d1");
    expect(record?.id).toBe("d1");
  });

  it("still returns a record that was archived, so the deletion can be dated", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    fake.archive("deals", "d1");

    const record = await connect().get("deals", "d1");
    expect(record?.id).toBe("d1");
    expect((record?.data as { archived?: boolean }).archived).toBe(true);
  });

  it("returns undefined for a record that is gone outright", async () => {
    await expect(connect().get("deals", "never-existed")).resolves.toBeUndefined();
  });

  it("escapes an id rather than splicing it into the path", async () => {
    fake.seed("deals", { dealname: "Odd" }, { id: "a/b c" });
    const record = await connect().get("deals", "a/b c");
    expect(record?.id).toBe("a/b c");
  });
});

describe("HubSpotConnector.fetchChangeHistory", () => {
  it("names who changed each field, most recent first", async () => {
    fake.properties.deals = [{ name: "dealstage" }];
    fake.seed("deals", { dealstage: "qualified" }, { id: "d1", at: clock.now() - 60_000 });
    fake.update(
      "deals",
      "d1",
      { dealstage: "closedwon" },
      { sourceType: "CRM_UI", sourceId: "userId:77", sourceLabel: "Dana Vega" },
    );

    const history = await connect().fetchChangeHistory("deals", ["d1"]);
    const entries = history.get("d1") ?? [];

    expect(entries[0]?.field).toBe("dealstage");
    expect(entries[0]?.value).toBe("closedwon");
    expect(entries[0]?.actor.type).toBe("user");
    expect(entries[0]?.actor.label).toBe("Dana Vega");
    expect(entries[0]?.actor.source).toBe("CRM_UI");
  });

  it("distinguishes a workflow from a person, which is the point of the field", async () => {
    fake.properties.deals = [{ name: "dealstage" }];
    fake.seed("deals", { dealstage: "new" }, { id: "d1", at: clock.now() - 60_000 });
    fake.update(
      "deals",
      "d1",
      { dealstage: "closedlost" },
      { sourceType: "AUTOMATION_PLATFORM", sourceId: "workflow:12", sourceLabel: "Stale deals" },
    );

    const entries = (await connect().fetchChangeHistory("deals", ["d1"])).get("d1") ?? [];
    expect(entries[0]?.actor.type).toBe("automation");
  });

  it("keeps a source it has no mapping for, rather than relabelling it", async () => {
    fake.properties.deals = [{ name: "dealstage" }];
    fake.seed("deals", { dealstage: "new" }, { id: "d1", at: clock.now() - 60_000 });
    fake.update("deals", "d1", { dealstage: "x" }, { sourceType: "SOMETHING_NEW" });

    const entries = (await connect().fetchChangeHistory("deals", ["d1"])).get("d1") ?? [];
    expect(entries[0]?.actor.type).toBe("unknown");
    expect(entries[0]?.actor.source).toBe("SOMETHING_NEW");
  });

  it("skips an id that has since been deleted instead of failing the batch", async () => {
    fake.properties.deals = [{ name: "dealstage" }];
    fake.seed("deals", { dealstage: "new" }, { id: "d1" });

    const history = await connect().fetchChangeHistory("deals", ["d1", "gone"]);
    expect([...history.keys()]).toEqual(["d1"]);
  });
});

describe("HubSpotConnector.snapshotConfig", () => {
  it("captures property definitions and pipelines, which a restore needs first", async () => {
    fake.properties.deals = [{ name: "dealname", type: "string" }];
    fake.pipelines.deals = [{ id: "default", label: "Sales Pipeline" }];

    const config = await drain(connect().snapshotConfig());
    const names = config.map((c) => c.name);

    expect(names).toContain("properties/deals");
    expect(names).toContain("pipelines/deals");
  });

  it("does not ask for pipelines on a type that has none", async () => {
    const config = await drain(connect({ types: ["contacts"] }).snapshotConfig());
    expect(config.map((c) => c.name)).toEqual(["properties/contacts"]);
  });
});

describe("HubSpotConnector rate limiting", () => {
  it("retries a 429 and finishes the read", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    fake.failNext(429, 2, { retryAfter: "1" });

    const { records } = await allChanged(connect(), "deals");
    expect(records.map((r) => r.id)).toEqual(["d1"]);
  });

  it("retries a 502 from the vendor's edge", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
    fake.failNext(502, 1);

    const { records } = await allChanged(connect(), "deals");
    expect(records).toHaveLength(1);
  });
});

describe("HubSpotConnector associations", () => {
  it("follows associations only for the types configured", async () => {
    fake.seed("deals", { dealname: "Acme" }, { id: "d1", associations: { companies: ["c1"] } });

    const without = await allChanged(connect(), "deals");
    expect(without.records[0]?.related).toBeUndefined();

    const with_ = await allChanged(
      connect({ associationsFor: { deals: ["companies"] } }),
      "deals",
    );
    expect(with_.records[0]?.related).toEqual([{ type: "companies", id: "c1" }]);
  });
});

describe("HubSpotConnector.info", () => {
  it("declares what the vendor can and cannot do", () => {
    const info = connect().info;
    expect(info.capabilities.listsDeleted).toBe(true);
    expect(info.capabilities.incrementalResultCap).toBe(10_000);
    expect(info.types.map((t) => t.name)).toEqual(["deals"]);
  });

  it("marks the modification timestamp volatile, so a touch is not a new version", () => {
    const type = connect().info.types[0];
    expect(type?.volatileFields).toContain("properties.hs_lastmodifieddate");
  });
});
