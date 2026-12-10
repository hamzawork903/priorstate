import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changedValues, exportRecords, versionsToCompare } from "../src/core/inspect.js";
import { contentHash } from "../src/core/hash.js";
import { openLocalBackend } from "../src/store/local.js";
import { PlaintextCipher } from "../src/store/cipher.js";
import { Store } from "../src/store/store.js";

describe("changedValues", () => {
  it("names the field and shows both values", () => {
    const changes = changedValues({ a: 1, b: "same" }, { a: 2, b: "same" });

    expect(changes).toEqual([{ field: "a", before: 1, after: 2 }]);
  });

  it("marks an absent field apart from a null one", () => {
    expect(changedValues({ a: 1 }, {})).toEqual([{ field: "a", before: 1, after: undefined }]);
    expect(changedValues({ a: 1 }, { a: null })).toEqual([{ field: "a", before: 1, after: null }]);
  });

  it("ignores a volatile field, including by wildcard", () => {
    const before = { updated: "1", items: [{ url: "a" }] };
    const after = { updated: "2", items: [{ url: "b" }] };

    expect(changedValues(before, after, ["updated", "items"])).toEqual([]);
    expect(changedValues({ x: { y: 1 } }, { x: { y: 2 } }, ["x.*"])).toEqual([]);
  });

  it("reports a record whose whole shape changed", () => {
    const changes = changedValues({ a: 1 }, null);

    expect(changes).toEqual([{ field: "(record)", before: { a: 1 }, after: null }]);
  });
});

describe("reading a store back", () => {
  let root: string;
  let store: Store;

  const at = (seconds: number): Date => new Date(Date.parse("2026-08-03T02:00:00.000Z") + seconds * 1000);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "saas-backup-inspect-"));
    store = await Store.create(await openLocalBackend(root), new PlaintextCipher(), {
      createdBy: "test",
      now: at(0),
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function put(id: string, data: unknown, seconds: number, deleted = false): Promise<void> {
    await store.putVersion({
      connector: "jira",
      type: "issues",
      id,
      fetchedAt: at(seconds),
      modifiedAt: at(seconds),
      contentHash: contentHash(data),
      data,
      ...(deleted ? { deleted: true, deletedKind: "missing" as const } : {}),
    });
  }

  it("lists a record id as the vendor spells it, not as a path segment", async () => {
    // An id with a slash and a space is encoded in the path. Returned encoded,
    // deletion detection would compare it against the vendor's raw id, find no
    // match, and declare the record deleted on every single run.
    const id = "ENG/42 beta";
    await put(id, { summary: "Odd id" }, 0);

    const ids: string[] = [];
    for await (const stored of store.listRecordIds("jira", "issues")) ids.push(stored);

    expect(ids).toEqual([id]);
  });

  it("recovers an id too long to keep in the path", async () => {
    // Over the path-length limit the segment is a hash, which cannot be
    // reversed. The id is read from inside the file, where it always is.
    const id = `ENG-${"9".repeat(300)}`;
    await put(id, { summary: "Very long id" }, 0);

    const ids: string[] = [];
    for await (const stored of store.listRecordIds("jira", "issues")) ids.push(stored);

    expect(ids).toEqual([id]);
  });

  it("lists the connectors and types that have records", async () => {
    await put("1", { summary: "One" }, 0);

    const connectors: string[] = [];
    for await (const c of store.listConnectors()) connectors.push(c);
    const types: string[] = [];
    for await (const t of store.listTypes("jira")) types.push(t);

    expect(connectors).toEqual(["jira"]);
    expect(types).toEqual(["issues"]);
  });

  it("compares the last two versions by default", async () => {
    await put("1", { summary: "First", status: "To Do" }, 0);
    await put("1", { summary: "Second", status: "To Do" }, 60);
    await put("1", { summary: "Third", status: "Done" }, 120);

    const pair = await versionsToCompare(store, "jira", "issues", "1");
    const changes = changedValues(pair?.before.data, pair?.after.data);

    expect(changes.map((c) => c.field)).toEqual(["status", "summary"]);
  });

  it("compares against the version in force at a moment", async () => {
    await put("1", { amount: 48_000 }, 0);
    await put("1", { amount: 24_000 }, 60);
    await put("1", { amount: 0 }, 120);

    // 30 seconds in, the first version was still in force.
    const pair = await versionsToCompare(store, "jira", "issues", "1", { from: at(30) });
    const changes = changedValues(pair?.before.data, pair?.after.data);

    expect(changes).toEqual([{ field: "amount", before: 48_000, after: 0 }]);
  });

  it("returns nothing for a record that was never stored", async () => {
    expect(await versionsToCompare(store, "jira", "issues", "absent")).toBeUndefined();
  });

  it("exports every record as it stood at a moment", async () => {
    await put("1", { summary: "Before" }, 0);
    await put("2", { summary: "Untouched" }, 0);
    await put("1", { summary: "After" }, 120);

    const current: Record<string, unknown> = {};
    for await (const record of exportRecords({ store, connector: "jira" })) {
      current[record.id] = (record.version?.data as { summary: string }).summary;
    }
    expect(current).toEqual({ "1": "After", "2": "Untouched" });

    const earlier: Record<string, unknown> = {};
    for await (const record of exportRecords({ store, connector: "jira", at: at(60) })) {
      earlier[record.id] = (record.version?.data as { summary: string }).summary;
    }
    expect(earlier).toEqual({ "1": "Before", "2": "Untouched" });
  });

  it("leaves a deleted record out unless it is asked for", async () => {
    await put("1", { summary: "Here" }, 0);
    await put("1", null, 60, true);

    const live: string[] = [];
    for await (const record of exportRecords({ store, connector: "jira" })) live.push(record.id);
    expect(live).toEqual([]);

    const all: { id: string; version: unknown }[] = [];
    for await (const record of exportRecords({ store, connector: "jira", includeDeleted: true })) {
      all.push({ id: record.id, version: record.version });
    }
    expect(all).toEqual([{ id: "1", version: null }]);
  });

  it("exports a record that existed before it was deleted", async () => {
    await put("1", { summary: "Here" }, 0);
    await put("1", null, 60, true);

    const earlier: string[] = [];
    for await (const record of exportRecords({ store, connector: "jira", at: at(30) })) {
      earlier.push((record.version?.data as { summary: string }).summary);
    }

    // The whole point of keeping versions: the record is gone from the vendor
    // and still readable here.
    expect(earlier).toEqual(["Here"]);
  });
});
