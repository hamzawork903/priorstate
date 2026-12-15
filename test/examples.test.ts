/**
 * The reader script in `examples/`, tested against real stores.
 *
 * FORMAT.md tells a reader that a backup can be recovered without this tool,
 * and points at this script as the worked example. That promise is only worth
 * something if the script is run against a store this project actually wrote,
 * so these tests build stores with the real store layer and then drive the
 * script as a separate process, exactly as a stranger would.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentHash } from "../src/core/hash.js";
import { AgeCipher, PlaintextCipher, generateKeyPair } from "../src/store/cipher.js";
import { openLocalBackend } from "../src/store/local.js";
import { Store } from "../src/store/store.js";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../examples/read-store.mjs", import.meta.url));

/** Drive the script the way a person would: a separate process, no imports. */
async function read(
  args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [SCRIPT, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

const at = (seconds: number): Date =>
  new Date(Date.parse("2026-08-03T02:00:00.000Z") + seconds * 1000);

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "priorstate-examples-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the reader script, on a plain store", () => {
  let store: Store;

  async function put(
    id: string,
    data: unknown,
    seconds: number,
    deleted = false,
  ): Promise<void> {
    await store.putVersion({
      connector: "hubspot",
      type: "deals",
      id,
      fetchedAt: at(seconds),
      modifiedAt: at(seconds),
      contentHash: contentHash(data),
      data,
      ...(deleted ? { deleted: true, deletedKind: "confirmed" as const } : {}),
    });
  }

  beforeEach(async () => {
    store = await Store.create(await openLocalBackend(root), new PlaintextCipher(), {
      createdBy: "priorstate test",
      now: at(0),
    });

    await put("101", { dealname: "First", amount: "10" }, 10);
    await put("101", { dealname: "First", amount: "250" }, 20);
    // An id the vendor is entitled to use and a filesystem is not: it exercises
    // the percent-encoding the script has to re-implement from FORMAT.md.
    await put("odd id/with slash", { dealname: "Awkward" }, 10);
    await put("202", { dealname: "Gone" }, 10);
    await put("202", null, 30, true);
  });

  it("summarises what the store holds", async () => {
    const { code, stdout } = await read([root, "types"]);

    expect(code).toBe(0);
    expect(stdout).toContain("hubspot\tdeals\t3");
    expect(stdout).toContain("Not encrypted.");
  });

  it("lists record ids as the vendor spells them, not as path segments", async () => {
    const { code, stdout } = await read([root, "ids", "hubspot", "deals"]);

    expect(code).toBe(0);
    expect(stdout.trim().split("\n").sort()).toEqual(["101", "202", "odd id/with slash"]);
  });

  it("lists every version of a record, oldest first", async () => {
    const { code, stdout } = await read([root, "versions", "hubspot", "deals", "101"]);

    expect(code).toBe(0);
    const times = stdout.trim().split("\n").map((line) => line.split("\t")[0]);
    expect(times).toEqual([at(10).toISOString(), at(20).toISOString()]);
  });

  it("returns the newest version by default", async () => {
    const { code, stdout } = await read([root, "get", "hubspot", "deals", "101"]);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ dealname: "First", amount: "250" });
  });

  it("returns the version in force at a moment, which is the whole point", async () => {
    const { code, stdout } = await read([
      root, "get", "hubspot", "deals", "101", "--at", at(15).toISOString(),
    ]);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ dealname: "First", amount: "10" });
  });

  it("finds a record whose id does not fit in a path", async () => {
    const { code, stdout } = await read([root, "get", "hubspot", "deals", "odd id/with slash"]);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ dealname: "Awkward" });
  });

  it("says a record was deleted rather than printing nothing", async () => {
    const { code, stderr } = await read([root, "get", "hubspot", "deals", "202"]);

    expect(code).toBe(1);
    expect(stderr).toContain("was deleted");
  });

  it("reads a deleted record as it stood before the deletion", async () => {
    const { code, stdout } = await read([
      root, "get", "hubspot", "deals", "202", "--at", at(20).toISOString(),
    ]);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ dealname: "Gone" });
  });

  it("refuses a time before the record existed instead of guessing", async () => {
    const { code, stderr } = await read([
      root, "get", "hubspot", "deals", "101", "--at", at(5).toISOString(),
    ]);

    expect(code).toBe(1);
    expect(stderr).toContain("no version at or before");
  });

  it("exports one JSON object per line, skipping what was deleted", async () => {
    const { code, stdout } = await read([root, "export", "hubspot"]);

    expect(code).toBe(0);
    const rows = stdout.trim().split("\n").map((line) => JSON.parse(line) as { id: string });
    expect(rows.map((row) => row.id).sort()).toEqual(["101", "odd id/with slash"]);
  });

  it("includes deleted records as nulls when asked", async () => {
    const { code, stdout } = await read([root, "export", "hubspot", "--include-deleted"]);

    expect(code).toBe(0);
    const rows = stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toContainEqual(expect.objectContaining({ id: "202", deleted: true, data: null }));
  });

  it("refuses a time it cannot parse rather than reading the wrong moment", async () => {
    const { code, stderr } = await read([root, "get", "hubspot", "deals", "101", "--at", "last tuesday"]);

    expect(code).toBe(1);
    expect(stderr).toContain("ISO 8601");
  });
});

