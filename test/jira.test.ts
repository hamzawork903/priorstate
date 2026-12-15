import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeJira, parseJql, parseJqlDate } from "./fakes/jira.js";
import { ISSUE_TYPE, JiraConnector, jqlDate, type JiraOptions } from "../src/connectors/jira.js";
import type { ChangePage, Connector, FetchedRecord } from "../src/connectors/types.js";

const EMAIL = "backup@example.invalid";
const TOKEN = "fake-api-token";

/** A clock the tests move by hand, so the search lag is deterministic. */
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

let fake: FakeJira;
let clock: StepClock;

beforeEach(async () => {
  clock = new StepClock();
  fake = new FakeJira();
  fake.now = () => clock.now();
  await fake.start();
});

afterEach(async () => {
  await fake.stop();
});

function connect(options: Partial<JiraOptions> = {}): JiraConnector {
  return new JiraConnector({
    site: "https://example.atlassian.net",
    email: EMAIL,
    token: TOKEN,
    baseUrl: fake.url,
    searchLagMs: 0,
    clock,
    ...options,
  });
}

async function drain<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
}

async function allChanged(
  connector: JiraConnector,
  since: Date | null = null,
): Promise<{ records: FetchedRecord[]; pages: ChangePage[] }> {
  const pages = await drain(connector.changes(ISSUE_TYPE, { modifiedAfter: since }));
  return { records: pages.flatMap((p) => p.records), pages };
}

describe("credentials and capabilities", () => {
  it("reports the account and its timezone", async () => {
    fake.timeZone = "Europe/London";
    const result = await connect().check();

    expect(result.ok).toBe(true);
    expect(result.identity).toContain("Backup Service");
    expect(result.warnings.join(" ")).toContain("Europe/London");
  });

  it("rejects a bad token without pretending the site is down", async () => {
    const result = await connect({ token: "wrong" }).check();

    expect(result.ok).toBe(false);
    expect(result.problems).toEqual(["the email and API token were rejected"]);
  });

  it("says plainly that Jira cannot confirm a deletion", async () => {
    const connector = connect();

    expect(connector.info.capabilities.listsDeleted).toBe(false);
    expect("listDeleted" in (connector as Connector)).toBe(false);

    const result = await connector.check();
    expect(result.warnings.join(" ")).toContain("never confirmed");
  });

  it("refuses a project key that would change the shape of the query", () => {
    expect(() => connect({ projects: ['ENG") OR project in ("OPS'] })).toThrow(/project key/);
  });

  it("warns when this machine's clock disagrees with Jira's", async () => {
    // The rewind assumes the two clocks roughly agree. If they do not, the
    // margin is spent before the cursor ever uses it.
    const connector = new JiraConnector({
      site: "https://example.atlassian.net",
      email: EMAIL,
      token: TOKEN,
      baseUrl: fake.url,
      searchLagMs: 60_000,
    });
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 10 * 60_000;
      const result = await connector.check();
      expect(result.warnings.join(" ")).toMatch(/clock differs/);
    } finally {
      Date.now = realNow;
    }
  });
});

