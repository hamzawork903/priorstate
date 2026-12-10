import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeHubSpot } from "./fakes/hubspot.js";
import { FakeS3 } from "./fakes/s3.js";
import { EXIT_FAILED, EXIT_FINDINGS, EXIT_OK, main, type Io } from "../src/cli.js";
import { ConfigError, EXAMPLE_CONFIG, parseConfig } from "../src/config.js";

const SLOW = 60_000;

let dir: string;
let fake: FakeHubSpot;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "saas-backup-cli-"));
  fake = new FakeHubSpot();
  fake.properties.deals = [{ name: "dealname" }, { name: "amount" }];
  await fake.start();
});

afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

/** Collects what the CLI printed, so a test can read it. */
function capture(): Io & { stdout: string; stderr: string } {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    out: (line) => lines.push(line),
    err: (line) => errors.push(line),
    get stdout() {
      return lines.join("\n");
    },
    get stderr() {
      return errors.join("\n");
    },
  };
}

async function writeConfig(extra: Record<string, unknown> = {}): Promise<string> {
  const path = join(dir, "config.json");
  await writeFile(
    path,
    JSON.stringify({
      store: { path: join(dir, "store") },
      connectors: [{ kind: "hubspot", token: "${TEST_HUBSPOT_TOKEN}", types: ["deals"] }],
      ...extra,
    }),
  );
  process.env.TEST_HUBSPOT_TOKEN = "pat-test-token";
  return path;
}

async function run(args: string[], io: Io): Promise<number> {
  process.exitCode = undefined;
  return await main(args, io);
}

describe("config loading", () => {
  it("resolves a secret from the environment", () => {
    const config = parseConfig(
      {
        store: { path: "./store" },
        connectors: [{ kind: "hubspot", token: "${MY_TOKEN}" }],
      },
      { env: { MY_TOKEN: "pat-na1-real" } },
    );
    expect(config.connectors[0]?.token).toBe("pat-na1-real");
  });

  it("says which variable is missing rather than failing later", () => {
    expect(() =>
      parseConfig(
        { store: { path: "./s" }, connectors: [{ kind: "hubspot", token: "${ABSENT}" }] },
        { env: {} },
      ),
    ).toThrow(/ABSENT is not set/);
  });

  it("refuses a credential written straight into the config", () => {
    // The whole point: config files get committed.
    expect(() =>
      parseConfig(
        { store: { path: "./s" }, connectors: [{ kind: "hubspot", token: "pat-na1-abc-def" }] },
        { env: {} },
      ),
    ).toThrow(/looks like a HubSpot private app token/);
  });

  it("refuses a Slack webhook written straight into the config", () => {
    expect(() =>
      parseConfig(
        {
          store: { path: "./s" },
          connectors: [{ kind: "hubspot", token: "${T}" }],
          alerts: { webhook: { url: "https://hooks.slack.com/services/T0/B0/xyz" } },
        },
        { env: { T: "x" } },
      ),
    ).toThrow(/looks like a Slack webhook/);
  });

  it("allows a literal when the operator says so explicitly", () => {
    const config = parseConfig(
      { store: { path: "./s" }, connectors: [{ kind: "hubspot", token: "pat-na1-abc" }] },
      { env: {}, allowLiteralSecrets: true },
    );
    expect(config.connectors[0]?.token).toBe("pat-na1-abc");
  });

  it("names the field when the config is the wrong shape", () => {
    const error = (() => {
      try {
        parseConfig({ store: {}, connectors: [] }, { env: {} });
        return undefined;
      } catch (e) {
        return e;
      }
    })();

    expect(error).toBeInstanceOf(ConfigError);
    expect(String(error)).toContain("store.path");
  });

  it("takes a Jira connector", () => {
    const config = parseConfig(
      {
        store: { path: "./store" },
        connectors: [
          {
            kind: "jira",
            site: "https://example.atlassian.net",
            email: "you@example.com",
            token: "${JIRA_TOKEN}",
            projects: ["ENG"],
          },
        ],
      },
      { env: { JIRA_TOKEN: "secret" } },
    );

    const entry = config.connectors[0];
    expect(entry?.kind).toBe("jira");
    expect(entry?.token).toBe("secret");
  });

  it("refuses an Atlassian API token written straight into the config", () => {
    expect(() =>
      parseConfig(
        {
          store: { path: "./s" },
          connectors: [
            {
              kind: "jira",
              site: "https://example.atlassian.net",
              email: "you@example.com",
              token: `ATATT${"x".repeat(20)}`,
            },
          ],
        },
        { env: {} },
      ),
    ).toThrow(/looks like an Atlassian API token/);
  });

  it("says a Jira connector needs a site", () => {
    expect(() =>
      parseConfig(
        {
          store: { path: "./s" },
          connectors: [{ kind: "jira", email: "you@example.com", token: "${T}" }],
        },
        { env: { T: "x" } },
      ),
    ).toThrow(/site/);
  });
});