describe("the reader script, on stores it should not read", () => {
  it("refuses a directory that is not a store", async () => {
    const { code, stderr } = await read([root, "types"]);

    expect(code).toBe(1);
    expect(stderr).toContain("no store.json");
  });

  it("refuses a format version it does not know, rather than guessing", async () => {
    await writeFile(join(root, "store.json"), JSON.stringify({ format: 2, storeId: "x" }));

    const { code, stderr } = await read([root, "types"]);

    expect(code).toBe(1);
    expect(stderr).toContain("only reads format 1");
  });

  it("tells you the age command instead of pretending it can decrypt", async () => {
    const keys = await generateKeyPair();
    const store = await Store.create(
      await openLocalBackend(root),
      new AgeCipher({ recipients: [keys.recipient] }),
      { recipients: [keys.recipient], createdBy: "priorstate test", now: at(0) },
    );
    await store.putVersion({
      connector: "hubspot",
      type: "deals",
      id: "101",
      fetchedAt: at(10),
      modifiedAt: at(10),
      contentHash: contentHash({ a: 1 }),
      data: { a: 1 },
    });

    const { code, stderr } = await read([root, "get", "hubspot", "deals", "101"]);

    expect(code).toBe(1);
    expect(stderr).toContain("age -d -i");
    expect(stderr).toContain(keys.recipient);
  });

  it("still lists an encrypted store's records, because the paths are not secret", async () => {
    const keys = await generateKeyPair();
    const store = await Store.create(
      await openLocalBackend(root),
      new AgeCipher({ recipients: [keys.recipient] }),
      { recipients: [keys.recipient], createdBy: "priorstate test", now: at(0) },
    );
    await store.putVersion({
      connector: "hubspot",
      type: "deals",
      id: "101",
      fetchedAt: at(10),
      modifiedAt: at(10),
      contentHash: contentHash({ a: 1 }),
      data: { a: 1 },
    });

    const { code, stdout } = await read([root, "ids", "hubspot", "deals"]);

    expect(code).toBe(0);
    expect(stdout.trim()).toBe("101");
  });
});

describe("a store carries its own spec and reader", () => {
  it("writes FORMAT.md and read-store.mjs in when the store is created", async () => {
    await Store.create(await openLocalBackend(root), new PlaintextCipher(), {
      createdBy: "priorstate test",
      now: at(0),
    });

    const spec = await readFile(join(root, "FORMAT.md"), "utf8");
    expect(spec).toContain("Storage format, version 1");
    await expect(readFile(join(root, "read-store.mjs"), "utf8")).resolves.toContain(
      "Read a priorstate store without priorstate",
    );
  });

  it("reads the store with the copy of the reader found inside it", async () => {
    // The promise is not that *our* script works; it is that someone holding
    // nothing but the store can read it. So this runs the store's own copy.
    const store = await Store.create(await openLocalBackend(root), new PlaintextCipher(), {
      createdBy: "priorstate test",
      now: at(0),
    });
    await store.putVersion({
      connector: "hubspot",
      type: "deals",
      id: "101",
      fetchedAt: at(10),
      modifiedAt: at(10),
      contentHash: contentHash({ dealname: "Only" }),
      data: { dealname: "Only" },
    });

    const { stdout } = await run(process.execPath, [
      join(root, "read-store.mjs"),
      root,
      "get",
      "hubspot",
      "deals",
      "101",
    ]);

    expect(JSON.parse(stdout)).toEqual({ dealname: "Only" });
  });
});