describe("reading changes", () => {
  it("stores every field the site defines, not a default subset", async () => {
    fake.seed("ENG", { summary: "Login fails", customfield_10042: "Tier 1" });

    const { records } = await allChanged(connect());

    expect(records).toHaveLength(1);
    const fields = (records[0]?.data as { fields: Record<string, unknown> }).fields;
    expect(fields.customfield_10042).toBe("Tier 1");
  });

  it("keys a record on the issue id, not the key", async () => {
    const issue = fake.seed("ENG", { summary: "Moves later" }, { id: "900", key: "ENG-1" });

    const { records } = await allChanged(connect());

    // A project move changes the key. Keying on it would record the move as a
    // delete and a create, which is exactly what the alerts exist to catch.
    expect(records[0]?.id).toBe(issue.id);
    expect(records[0]?.id).not.toBe(issue.key);
  });

  it("pages through more issues than one page holds", async () => {
    fake.pageSize = 10;
    fake.seedMany("ENG", 35, (i) => ({ summary: `Issue ${String(i)}` }));

    const { records, pages } = await allChanged(connect({ pageSize: 10 }));

    expect(records).toHaveLength(35);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.at(-1)?.done).toBe(true);
    expect(new Set(records.map((r) => r.id)).size).toBe(35);
  });

  it("moves the cursor forward only as far as the newest change read", async () => {
    const base = clock.now() - 60 * 60_000;
    fake.seedMany("ENG", 3, (i) => ({ summary: `Issue ${String(i)}` }), {
      startAt: base,
      stepMs: 60_000,
    });

    const { pages } = await allChanged(connect());
    const cursor = pages.at(-1)?.cursor.modifiedAfter;

    expect(cursor?.getTime()).toBe(base + 2 * 60_000);
    expect(cursor?.getTime()).toBeLessThan(clock.now());
  });

  it("reads nothing new when nothing changed", async () => {
    fake.seedMany("ENG", 4, (i) => ({ summary: `Issue ${String(i)}` }));
    const connector = connect();

    const first = await allChanged(connector);
    const cursor = first.pages.at(-1)?.cursor.modifiedAfter ?? null;
    const second = await allChanged(connector, cursor);

    // The boundary issue comes back, because JQL's `>=` includes it. Nothing
    // beyond it should.
    expect(second.records.length).toBeLessThanOrEqual(1);
  });

  it("stops rather than looping when Jira repeats a page token", async () => {
    fake.pageSize = 5;
    fake.repeatNextToken = true;
    fake.seedMany("ENG", 20, (i) => ({ summary: `Issue ${String(i)}` }));

    await expect(allChanged(connect({ pageSize: 5 }))).rejects.toThrow(/already issued/);
  });

  it("limits the read to the configured projects", async () => {
    fake.seed("ENG", { summary: "Engineering" });
    fake.seed("OPS", { summary: "Operations" });

    const { records } = await allChanged(connect({ projects: ["ENG"] }));

    expect(records).toHaveLength(1);
    expect((records[0]?.data as { key: string }).key).toBe("ENG-1");
  });
});

describe("the search index lag", () => {
  it("loses an issue without the rewind, and keeps it with one", async () => {
    const connector = connect({ searchLagMs: 0 });
    fake.searchLagMs = 0;

    // Written five minutes ago, but it only reaches the search index now.
    const late = fake.seed("ENG", { summary: "Late to the index" }, { at: clock.now() - 5 * 60_000 });
    late.indexedAt = clock.now() + 30_000;
    fake.seed("ENG", { summary: "Already indexed" }, { at: clock.now() - 30_000 });

    const first = await allChanged(connector);
    const cursor = first.pages.at(-1)?.cursor.modifiedAfter ?? null;
    expect(first.records.map((r) => r.id)).not.toContain(late.id);

    clock.advance(60_000);

    // With no rewind the cursor has already passed the late issue's own
    // timestamp, so it is never read again.
    const without = await allChanged(connector, cursor);
    expect(without.records.map((r) => r.id)).not.toContain(late.id);

    // With a rewind wide enough to cover the lag, it comes back.
    const withRewind = await allChanged(connect({ searchLagMs: 10 * 60_000 }), cursor);
    expect(withRewind.records.map((r) => r.id)).toContain(late.id);
  });
});

describe("timezones", () => {
  it("formats the cursor in the account's timezone, not UTC", () => {
    const at = new Date("2026-06-01T23:30:00.000Z");

    expect(jqlDate(at, "UTC")).toBe("2026/06/01 23:30");
    // Eleven hours out. A UTC query against a Sydney site reads from the wrong
    // day entirely.
    expect(jqlDate(at, "Australia/Sydney")).toBe("2026/06/02 09:30");
    expect(jqlDate(at, "America/Los_Angeles")).toBe("2026/06/01 16:30");
  });

  it("renders midnight as 00:00", () => {
    expect(jqlDate(new Date("2026-06-01T00:00:00.000Z"), "UTC")).toBe("2026/06/01 00:00");
  });

  it("reads changes correctly against a site that is not on UTC", async () => {
    fake.timeZone = "Australia/Sydney";
    const connector = connect();

    const old = fake.seed("ENG", { summary: "Day before yesterday" }, { at: clock.now() - 48 * 3_600_000 });
    const recent = fake.seed("ENG", { summary: "Six hours ago" }, { at: clock.now() - 6 * 3_600_000 });

    const first = await allChanged(connector);
    expect(first.records.map((r) => r.id)).toEqual([old.id, recent.id]);

    const cursor = first.pages.at(-1)?.cursor.modifiedAfter ?? null;
    clock.advance(60_000);
    const fresh = fake.seed("ENG", { summary: "Just now" });

    const second = await allChanged(connector, cursor);
    const ids = second.records.map((r) => r.id);
    expect(ids).toContain(fresh.id);
    // `>=` always returns the boundary issue again; nothing older should come
    // back. An eleven-hour timezone error would drag the whole history in.
    expect(ids).toContain(recent.id);
    expect(ids).not.toContain(old.id);
  });

  it("round-trips a JQL datetime through the account's zone", () => {
    const at = Date.parse("2026-06-01T23:30:00.000Z");
    for (const zone of ["UTC", "Australia/Sydney", "America/Los_Angeles", "Asia/Kolkata"]) {
      expect(parseJqlDate(jqlDate(new Date(at), zone), zone)).toBe(at);
    }
  });
});