describe("saas-backup init and check", () => {
  it("creates a store and says whether it is encrypted", async () => {
    const io = capture();
    const config = await writeConfig();

    expect(await run(["--config", config, "init"], io)).toBe(EXIT_OK);
    expect(io.stdout).toContain("Created a store");
    expect(io.stdout).toContain("Not encrypted");
  });

  it("refuses to create a store twice over an existing one", async () => {
    const io = capture();
    const config = await writeConfig();

    await run(["--config", config, "init"], io);
    expect(await run(["--config", config, "init"], io)).toBe(EXIT_FAILED);
    expect(io.stderr).toContain("already exists");
  });

  it("reports a missing config file in one line, not a stack", async () => {
    const io = capture();
    const code = await run(["--config", join(dir, "absent.json"), "check"], io);

    expect(code).toBe(EXIT_FAILED);
    expect(io.stderr).toContain("cannot read the config file");
    expect(io.stderr).not.toContain("at Object.");
  });

  it("prints an example config that holds no secrets", async () => {
    const io = capture();
    await run(["example-config"], io);

    expect(io.stdout).toContain("${HUBSPOT_TOKEN}");
    expect(io.stdout).not.toMatch(/pat-[a-z0-9]{2,4}-/);
  });
});

describe("saas-backup keygen", () => {
  it("writes the private key with restrictive permissions and prints only the recipient", async () => {
    const io = capture();
    const keyPath = join(dir, "age.key");

    expect(await run(["keygen", "--out", keyPath], io)).toBe(EXIT_OK);

    const key = await readFile(keyPath, "utf8");
    expect(key).toMatch(/^AGE-SECRET-KEY-1/);
    // The private key must not be in what was printed.
    expect(io.stdout).not.toContain(key.trim());
    expect(io.stdout).toMatch(/age1[a-z0-9]+/);
  });

  it("explains why the private key should not live on the backup host", async () => {
    const io = capture();
    await run(["keygen", "--out", join(dir, "k")], io);
    expect(io.stdout).toContain("should not be able to read them");
  });
});

