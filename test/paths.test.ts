import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  blobPath,
  configPath,
  decodeSegment,
  encodeSegment,
  recordVersionPath,
  timestampForPath,
  timestampFromPath,
} from "../src/core/paths.js";

describe("encodeSegment", () => {
  it("leaves a plain id alone", () => {
    expect(encodeSegment("18446744073709551616")).toBe("18446744073709551616");
  });

  it("encodes characters that would break a path", () => {
    expect(encodeSegment("a/b")).toBe("a%2Fb");
    expect(encodeSegment("a b")).toBe("a%20b");
    expect(encodeSegment("PROJ-1:2")).toBe("PROJ-1%3A2");
  });

  it("encodes the directory names a filesystem reserves", () => {
    expect(encodeSegment(".")).toBe("%2E");
    expect(encodeSegment("..")).toBe("%2E%2E");
  });

  it("encodes non-ASCII as UTF-8 bytes", () => {
    expect(encodeSegment("café")).toBe("caf%C3%A9");
  });

  it("hashes a segment too long for a filesystem", () => {
    const encoded = encodeSegment("x".repeat(300));
    expect(encoded).toMatch(/^h_[0-9a-f]{64}$/);
  });

  it("rejects an empty segment", () => {
    expect(() => encodeSegment("")).toThrow(RangeError);
  });

  it("round-trips any id that was not hashed", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 50 }), (id) => {
        const encoded = encodeSegment(id);
        fc.pre(!encoded.startsWith("h_"));
        expect(decodeSegment(encoded)).toBe(id);
      }),
    );
  });

  it("never produces a path separator or a reserved name", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (id) => {
        const encoded = encodeSegment(id);
        expect(encoded).not.toContain("/");
        expect(encoded).not.toContain("\\");
        expect(encoded).not.toBe(".");
        expect(encoded).not.toBe("..");
      }),
    );
  });

  it("gives different ids different segments", () => {
    // Case matters to a vendor but not to Windows, so distinct ids must not
    // collide after encoding once case is folded.
    expect(encodeSegment("Deal-1").toLowerCase()).not.toBe(encodeSegment("deal%2D1").toLowerCase());
  });
});

describe("timestamps in paths", () => {
  it("replaces the colons a filesystem dislikes", () => {
    expect(timestampForPath(new Date("2026-12-09T06:00:12.000Z"))).toBe("2026-12-09T06-00-12Z");
  });

  it("round-trips", () => {
    const at = new Date("2026-12-09T06:00:12.000Z");
    expect(timestampFromPath(timestampForPath(at)).toISOString()).toBe(at.toISOString());
  });

  it("round-trips from a full file name", () => {
    expect(timestampFromPath("2026-12-09T06-00-12Z.json.age").toISOString()).toBe(
      "2026-12-09T06:00:12.000Z",
    );
  });

  it("sorts lexically in time order, so a directory listing is chronological", () => {
    const names = [
      timestampForPath(new Date("2026-12-10T06:00:00Z")),
      timestampForPath(new Date("2026-01-09T06:00:00Z")),
      timestampForPath(new Date("2026-12-09T23:59:59Z")),
    ];
    expect([...names].sort()).toEqual([
      "2026-01-09T06-00-00Z",
      "2026-12-09T23-59-59Z",
      "2026-12-10T06-00-00Z",
    ]);
  });

  it("rejects a name that is not a timestamp", () => {
    expect(() => timestampFromPath("not-a-time.json")).toThrow(RangeError);
  });
});

describe("recordVersionPath", () => {
  it("builds the layout FORMAT.md specifies", () => {
    expect(recordVersionPath("hubspot", "deal", "1844", new Date("2026-12-09T06:00:12Z"), true)).toBe(
      "records/hubspot/deal/1844/2026-12-09T06-00-12Z.json.age",
    );
  });

  it("drops the age suffix when encryption is off", () => {
    expect(recordVersionPath("hubspot", "deal", "1844", new Date("2026-12-09T06:00:12Z"), false)).toBe(
      "records/hubspot/deal/1844/2026-12-09T06-00-12Z.json",
    );
  });
});

describe("blobPath", () => {
  const hash = `sha256:${"ab".repeat(32)}`;

  it("shards by the first two characters", () => {
    expect(blobPath(hash, false)).toBe(`blobs/sha256/ab/${"ab".repeat(32)}`);
  });

  it("accepts a bare hex hash", () => {
    expect(blobPath("ab".repeat(32), false)).toBe(blobPath(hash, false));
  });

  it("rejects anything that is not a sha256 hash", () => {
    expect(() => blobPath("sha256:nope", false)).toThrow(RangeError);
    expect(() => blobPath(`md5:${"a".repeat(32)}`, false)).toThrow(RangeError);
  });
});

describe("configPath", () => {
  const at = new Date("2026-08-03T02:00:00.000Z");

  it("groups a run's snapshots under the time they were fetched", () => {
    expect(configPath("jira", at, "fields", false)).toBe(
      "config/jira/2026-08-03T02-00-00Z/fields.json",
    );
  });

  it("keeps a name that carries a path of its own", () => {
    // HubSpot names one per object type, such as "properties/deals".
    expect(configPath("hubspot", at, "properties/deals", false)).toBe(
      "config/hubspot/2026-08-03T02-00-00Z/properties/deals.json",
    );
  });

  it("encodes a name that would otherwise escape the directory", () => {
    expect(configPath("hubspot", at, "../../etc/passwd", false)).toBe(
      "config/hubspot/2026-08-03T02-00-00Z/%2E%2E/%2E%2E/etc/passwd.json",
    );
  });

  it("marks an encrypted snapshot", () => {
    expect(configPath("jira", at, "fields", true)).toMatch(/\.json\.age$/);
  });
});