describe("truncated comments and worklogs", () => {
  it("fetches the whole thread when search returned a slice of it", async () => {
    fake.embeddedLimit = 2;
    const issue = fake.seed("ENG", { summary: "Long thread" });
    for (let i = 0; i < 7; i += 1) fake.addComment(issue.id, `Comment ${String(i)}`);
    fake.addWorklog(issue.id, 3600);
    fake.addWorklog(issue.id, 1800);
    fake.addWorklog(issue.id, 900);

    const { records } = await allChanged(connect());
    const fields = (records[0]?.data as { fields: Record<string, { comments?: unknown[]; worklogs?: unknown[]; total: number; maxResults: number } > }).fields;

    expect(fields.comment?.comments).toHaveLength(7);
    expect(fields.comment?.total).toBe(7);
    expect(fields.worklog?.worklogs).toHaveLength(3);
  });

  it("normalises the paging fields so an unchanged issue hashes the same both ways", async () => {
    fake.embeddedLimit = 1;
    const issue = fake.seed("ENG", { summary: "Same either way" });
    fake.addComment(issue.id, "One");
    fake.addComment(issue.id, "Two");

    const connector = connect();
    const { records } = await allChanged(connector);
    const direct = await connector.get(ISSUE_TYPE, issue.id);

    // Read through search the embedded list is truncated; read directly it is
    // not. Unless the paging fields are normalised, the two disagree and every
    // run writes a new version of an issue nobody touched.
    expect(JSON.stringify(records[0]?.data)).toBe(JSON.stringify(direct?.data));
  });
});

describe("deletions", () => {
  it("lists every live id so the core can spot what is gone", async () => {
    const issues = fake.seedMany("ENG", 6, (i) => ({ summary: `Issue ${String(i)}` }));
    fake.pageSize = 2;

    const ids = await drain(connect({ pageSize: 2 }).listIds(ISSUE_TYPE));

    expect(new Set(ids)).toEqual(new Set(issues.map((i) => i.id)));
  });

  it("returns nothing for an issue that is gone", async () => {
    const issue = fake.seed("ENG", { summary: "Here for now" });
    const connector = connect();
    expect(await connector.get(ISSUE_TYPE, issue.id)).toBeDefined();

    fake.delete(issue.id);

    expect(await connector.get(ISSUE_TYPE, issue.id)).toBeUndefined();
  });

  it("returns nothing for an issue the account cannot see, which is why it is only 'missing'", async () => {
    const issue = fake.seed("OPS", { summary: "Hidden by permissions" });
    fake.visibleProjects = new Set(["ENG"]);

    // Jira answers 404 for "deleted" and for "not yours". The core must not
    // call either a confirmed deletion.
    expect(await connect().get(ISSUE_TYPE, issue.id)).toBeUndefined();
  });
});

describe("change history", () => {
  it("reports who changed which field", async () => {
    const issue = fake.seed("ENG", { summary: "Before", status: "To Do" });
    fake.update(
      issue.id,
      { status: "Done" },
      { author: { accountId: "acct-7", displayName: "Rae Okonkwo", accountType: "atlassian" } },
    );

    const history = await connect().fetchChangeHistory(ISSUE_TYPE, [issue.id]);
    const entries = history.get(issue.id) ?? [];

    expect(entries).toHaveLength(1);
    expect(entries[0]?.field).toBe("status");
    expect(entries[0]?.value).toBe("Done");
    expect(entries[0]?.actor).toMatchObject({ type: "user", id: "acct-7", label: "Rae Okonkwo" });
  });

  it("keeps an app apart from a person", async () => {
    const issue = fake.seed("ENG", { summary: "Automated" });
    fake.update(
      issue.id,
      { labels: "bulk" },
      { author: { accountId: "app-1", displayName: "Bulk Editor", accountType: "app" } },
    );

    const history = await connect().fetchChangeHistory(ISSUE_TYPE, [issue.id]);

    // "One actor changed 40,000 issues" reads very differently for an app.
    expect(history.get(issue.id)?.[0]?.actor).toMatchObject({ type: "integration", source: "app" });
  });

  it("falls back to one request per issue when the bulk endpoint is not there", async () => {
    fake.bulkChangelog = false;
    const issue = fake.seed("ENG", { summary: "Before" });
    fake.update(issue.id, { summary: "After" });

    const history = await connect().fetchChangeHistory(ISSUE_TYPE, [issue.id]);

    expect(history.get(issue.id)?.[0]?.field).toBe("summary");
    expect(fake.requests.some((r) => r.path.endsWith("/changelog"))).toBe(true);
  });
});

