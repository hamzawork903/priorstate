import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalBackend } from "../src/store/local.js";
import { openLocalBackend } from "../src/store/local.js";
import { NotFoundError } from "../src/store/backend.js";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

describe("LocalBackend", () => {
  let root: string;
  let backend: LocalBackend;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "saas-backup-test-"));
    backend = await openLocalBackend(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("writes and reads an object", async () => {
    await backend.put("records/hubspot/deal/1/v1.json", bytes('{"a":1}'));
    expect(text(await backend.get("records/hubspot/deal/1/v1.json"))).toBe('{"a":1}');
  });

  it("creates the directories a path needs", async () => {
    await backend.put("a/b/c/d.json", bytes("x"));
    expect(await backend.has("a/b/c/d.json")).toBe(true);
  });

  it("reports a missing object as NotFoundError", async () => {
    await expect(backend.get("nothing/here.json")).rejects.toThrow(NotFoundError);
  });

  it("says whether an object exists", async () => {
    expect(await backend.has("x.json")).toBe(false);
    await backend.put("x.json", bytes("x"));
    expect(await backend.has("x.json")).toBe(true);
  });

  it("leaves no temporary files behind", async () => {
    await backend.put("a/b.json", bytes("x"));
    const paths = await collect(backend.list(""));
    expect(paths).toEqual(["a/b.json"]);
  });

  describe("putIfAbsent", () => {
    it("writes when nothing is there", async () => {
      expect(await backend.putIfAbsent("lock.json", bytes("mine"))).toBe(true);
      expect(text(await backend.get("lock.json"))).toBe("mine");
    });

    it("refuses and keeps the first value when something is there", async () => {
      await backend.putIfAbsent("lock.json", bytes("first"));
      expect(await backend.putIfAbsent("lock.json", bytes("second"))).toBe(false);
      expect(text(await backend.get("lock.json"))).toBe("first");
    });

    it("lets exactly one of many concurrent writers win", async () => {
      const attempts = await Promise.all(
        Array.from({ length: 20 }, (_, index) => backend.putIfAbsent("lock.json", bytes(`run-${index}`))),
      );
      expect(attempts.filter(Boolean)).toHaveLength(1);
    });
  });

  describe("list", () => {
    it("returns nothing for a prefix that does not exist", async () => {
      expect(await collect(backend.list("records"))).toEqual([]);
    });

    it("walks nested directories", async () => {
      await backend.put("records/hubspot/deal/1/a.json", bytes("1"));
      await backend.put("records/hubspot/deal/2/b.json", bytes("2"));
      expect(await collect(backend.list("records"))).toEqual([
        "records/hubspot/deal/1/a.json",
        "records/hubspot/deal/2/b.json",
      ]);
    });

    it("returns version files in time order, because their names sort that way", async () => {
      const dir = "records/hubspot/deal/1";
      for (const name of ["2026-12-10T06-00-00Z.json", "2026-01-09T06-00-00Z.json", "2026-12-09T23-59-59Z.json"]) {
        await backend.put(`${dir}/${name}`, bytes("x"));
      }
      expect(await collect(backend.list(dir))).toEqual([
        `${dir}/2026-01-09T06-00-00Z.json`,
        `${dir}/2026-12-09T23-59-59Z.json`,
        `${dir}/2026-12-10T06-00-00Z.json`,
      ]);
    });

    it("lists immediate children only", async () => {
      await backend.put("records/hubspot/deal/1/a.json", bytes("1"));
      await backend.put("records/hubspot/contact/2/b.json", bytes("2"));
      expect(await collect(backend.listChildren("records/hubspot"))).toEqual(["contact", "deal"]);
    });
  });

  describe("delete", () => {
    it("removes an object", async () => {
      await backend.put("x.json", bytes("x"));
      await backend.delete("x.json");
      expect(await backend.has("x.json")).toBe(false);
    });

    it("accepts deleting something that is not there", async () => {
      await expect(backend.delete("never-existed.json")).resolves.toBeUndefined();
    });
  });

  describe("path safety", () => {
    it("refuses a path that climbs out of the store", async () => {
      await expect(backend.get("../outside.json")).rejects.toThrow(RangeError);
      await expect(backend.put("a/../../outside.json", bytes("x"))).rejects.toThrow(RangeError);
    });

    it("does not write outside the store root", async () => {
      const outside = join(root, "..", "escaped.json");
      await writeFile(outside, "original");
      await expect(backend.put("../escaped.json", bytes("overwritten"))).rejects.toThrow(RangeError);
      expect(await readFile(outside, "utf8")).toBe("original");
      await rm(outside, { force: true });
    });

    it("refuses a backslash, so Windows and S3 cannot disagree about a path", async () => {
      await expect(backend.put("a\\b.json", bytes("x"))).rejects.toThrow(RangeError);
    });
  });
});

async function collect(source: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const item of source) out.push(item);
  return out;
}
