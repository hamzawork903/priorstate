/**
 * End to end against the fake Jira site: a run stores issues and their
 * attachments, a second run stores nothing when nothing changed, and a mass
 * deletion is noticed even though Jira can never confirm one.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeJira } from "./fakes/jira.js";
import { ISSUE_TYPE, JiraConnector } from "../src/connectors/jira.js";
import { detect, type Finding } from "../src/core/detect.js";
import { runBackup, toRunSummary, type RunResult } from "../src/core/run.js";
import { openLocalBackend } from "../src/store/local.js";
import { PlaintextCipher } from "../src/store/cipher.js";
import { Store } from "../src/store/store.js";

const SLOW = 30_000;

let root: string;
let store: Store;
let fake: FakeJira;
let t = Date.parse("2026-08-03T02:00:00.000Z");

const now = (): Date => new Date(t);
const tick = (ms: number): void => {
  t += ms;
};

beforeEach(async () => {
  t = Date.parse("2026-08-03T02:00:00.000Z");
  root = await mkdtemp(join(tmpdir(), "saas-backup-jira-"));
  store = await Store.create(await openLocalBackend(root), new PlaintextCipher(), {
    createdBy: "test",
    now: now(),
  });

  fake = new FakeJira();
  fake.now = () => t;
  await fake.start();
});

afterEach(async () => {
  await fake.stop();
  await rm(root, { recursive: true, force: true });
});

function connector(): JiraConnector {
  return new JiraConnector({
    site: "https://example.atlassian.net",
    email: "backup@example.invalid",
    token: "fake-api-token",
    baseUrl: fake.url,
    searchLagMs: 0,
    clock: {
      now: () => t,
      sleep: async (ms) => {
        tick(ms);
        await Promise.resolve();
      },
    },
  });
}

async function backup(): Promise<RunResult> {
  return await runBackup({ store, connector: connector(), now });
}

function findings(result: RunResult): Finding[] {
  return detect({ run: toRunSummary(result), now: now() });
}

function issues(result: RunResult): { created: number; updated: number; unchanged: number; missing: number } {
  const type = result.types.find((r) => r.type === ISSUE_TYPE);
  if (type === undefined) throw new Error("no issues in the run result");
  return { created: type.created, updated: type.updated, unchanged: type.unchanged, missing: type.missing };
}

describe("a Jira backup", () => {
  it("stores every issue on the first run and nothing on the second", async () => {
    fake.seedMany("ENG", 12, (i) => ({ summary: `Issue ${String(i)}`, status: "To Do" }));

    const first = await backup();
    expect(first.status).toBe("complete");
    expect(issues(first).created).toBe(12);

    tick(60_000);
    const second = await backup();

    // The boundary issue is re-read because JQL's `>=` includes it, but it has
    // not changed, so nothing new is written.
    expect(issues(second).created).toBe(0);
    expect(issues(second).updated).toBe(0);
  }, SLOW);

  it("keeps the version before an overwrite", async () => {
    const issue = fake.seed("ENG", { summary: "Original wording", status: "To Do" });
    await backup();

    tick(60_000);
    fake.update(issue.id, { summary: "Replaced by a bulk edit" }, { at: t });
    const second = await backup();

    expect(issues(second).updated).toBe(1);

    const names = await store.listVersionFiles("jira", ISSUE_TYPE, issue.id);
    expect(names).toHaveLength(2);

    const before = await store.readVersion("jira", ISSUE_TYPE, issue.id, names[0]!);
    const fields = (before.data as { fields: { summary: string } }).fields;
    expect(fields.summary).toBe("Original wording");
  }, SLOW);

  it("stores attachments once, by content, and does not fetch them again", async () => {
    const bytes = new TextEncoder().encode("synthetic spec document");
    const a = fake.seed("ENG", { summary: "Has a spec" });
    const b = fake.seed("ENG", { summary: "Has the same spec" });
    fake.addAttachment(a.id, "spec.txt", bytes, { mimeType: "text/plain" });
    fake.addAttachment(b.id, "spec.txt", bytes, { mimeType: "text/plain" });

    const first = await backup();
    const blobs = first.manifest.files.filter((f) => f.path.startsWith("blobs/"));

    // The same bytes attached to two issues cost one copy.
    expect(blobs).toHaveLength(1);

    const version = await store.currentVersion("jira", ISSUE_TYPE, a.id);
    const attachment = version?.attachments?.[0];
    expect(attachment).toMatchObject({ name: "spec.txt", size: bytes.length, contentType: "text/plain" });
    expect(new Uint8Array(await store.getBlob(attachment?.sha256 ?? ""))).toEqual(bytes);

    // Change something unrelated. The attachment is already stored under the
    // same vendor id, so it must not be downloaded again.
    tick(60_000);
    fake.update(a.id, { summary: "Renamed" }, { at: t });
    const downloadsBefore = fake.requests.filter((r) => r.path.includes("/attachment/content/")).length;
    await backup();
    const downloadsAfter = fake.requests.filter((r) => r.path.includes("/attachment/content/")).length;

    expect(downloadsAfter).toBe(downloadsBefore);
  }, SLOW);

  it("stores a record whose attachment the site will not serve, and says so", async () => {
    const issue = fake.seed("ENG", { summary: "Dead link" });
    const attachment = fake.addAttachment(issue.id, "gone.bin", new Uint8Array([1, 2, 3]));
    // The issue still lists it; media storage no longer has it.
    fake.unservableAttachments.add(attachment.id);

    const result = await backup();

    expect(issues(result).created).toBe(1);
    expect(result.notes.join(" ")).toContain("could not be read");
  }, SLOW);

  it("records a deletion as missing, never as confirmed", async () => {
    const issues_ = fake.seedMany("ENG", 10, (i) => ({ summary: `Issue ${String(i)}` }));
    await backup();

    tick(60_000);
    for (const issue of issues_.slice(0, 6)) fake.delete(issue.id);
    const second = await backup();
    const type = toRunSummary(second).types.find((r) => r.type === ISSUE_TYPE);

    // Jira cannot confirm a deletion, so the only honest word is "missing".
    expect(type?.deleted).toBe(0);
    expect(type?.missing).toBe(6);

    const alerts = findings(second);
    const massDeletion = alerts.find((f) => f.detector === "mass-deletion");
    expect(massDeletion).toBeDefined();
    expect(massDeletion?.summary).toContain("no longer listed");
  }, SLOW);

  it("raises nothing on the very first run", async () => {
    fake.seedMany("ENG", 300, (i) => ({ summary: `Issue ${String(i)}` }));

    // Everything is "created" on day one. A tool that alerts the moment it is
    // installed is a tool nobody leaves running.
    expect(findings(await backup())).toEqual([]);
  }, SLOW);

  it("snapshots the configuration a restore would need", async () => {
    fake.seed("ENG", { summary: "Anything" });
    fake.config = { field: [{ id: "customfield_10042", name: "Tier" }] };

    const result = await backup();

    expect(result.manifest.files.some((f) => f.path.startsWith("config/jira/"))).toBe(true);
  }, SLOW);

  it("does not write the same configuration again every run", async () => {
    fake.seed("ENG", { summary: "Anything" });
    fake.config = { field: [{ id: "customfield_10042", name: "Tier" }] };

    const first = await backup();
    expect(configFiles(first)).toHaveLength(2); // fields and projects

    tick(60_000);
    const second = await backup();
    // Backed up every fifteen minutes, an unchanged list would otherwise cost
    // 96 identical copies a day.
    expect(configFiles(second)).toHaveLength(0);

    tick(60_000);
    fake.config = { field: [{ id: "customfield_10042", name: "Renamed tier" }] };
    const third = await backup();

    expect(configFiles(third)).toHaveLength(1);
  }, SLOW);
});

function configFiles(result: RunResult): { path: string }[] {
  return result.manifest.files.filter((f) => f.path.startsWith("config/"));
}
