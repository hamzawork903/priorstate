import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  diffFields,
  FieldTally,
  flatten,
  isEmpty,
  MAX_TRACKED_VALUES,
  WHOLE_RECORD,
} from "../src/core/diff.js";
import { contentHash } from "../src/core/hash.js";

describe("flatten", () => {
  it("gives a dot path for each leaf", () => {
    const flat = flatten({ id: "1", properties: { name: "Acme", amount: "5000" } });
    expect([...flat.keys()].sort()).toEqual(["id", "properties.amount", "properties.name"]);
  });

  it("treats an array as one leaf, not as many fields", () => {
    const flat = flatten({ tags: ["a", "b", "c"] });
    expect([...flat.keys()]).toEqual(["tags"]);
  });

  it("keeps an empty object as a leaf rather than dropping it", () => {
    const flat = flatten({ meta: {} });
    expect(flat.get("meta")).toEqual({});
  });

  it("escapes a key containing a dot, so the path stays unambiguous", () => {
    const flat = flatten({ "a.b": 1, a: { b: 2 } });
    expect([...flat.keys()].sort()).toEqual(["a%2Eb", "a.b"]);
  });

  /**
   * The root used to be marked by an empty prefix, but `""` is a key JSON
   * allows, so a top-level `""` produced the empty path, was mistaken for the
   * root, and was dropped. These are the cases the property test found.
   */
  it("keeps a field whose key is the empty string", () => {
    const flat = flatten({ "": false });
    expect([...flat.keys()]).toEqual([""]);
    expect(flat.get("")).toBe(false);
  });

  it("does not collide an empty-string key with the root", () => {
    expect([...flatten({ "": { a: 1 } }).keys()]).toEqual([".a"]);
    expect([...flatten({ a: 1 }).keys()]).toEqual(["a"]);
  });

  it("still gives the root object no path of its own", () => {
    expect([...flatten({}).keys()]).toEqual([]);
    expect([...flatten(null).keys()]).toEqual([]);
  });
});

