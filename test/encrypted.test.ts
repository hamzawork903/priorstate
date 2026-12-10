/**
 * The encryption claim, tested end to end.
 *
 * The claim is specific: a backup host holds only a public key, so a stolen
 * host, or a stolen bucket, yields nothing readable. Everything here exists to
 * check that claim rather than to check that age works.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeHubSpot } from "./fakes/hubspot.js";
import { EXIT_OK, main, type Io } from "../src/cli.js";
import { generateKeyPair } from "../src/store/cipher.js";
import { AgeCipher, PlaintextCipher } from "../src/store/cipher.js";
import { openLocalBackend } from "../src/store/local.js";
import { Store } from "../src/store/store.js";

const SLOW = 60_000;

let dir: string;
let fake: FakeHubSpot;
let keys: { identity: string; recipient: string };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "saas-backup-enc-"));
  keys = await generateKeyPair();

  fake = new FakeHubSpot();
  fake.properties.deals = [{ name: "dealname" }, { name: "amount" }];
  await fake.start();

  process.env.TEST_HUBSPOT_TOKEN = "pat-test-token";
});

afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

function capture(): Io & { stdout: string; stderr: string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    get stdout() {
      return out.join("\n");
    },
    get stderr() {
      return err.join("\n");
    },
  };
}

/**
 * A config for the backup host: the recipient only. No identity file, which
 * is the arrangement being tested.
 */
async function writeHostConfig(identityFile?: string): Promise<string> {
  const path = join(dir, identityFile === undefined ? "host.json" : "reader.json");
  await writeFile(
    path,
    JSON.stringify({
      store: { path: join(dir, "store") },
      encryption: {
        recipients: [keys.recipient],
        ...(identityFile === undefined ? {} : { identityFile }),
      },
      connectors: [
        { kind: "hubspot", token: "${TEST_HUBSPOT_TOKEN}", types: ["deals"], baseUrl: fake.url },
      ],
    }),
  );
  return path;
}

async function run(args: string[], io: Io): Promise<number> {
  process.exitCode = undefined;
  return await main(args, io);
}

/** Every file under a directory, recursively. */
async function walk(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) found.push(join(entry.parentPath, entry.name));
  }
  return found;
}

describe("an encrypted store", () => {
  it(
    "holds no readable record data, with only the public key on the host",
    async () => {
      const io = capture();
      const config = await writeHostConfig();

      await run(["--config", config, "init"], io);
      expect(io.stdout).toContain("age recipient");

      fake.seed("deals", { dealname: "Northwind Renewal", amount: "48250" }, { id: "d1" });
      expect(await run(["--config", config, "backup"], io)).toBe(EXIT_OK);

      // The whole store, byte for byte. Nothing in it may contain the data.
      const files = await walk(join(dir, "store"));
      expect(files.length).toBeGreaterThan(0);

      for (const file of files) {
        const bytes = await readFile(file);
        const text = bytes.toString("latin1");
        expect(text).not.toContain("Northwind Renewal");
        expect(text).not.toContain("48250");
      }
    },
    SLOW,
  );

  it(
    "never writes the private key into the store",
    async () => {
      const io = capture();
      const config = await writeHostConfig();
      await run(["--config", config, "init"], io);
      fake.seed("deals", { dealname: "Acme" }, { id: "d1" });
      await run(["--config", config, "backup"], io);

      for (const file of await walk(join(dir, "store"))) {
        const text = await readFile(file, "latin1");
        expect(text).not.toContain(keys.identity);
        expect(text).not.toContain("AGE-SECRET-KEY");
      }
    },
    SLOW,
  );

  it(
    "can be read back by whoever holds the private key",
    async () => {
      const io = capture();
      const hostConfig = await writeHostConfig();
      await run(["--config", hostConfig, "init"], io);

      fake.seed("deals", { dealname: "Northwind Renewal", amount: "48250" }, { id: "d1" });
      await run(["--config", hostConfig, "backup"], io);

      // Elsewhere, someone with the key opens the same store.
      const store = await Store.open(
        await openLocalBackend(join(dir, "store")),
        new AgeCipher({ recipients: [keys.recipient], identities: [keys.identity] }),
      );

      const version = await store.currentVersion("hubspot", "deals", "d1");
      const data = version?.data as { properties: { dealname: string; amount: string } };
      expect(data.properties.dealname).toBe("Northwind Renewal");
      expect(data.properties.amount).toBe("48250");
    },
    SLOW,
  );

  it(
    "verifies without the private key, because the person checking may not hold it",
    async () => {
      const io = capture();
      const config = await writeHostConfig();
      await run(["--config", config, "init"], io);
      fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));
      await run(["--config", config, "backup"], io);

      const verified = capture();
      expect(await run(["--config", config, "verify"], verified)).toBe(EXIT_OK);
      expect(verified.stdout).toContain("No problems found");
    },
    SLOW,
  );

  it(
    "leaves run reports readable, because they hold no record data",
    async () => {
      const io = capture();
      const config = await writeHostConfig();
      await run(["--config", config, "init"], io);
      fake.seed("deals", { dealname: "Northwind Renewal" }, { id: "d1" });
      await run(["--config", config, "backup"], io);

      const shown = capture();
      await run(["--config", config, "show"], shown);

      expect(shown.stdout).toContain("# Backup run");
      // The report describes the run without quoting anything from a record.
      expect(shown.stdout).not.toContain("Northwind Renewal");
    },
    SLOW,
  );

  it("refuses to open an encrypted store with no key configured, rather than failing obscurely", async () => {
    const io = capture();
    const config = await writeHostConfig();
    await run(["--config", config, "init"], io);

    const plain = await Store.open(
      await openLocalBackend(join(dir, "store")),
      new PlaintextCipher(),
    ).catch((e: unknown) => e);

    expect(String(plain)).toContain("encrypted");
  });

  it("refuses to open a plaintext store with a key configured, which would hide a mix-up", async () => {
    const plainDir = join(dir, "plain-store");
    await Store.create(await openLocalBackend(plainDir), new PlaintextCipher(), {
      createdBy: "test",
    });

    const result = await Store.open(
      await openLocalBackend(plainDir),
      new AgeCipher({ recipients: [keys.recipient] }),
    ).catch((e: unknown) => e);

    expect(String(result)).toContain("not encrypted");
  });
});