describe("attachments", () => {
  it("lists an attachment and fetches its bytes", async () => {
    const issue = fake.seed("ENG", { summary: "With a file" });
    const bytes = new TextEncoder().encode("synthetic attachment contents");
    const attachment = fake.addAttachment(issue.id, "notes.txt", bytes, { mimeType: "text/plain" });

    const connector = connect();
    const { records } = await allChanged(connector);
    const refs = records[0]?.attachments ?? [];

    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ name: "notes.txt", ref: attachment.id, contentType: "text/plain" });
    expect(await connector.fetchAttachment(refs[0]!)).toEqual(bytes);
  });
});

describe("configuration", () => {
  it("snapshots the configuration a restore would need", async () => {
    fake.seed("ENG", { summary: "Anything" });
    fake.config = {
      field: [{ id: "customfield_10042", name: "Tier" }],
      issuetype: [{ id: "10001", name: "Bug" }],
      status: [{ id: "3", name: "In Progress" }],
      issueLinkType: { issueLinkTypes: [{ id: "10000", name: "Blocks" }] },
    };

    const objects = await drain(connect().snapshotConfig());
    const byName = new Map(objects.map((o) => [o.name, o.data]));

    expect(byName.get("fields")).toEqual([{ id: "customfield_10042", name: "Tier" }]);
    // Unwrapped, so the stored shape is the list rather than the envelope.
    expect(byName.get("issue-link-types")).toEqual([{ id: "10000", name: "Blocks" }]);
    expect(byName.get("projects")).toHaveLength(1);
  });

  it("skips configuration the account is not allowed to read", async () => {
    fake.seed("ENG", { summary: "Anything" });
    fake.config = { field: [{ id: "customfield_1" }] };

    // Everything else 404s. A backup account with no admin rights is normal,
    // and must not turn into a failed run.
    const objects = await drain(connect().snapshotConfig());

    expect(objects.map((o) => o.name)).toEqual(["fields", "projects"]);
  });
});

describe("rate limits", () => {
  it("retries a 429 and finishes", async () => {
    fake.seed("ENG", { summary: "Worth waiting for" });
    fake.failNext(429, 2, { retryAfter: "1" });

    const { records } = await allChanged(connect());

    expect(records).toHaveLength(1);
  });
});

describe("the fake's own JQL", () => {
  it("rejects a query Jira would reject", () => {
    expect(() => parseJql('summary ~ "anything" ORDER BY updated ASC', "UTC")).toThrow(/unsupported/);
    expect(() => parseJql('updated >= "2026-06-01 10:00:30"', "UTC")).toThrow(/invalid/);
  });

  /**
   * Found by the first live run against a real Jira site, on 15 December 2026.
   *
   * A first run with no project list produced `ORDER BY updated ASC` and
   * nothing else, which Jira Cloud refuses. The fake accepted it, so the whole
   * suite passed against a connector that could not read any real site. The
   * fake now enforces the rule, which makes every other test in this file a
   * guard against it coming back.
   */
  it("refuses a query carrying no restriction, as Jira Cloud does", () => {
    expect(() => parseJql("ORDER BY updated ASC", "UTC")).toThrow(/Unbounded JQL queries/);
    expect(() => parseJql("", "UTC")).toThrow(/Unbounded JQL queries/);
  });

  it("accepts the restriction the connector adds when it has no other", () => {
    expect(parseJql("project is not EMPTY ORDER BY updated ASC", "UTC")).toEqual({
      orderBy: "updated",
    });
  });

  it("reads a bare date as midnight in the account's zone", () => {
    expect(parseJqlDate("2026-06-01", "UTC")).toBe(Date.parse("2026-06-01T00:00:00.000Z"));
    expect(parseJqlDate("2026-06-01 00:00", "Australia/Sydney")).toBe(
      Date.parse("2026-05-31T14:00:00.000Z"),
    );
  });
});