describe("diffFields", () => {
  it("finds nothing between a record and itself", () => {
    const record = { id: "1", properties: { name: "Acme", amount: "5000" } };
    expect(diffFields(record, structuredClone(record))).toEqual([]);
  });

  it("finds nothing when only key order differs", () => {
    expect(diffFields({ a: 1, b: 2 }, { b: 2, a: 1 })).toEqual([]);
  });

  it("names the field that changed, and only that one", () => {
    const before = { properties: { name: "Acme", amount: "5000" } };
    const after = { properties: { name: "Acme", amount: "0" } };

    const changes = diffFields(before, after);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.field).toBe("properties.amount");
  });

  it("never carries the value, only its hash", () => {
    const changes = diffFields({ secret: "old" }, { secret: "a-customer-email@example.test" });
    expect(JSON.stringify(changes)).not.toContain("example.test");
    expect(changes[0]?.valueHash).toBe(contentHash("a-customer-email@example.test"));
  });

  it("marks a field set to empty, which is what a wipe looks like", () => {
    expect(diffFields({ a: "x" }, { a: "" })[0]?.emptied).toBe(true);
    expect(diffFields({ a: "x" }, { a: null })[0]?.emptied).toBe(true);
    expect(diffFields({ a: ["x"] }, { a: [] })[0]?.emptied).toBe(true);
    expect(diffFields({ a: "x" }, { a: "y" })[0]?.emptied).toBe(false);
  });

  it("distinguishes a field removed from a field emptied", () => {
    const removed = diffFields({ a: "x" }, {})[0];
    expect(removed?.removed).toBe(true);
    expect(removed?.emptied).toBe(false);
  });

  it("marks a field that gained a value as added, not changed", () => {
    expect(diffFields({}, { a: "x" })[0]?.added).toBe(true);
    expect(diffFields({ a: null }, { a: "x" })[0]?.added).toBe(true);
  });

  it("ignores the fields a connector declares volatile", () => {
    const before = { properties: { name: "Acme", hs_lastmodifieddate: "1" } };
    const after = { properties: { name: "Acme", hs_lastmodifieddate: "2" } };
    expect(diffFields(before, after, ["properties.hs_lastmodifieddate"])).toEqual([]);
  });

  it("honours a wildcard in a volatile path", () => {
    const before = { attachments: [{ url: "a" }] };
    const after = { attachments: [{ url: "b" }] };
    // The array is one leaf, so the wildcard has to match the leaf path.
    expect(diffFields(before, after, ["attachments"])).toEqual([]);
    expect(diffFields({ a: { b: 1 } }, { a: { b: 2 } }, ["*.b"])).toEqual([]);
  });

  it("returns fields in a stable order whatever order the keys arrive in", () => {
    const a = diffFields({ z: 1, a: 1 }, { z: 2, a: 2 }).map((c) => c.field);
    const b = diffFields({ a: 1, z: 1 }, { a: 2, z: 2 }).map((c) => c.field);
    expect(a).toEqual(b);
    expect(a).toEqual(["a", "z"]);
  });

  it("reports a whole-record replacement as one change", () => {
    const changes = diffFields({ a: 1 }, null);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.field).toBe(WHOLE_RECORD);
    expect(changes[0]?.emptied).toBe(true);
  });

  /**
   * Counterexamples the property test below produced on 15 December 2026.
   * They are pinned here because fast-check draws a new seed each run: the
   * property is the net, and these are the fish it caught.
   */
  it.each([
    [{ "": false }, {}],
    [{ "": { a: 1 } }, { a: 1 }],
    [{ "": 1 }, { "": 2 }],
    [{}, { "": null }],
  ])("sees a change between %j and %j, where the key is the empty string", (before, after) => {
    expect(contentHash(before)).not.toBe(contentHash(after));
    expect(diffFields(before, after).length).toBeGreaterThan(0);
  });

  it("finds a change whenever the content hash moved, for any pair of records", () => {
    const value = fc.jsonValue({ maxDepth: 3 });
    fc.assert(
      fc.property(value, value, (before, after) => {
        const changed = diffFields(before, after).length > 0;
        const hashesDiffer = contentHash(before) !== contentHash(after);
        // A hash that moved must show up as at least one field change, or a
        // new version would be stored with nothing to explain it.
        if (hashesDiffer) expect(changed).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});

describe("isEmpty", () => {
  it("treats null, blank strings and empty lists as no value", () => {
    expect(isEmpty(null)).toBe(true);
    expect(isEmpty(undefined)).toBe(true);
    expect(isEmpty("   ")).toBe(true);
    expect(isEmpty([])).toBe(true);
  });

  it("does not treat zero or false as no value", () => {
    expect(isEmpty(0)).toBe(false);
    expect(isEmpty(false)).toBe(false);
  });
});

describe("FieldTally", () => {
  it("counts how many records changed each field", () => {
    const tally = new FieldTally();
    for (let i = 0; i < 3; i += 1) {
      tally.add(diffFields({ a: "x", b: "y" }, { a: String(i), b: "y" }));
    }

    const summary = tally.summarise();
    expect(summary).toHaveLength(1);
    expect(summary[0]?.field).toBe("a");
    expect(summary[0]?.records).toBe(3);
  });

  it("counts the most common new value, which is what an overwrite looks like", () => {
    const tally = new FieldTally();
    for (let i = 0; i < 100; i += 1) {
      tally.add(diffFields({ amount: String(i + 1) }, { amount: "0" }));
    }

    const summary = tally.summarise()[0];
    expect(summary?.records).toBe(100);
    expect(summary?.topValueCount).toBe(100);
    expect(summary?.distinctValues).toBe(1);
  });

  it("shows no concentration when every record got a different value", () => {
    const tally = new FieldTally();
    for (let i = 0; i < 100; i += 1) {
      tally.add(diffFields({ amount: "0" }, { amount: String(i + 1) }));
    }

    const summary = tally.summarise()[0];
    expect(summary?.topValueCount).toBe(1);
    expect(summary?.distinctValues).toBe(100);
  });

  it("stops counting distinct values rather than let one run exhaust memory", () => {
    const tally = new FieldTally();
    for (let i = 0; i < MAX_TRACKED_VALUES + 50; i += 1) {
      tally.add([
        { field: "a", valueHash: `sha256:${String(i)}`, emptied: false, added: false, removed: false },
      ]);
    }

    const summary = tally.summarise()[0];
    expect(summary?.records).toBe(MAX_TRACKED_VALUES + 50);
    expect(summary?.distinctValues).toBe(MAX_TRACKED_VALUES);
    expect(summary?.valuesTruncated).toBe(true);
  });

  it("puts the most-changed field first", () => {
    const tally = new FieldTally();
    tally.add(diffFields({ a: 1, b: 1 }, { a: 2, b: 2 }));
    tally.add(diffFields({ b: 1 }, { b: 3 }));
    tally.add(diffFields({ b: 1 }, { b: 4 }));

    expect(tally.summarise().map((s) => s.field)).toEqual(["b", "a"]);
  });
});