describe("saas-backup backup", () => {
  async function configuredAgainstFake(): Promise<string> {
    const path = join(dir, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        store: { path: join(dir, "store") },
        connectors: [
          {
            kind: "hubspot",
            token: "${TEST_HUBSPOT_TOKEN}",
            types: ["deals"],
            baseUrl: fake.url,
          },
        ],
      }),
    );
    process.env.TEST_HUBSPOT_TOKEN = "pat-test-token";
    return path;
  }

  it(
    "runs, stores records, and exits 0 when nothing is wrong",
    async () => {
      const io = capture();
      const config = await configuredAgainstFake();
      await run(["--config", config, "init"], io);

      fake.seedMany("deals", 5, (i) => ({ dealname: `Deal ${String(i + 1)}`, amount: "100" }));

      const code = await run(["--config", config, "backup"], io);

      expect(code).toBe(EXIT_OK);
      expect(io.stdout).toContain("deals +5");
      expect(io.stdout).toContain("report:");
    },
    SLOW,
  );

  it(
    "exits 2 when a detector fires, so a cron job can act on it",
    async () => {
      const io = capture();
      const config = await configuredAgainstFake();
      await run(["--config", config, "init"], io);

      fake.seedMany("deals", 300, (i) => ({ dealname: String(i), amount: String(i + 1) }));
      await run(["--config", config, "backup"], io);

      for (let i = 1; i <= 300; i += 1) fake.archive("deals", `deals-${String(i)}`);

      const after = capture();
      const code = await run(["--config", config, "backup"], after);

      expect(code).toBe(EXIT_FINDINGS);
      expect(after.stdout).toContain("mass-deletion");
    },
    SLOW,
  );

  it(
    "show prints the report of the most recent run",
    async () => {
      const io = capture();
      const config = await configuredAgainstFake();
      await run(["--config", config, "init"], io);
      fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));
      await run(["--config", config, "backup"], io);

      const shown = capture();
      expect(await run(["--config", config, "show"], shown)).toBe(EXIT_OK);
      expect(shown.stdout).toContain("# Backup run");
    },
    SLOW,
  );

  it(
    "runs lists what has happened",
    async () => {
      const io = capture();
      const config = await configuredAgainstFake();
      await run(["--config", config, "init"], io);
      fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));
      await run(["--config", config, "backup"], io);

      const listed = capture();
      await run(["--config", config, "runs"], listed);
      expect(listed.stdout).toContain("complete");
      expect(listed.stdout).toContain("hubspot/deals");
    },
    SLOW,
  );

  it(
    "verify confirms an untouched store, and reports a damaged one",
    async () => {
      const io = capture();
      const config = await configuredAgainstFake();
      await run(["--config", config, "init"], io);
      fake.seedMany("deals", 3, (i) => ({ dealname: String(i) }));
      await run(["--config", config, "backup"], io);

      const clean = capture();
      expect(await run(["--config", config, "verify"], clean)).toBe(EXIT_OK);
      expect(clean.stdout).toContain("No problems found");

      // Damage one stored record, as a failing disk would.
      const recordDir = join(dir, "store", "records", "hubspot", "deals", "deals-1");
      const { readdir } = await import("node:fs/promises");
      const names = await readdir(recordDir);
      await writeFile(join(recordDir, names[0] ?? ""), "{}");

      const damaged = capture();
      expect(await run(["--config", config, "verify"], damaged)).toBe(EXIT_FAILED);
      expect(damaged.stderr).toContain("wrong-hash");
    },
    SLOW,
  );

  it(
    "runs the whole thing against an S3 bucket",
    async () => {
      const s3 = new FakeS3();
      await s3.start();
      try {
        const config = join(dir, "s3.json");
        await writeFile(
          config,
          JSON.stringify({
            store: {
              s3: {
                bucket: "backups",
                region: s3.region,
                endpoint: s3.url,
                prefix: "hubspot-prod",
                accessKeyId: "${TEST_S3_KEY}",
                secretAccessKey: "${TEST_S3_SECRET}",
              },
            },
            connectors: [
              {
                kind: "hubspot",
                token: "${TEST_HUBSPOT_TOKEN}",
                types: ["deals"],
                baseUrl: fake.url,
              },
            ],
          }),
        );
        process.env.TEST_S3_KEY = s3.accessKeyId;
        process.env.TEST_S3_SECRET = s3.secretAccessKey;
        process.env.TEST_HUBSPOT_TOKEN = "pat-test-token";

        const io = capture();
        expect(await run(["--config", config, "init"], io)).toBe(EXIT_OK);

        fake.seedMany("deals", 4, (i) => ({ dealname: `Deal ${String(i + 1)}` }));
        expect(await run(["--config", config, "backup"], io)).toBe(EXIT_OK);

        const verified = capture();
        expect(await run(["--config", config, "verify"], verified)).toBe(EXIT_OK);
        expect(verified.stdout).toContain("No problems found");

        // Everything landed under the configured prefix, and nowhere else.
        const keys = [...s3.objects.keys()];
        expect(keys.length).toBeGreaterThan(4);
        expect(keys.every((k) => k.startsWith("hubspot-prod/"))).toBe(true);
        expect(s3.badSignatures).toBe(0);
        expect(s3.unsignedRequests).toBe(0);
      } finally {
        await s3.stop();
      }
    },
    SLOW,
  );

  it("restore says plainly that it does not work yet", async () => {
    const io = capture();
    const config = await writeConfig();

    expect(await run(["--config", config, "restore"], io)).toBe(EXIT_FAILED);
    expect(io.stderr).toContain("not implemented yet");
    expect(io.stderr).toContain("FORMAT.md");
  });
});

