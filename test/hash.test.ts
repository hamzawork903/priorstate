import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { canonicalJson, contentHash, contentHashExcluding, hashBytes } from "../src/core/hash.js";

describe("canonicalJson", () => {
  it("ignores key order", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
  });

  it("keeps array order, which is meaningful in a vendor response", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it("sorts keys at every depth", () => {
    expect(canonicalJson({ outer: { z: 1, a: { y: 2, b: 3 } } })).toBe(
      '{"outer":{"a":{"b":3,"y":2},"z":1}}',
    );
  });

  it("drops undefined values, as JSON does", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it("normalises values JSON cannot hold", () => {
    expect(canonicalJson({ a: NaN, b: Infinity, c: -0 })).toBe('{"a":null,"b":null,"c":0}');
  });

  it("writes dates as ISO strings", () => {
    expect(canonicalJson({ at: new Date("2026-12-09T06:00:00Z") })).toBe('{"at":"2026-12-09T06:00:00.000Z"}');
  });
});

describe("contentHash", () => {
  it("is stable across key order", () => {
    expect(contentHash({ a: 1, b: [1, { d: 4, c: 3 }] })).toBe(
      contentHash({ b: [1, { c: 3, d: 4 }], a: 1 }),
    );
  });

  it("changes when a value changes", () => {
    expect(contentHash({ amount: 100 })).not.toBe(contentHash({ amount: 0 }));
  });

  it("distinguishes a missing key from a null one", () => {
    expect(contentHash({ a: 1 })).not.toBe(contentHash({ a: 1, b: null }));
  });

  it("is prefixed and hex", () => {
    expect(contentHash({})).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("gives the same hash for any key ordering of the same object", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.integer()), (object) => {
        const shuffled = Object.fromEntries(Object.entries(object).reverse());
        expect(contentHash(shuffled)).toBe(contentHash(object));
      }),
    );
  });
});

describe("contentHashExcluding", () => {
  it("ignores a volatile field", () => {
    const before = { properties: { amount: 100, hs_time_in_stage: 11 } };
    const after = { properties: { amount: 100, hs_time_in_stage: 982 } };
    expect(contentHashExcluding(after, ["properties.hs_time_in_stage"])).toBe(
      contentHashExcluding(before, ["properties.hs_time_in_stage"]),
    );
  });

  it("still sees a real change beside a volatile one", () => {
    const before = { properties: { amount: 100, hs_time_in_stage: 11 } };
    const after = { properties: { amount: 0, hs_time_in_stage: 982 } };
    expect(contentHashExcluding(after, ["properties.hs_time_in_stage"])).not.toBe(
      contentHashExcluding(before, ["properties.hs_time_in_stage"]),
    );
  });

  it("excludes a field from every element of an array", () => {
    const before = { attachments: [{ name: "a.pdf", url: "https://x/1?sig=aaa" }] };
    const after = { attachments: [{ name: "a.pdf", url: "https://x/1?sig=zzz" }] };
    expect(contentHashExcluding(after, ["attachments.*.url"])).toBe(
      contentHashExcluding(before, ["attachments.*.url"]),
    );
  });

  it("leaves the caller's object untouched", () => {
    const value = { properties: { amount: 100, volatile: 1 } };
    contentHashExcluding(value, ["properties.volatile"]);
    expect(value.properties.volatile).toBe(1);
  });

  it("ignores a path that is not present", () => {
    expect(contentHashExcluding({ a: 1 }, ["b.c.d"])).toBe(contentHash({ a: 1 }));
  });
});

describe("hashBytes", () => {
  it("matches the known SHA-256 of an empty input", () => {
    expect(hashBytes(new Uint8Array())).toBe(
      "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });
});