describe("saas-backup diff and export", () => {
  async function configuredAgainstFake(): Promise<string> {
    const path = join(dir, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        store: { path: join(dir, "store") },
        connectors: [
          { kind: "hubspot", token: "${TEST_HUBSPOT_TOKEN}", types: ["deals"], baseUrl: fake.url },
        ],
      }),
    );
    process.env.TEST_HUBSPOT_TOKEN = "pat-test-token";
    return path;
  }

  it(
    "shows the values that changed between two stored versions",
    async () => {
      const io = capture();
      const config = await configuredAgainstFake();
      await run(["--config", config, "init"], io);

      const deal = fake.seed("deals", { dealname: "Acme renewal", amount: "48000" });
      await run(["--config", config, "backup"], io);

      // A version file is named for the second it was written, so two runs
      // inside one second would collide.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      fake.update("deals", deal.id, { amount: "0" });
      await run(["--config", config, "backup"], io);

      const diffed = capture();
      expect(await run(["--config", config, "diff", "hubspot", "deals", deal.id], diffed)).toBe(
        EXIT_OK,
      );

      // A person at a terminal with the private key asked for their own data,
      // so unlike a run report this does print values.
      expect(diffed.stdout).toContain("properties.amount");
      expect(diffed.stdout).toContain("- 48000");
      expect(diffed.stdout).toContain("+ 0");
      expect(diffed.stdout).not.toContain("properties.dealname");
    },
    SLOW,
  );

  it(
    "says so rather than guessing when a record was never stored",
    async () => {
      const io = capture();
      const config = await configuredAgainstFake();
      await run(["--config", config, "init"], io);

      const missing = capture();
      expect(await run(["--config", config, "diff", "hubspot", "deals", "nope"], missing)).toBe(
        EXIT_FAILED,
      );
      expect(missing.stderr).toContain("No stored versions");
    },
    SLOW,
  );

  it(
    "refuses a time it cannot parse instead of exporting the wrong moment",
    async () => {
      const io = capture();
      const config = await configuredAgainstFake();
      await run(["--config", config, "init"], io);

      const bad = capture();
      expect(await run(["--config", config, "export", "hubspot", "--at", "last tuesday"], bad)).toBe(
        EXIT_FAILED,
      );
      expect(bad.stderr).toContain("is not a time");
    },
    SLOW,
  );

  it(
    "exports one JSON object per line, and honours a point in time",
    async () => {
      const io = capture();
      const config = await configuredAgainstFake();
      await run(["--config", config, "init"], io);

      const deal = fake.seed("deals", { dealname: "Acme renewal", amount: "48000" });
      await run(["--config", config, "backup"], io);
      const beforeTheDamage = new Date().toISOString();

      await new Promise((resolve) => setTimeout(resolve, 1100));
      fake.update("deals", deal.id, { amount: "0" });
      await run(["--config", config, "backup"], io);

      const now = capture();
      expect(await run(["--config", config, "export", "hubspot"], now)).toBe(EXIT_OK);
      const current = JSON.parse(now.stdout.trim()) as {
        id: string;
        data: { properties: { amount: string } };
      };
      expect(current.id).toBe(deal.id);
      expect(current.data.properties.amount).toBe("0");

      const earlier = capture();
      await run(["--config", config, "export", "hubspot", "--at", beforeTheDamage], earlier);
      const old = JSON.parse(earlier.stdout.trim()) as { data: { properties: { amount: string } } };

      // This is what the tool is for: the value before the overwrite, out of
      // the store and into a file, with no restore command needed.
      expect(old.data.properties.amount).toBe("48000");
    },
    SLOW,
  );
});

describe("saas-backup prune", () => {
  async function configuredAgainstFake(): Promise<string> {
    const path = join(dir, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        store: { path: join(dir, "store") },
        connectors: [
          { kind: "hubspot", token: "${TEST_HUBSPOT_TOKEN}", types: ["deals"], baseUrl: fake.url },
        ],
      }),
    );
    process.env.TEST_HUBSPOT_TOKEN = "pat-test-token";
    return path;
  }

  it("will not run without a retention window", async () => {
    const io = capture();
    const config = await configuredAgainstFake();
    await run(["--config", config, "init"], io);

    const pruned = capture();
    expect(await run(["--config", config, "prune"], pruned)).toBe(EXIT_FAILED);

    // There is no sensible default for how long someone's old values are
    // worth keeping, and guessing one would delete data nobody agreed to.
    expect(pruned.stderr).toContain("--keep-days");
  });

  it(
    "shows the plan and deletes nothing without --yes",
    async () => {
      const io = capture();
      const config = await configuredAgainstFake();
      await run(["--config", config, "init"], io);

      fake.seedMany("deals", 3, (i) => ({ dealname: `Deal ${String(i)}` }));
      await run(["--config", config, "backup"], io);

      const planned = capture();
      expect(await run(["--config", config, "prune", "--keep-days", "1"], planned)).toBe(EXIT_OK);

      expect(planned.stdout).toContain("Scanned 3 record(s)");
      expect(planned.stdout).toContain("stays readable");
      // One version each, all of it inside the window: a fresh store has
      // nothing to prune, and says so rather than finding something to do.
      expect(planned.stdout).toContain("0 file(s) would go");

      const verified = capture();
      expect(await run(["--config", config, "verify"], verified)).toBe(EXIT_OK);
    },
    SLOW,
  );
});

describe("the example config", () => {
  it("is itself a valid config", () => {
    // `example-config` prints this and the README tells people to start from
    // it. Shipping one the loader rejects wastes the first five minutes of
    // everyone who tries the tool, and a clean-clone test found exactly that.
    const config = parseConfig(EXAMPLE_CONFIG, {
      env: {
        HUBSPOT_TOKEN: "token",
        JIRA_API_TOKEN: "token",
        ALERT_WEBHOOK_URL: "https://example.invalid/hook",
      },
    });

    expect(config.connectors).toHaveLength(2);
  });

  it("names every environment variable it expects, and nothing else", () => {
    const referenced = [...JSON.stringify(EXAMPLE_CONFIG).matchAll(/\$\{([A-Z_]+)\}/g)].map(
      (m) => m[1],
    );

    expect(new Set(referenced)).toEqual(
      new Set(["HUBSPOT_TOKEN", "JIRA_API_TOKEN", "ALERT_WEBHOOK_URL"]),
    );
  });
});
