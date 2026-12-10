#!/usr/bin/env node
/**
 * The command line.
 *
 * Two things it does deliberately:
 *
 * - **Exit codes mean something.** 0 is a clean run, 1 is a failure, 2 is a
 *   run that finished but found something worth looking at. A cron job can
 *   act on that without parsing output.
 * - **It never prints a credential**, including inside an error. Errors end
 *   up in logs, in tickets, and in screenshots.
 */
import { readFile, writeFile } from "node:fs/promises";
import { Command } from "commander";
import {
  connectorId,
  ConfigError,
  EXAMPLE_CONFIG,
  loadConfig,
  type Config,
  type ConnectorConfig,
} from "./config.js";
import { HubSpotConnector } from "./connectors/hubspot.js";
import { JiraConnector } from "./connectors/jira.js";
import type { Connector } from "./connectors/types.js";
import { WebhookChannel, type Channel } from "./core/alert.js";
import type { AllowLists, Thresholds } from "./core/detect.js";
import { createLogger } from "./log.js";
import { runJob } from "./core/job.js";
import { changedValues, exportRecords, versionsToCompare } from "./core/inspect.js";
import { applyPrune, planPrune } from "./core/prune.js";
import { verifyStore } from "./core/verify.js";
import { AgeCipher, generateKeyPair, PlaintextCipher, type Cipher } from "./store/cipher.js";
import type { Backend } from "./store/backend.js";
import { openLocalBackend } from "./store/local.js";
import { S3Backend } from "./store/s3.js";
import { Store } from "./store/store.js";

/** 0 clean, 1 failed, 2 finished with findings. */
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_FINDINGS = 2;

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const stdio: Io = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

export function buildProgram(io: Io = stdio): Command {
  const program = new Command();

  program
    .name("saas-backup")
    .description("Back up HubSpot and Jira Cloud to storage you own, and notice mass changes.")
    .option("-c, --config <path>", "path to the config file", "saas-backup.json")
    .option("--allow-literal-secrets", "permit credentials written into the config file", false)
    .option("--log-json", "write structured logs to stderr, for unattended runs", false)
    .exitOverride();

  program
    .command("init")
    .description("Create a store and an example config file")
    .action(async () => {
      const config = await load(program);
      const { store } = await openStore(config, { create: true });
      io.out(`Created a store at ${store.backend.description}`);
      io.out(
        config.encryption?.recipients.length
          ? `Encrypted to ${String(config.encryption.recipients.length)} age recipient(s).`
          : "Not encrypted. Add age recipients to the config and run init again on a new store to change that.",
      );
    });

  program
    .command("example-config")
    .description("Print an example config file")
    .action(() => {
      io.out(JSON.stringify(EXAMPLE_CONFIG, null, 2));
    });

  program
    .command("keygen")
    .description("Generate an age key pair for encrypting a store")
    .option("--out <path>", "write the private key here instead of printing it")
    .action(async (options: { out?: string }) => {
      const pair = await generateKeyPair();

      if (options.out === undefined) {
        io.out("Private key (keep this off the backup host):");
        io.out(pair.identity);
      } else {
        // 0600: the private key is the only thing standing between a stolen
        // store and the data in it.
        await writeFile(options.out, `${pair.identity}\n`, { mode: 0o600 });
        io.out(`Private key written to ${options.out} (mode 0600).`);
      }

      io.out("");
      io.out("Recipient (public, safe to put in the config):");
      io.out(pair.recipient);
      io.out("");
      io.out("The backup host needs only the recipient. Keep the private key somewhere");
      io.out("else: a host that can write backups should not be able to read them.");
    });

  program
    .command("check")
    .description("Verify the config and the credentials, without reading any data")
    .action(async () => {
      const config = await load(program);
      let ok = true;

      for (const entry of config.connectors) {
        const connector = build(entry);
        const result = await connector.check();
        const name = connectorId(entry);

        if (result.ok) {
          io.out(`ok   ${name}: ${result.identity ?? "credentials accepted"}`);
        } else {
          ok = false;
          io.err(`FAIL ${name}:`);
          for (const problem of result.problems) io.err(`       ${problem}`);
        }
        for (const warning of result.warnings) io.out(`warn ${name}: ${warning}`);
      }

      if (!ok) process.exitCode = EXIT_FAILED;
    });

  program
    .command("backup")
    .description("Run a backup, look for mass changes, and write a report")
    .option("--full-listing", "list every record to find deletions the vendor does not report")
    .option("--no-detect", "store changes without running the detectors")
    .option("--no-attachments", "store attachment metadata but not the files themselves")
    .option("--dry-run-alerts", "find and report, but send nothing")
    .action(async (options: {
      fullListing?: boolean;
      detect?: boolean;
      attachments?: boolean;
      dryRunAlerts?: boolean;
    }) => {
      const config = await load(program);
      const { store } = await openStore(config, { create: false });
      const log = createLogger({
        enabled: program.opts<{ logJson: boolean }>().logJson,
      });

      let worstExit = EXIT_OK;

      // A container runtime or a scheduler sends SIGTERM and then waits. The
      // run stops at a clean point and the lock is released, rather than the
      // process dying mid-write and leaving the store locked for an hour.
      const stop = stopOnSignal(io);
      try {
      for (const entry of config.connectors) {
        if (stop.requested()) break;
        const name = connectorId(entry);
        log.info({ connector: name, store: store.backend.description }, "run starting");

        const result = await runJob({
          store,
          connector: build(entry),
          fullListing: options.fullListing === true ? "always" : (config.fullListing ?? "auto"),
          attachments: options.attachments === false ? "never" : (config.attachments ?? "auto"),
          config: config.config ?? "auto",
          detect: options.detect !== false,
          channels: options.dryRunAlerts === true ? [] : channels(config),
          ...thresholdOptions(config),
          ...(config.alerts?.minSeverity === undefined
            ? {}
            : { minSeverity: config.alerts.minSeverity }),
          ...(config.alerts?.suppressionHours === undefined
            ? {}
            : { suppressionMs: config.alerts.suppressionHours * 60 * 60 * 1000 }),
          shouldStop: stop.requested,
          onProgress: () => undefined,
        });

        io.out(summarise(result.run.runId, result.run.status, result.run.types));
        for (const note of result.run.notes) io.out(`  note: ${note}`);

        log.info(
          {
            connector: name,
            runId: result.run.runId,
            status: result.run.status,
            durationMs: result.run.finishedAt.getTime() - result.run.startedAt.getTime(),
            counts: result.run.manifest.counts,
            notes: result.run.notes,
            findings: result.findings.length,
          },
          "run finished",
        );

        for (const finding of result.findings) {
          io.out(`  [${finding.severity}] ${finding.detector}: ${finding.summary}`);
          // The finding's own fields are counts, ids and field names, never
          // values, so the whole thing is safe to log.
          log.warn({ runId: result.run.runId, ...finding }, "finding");
        }

        if (result.findings.length > 0) worstExit = Math.max(worstExit, EXIT_FINDINGS);
        if (result.run.status === "failed") worstExit = EXIT_FAILED;

        for (const delivery of result.deliveries) {
          if (delivery.ok) {
            log.info({ channel: delivery.channel }, "alert delivered");
          } else {
            io.err(`  alert via ${delivery.channel} failed: ${delivery.error ?? ""}`);
            log.error({ channel: delivery.channel, error: delivery.error }, "alert failed");
          }
        }

        io.out(`  report: ${store.backend.description}/runs/${result.run.runId}/report.md`);
      }
      } finally {
        stop.dispose();
      }

      process.exitCode = worstExit;
    });

  program
    .command("runs")
    .description("List the runs in the store")
    .option("-n, --limit <count>", "how many to show", "20")
    .action(async (options: { limit: string }) => {
      const config = await load(program);
      const { store } = await openStore(config, { create: false });

      const ids = (await store.listRunIds()).slice(-Number(options.limit)).reverse();
      if (ids.length === 0) {
        io.out("No runs yet.");
        return;
      }

      for (const runId of ids) {
        try {
          const manifest = await store.readManifest(runId);
          const counts = Object.entries(manifest.counts)
            .flatMap(([connector, types]) =>
              Object.entries(types).map(
                ([type, c]) =>
                  `${connector}/${type} +${String(c.created)} ~${String(c.updated)} -${String(c.deleted + c.missing)}`,
              ),
            )
            .join("  ");
          io.out(`${runId}  ${manifest.status.padEnd(10)}  ${counts}`);
        } catch {
          io.out(`${runId}  (manifest unreadable)`);
        }
      }
    });

  program
    .command("show")
    .argument("[runId]", "the run to show; defaults to the most recent")
    .description("Print a run's report")
    .action(async (runId: string | undefined) => {
      const config = await load(program);
      const { store } = await openStore(config, { create: false });

      const id = runId ?? (await store.lastRunId());
      if (id === undefined) {
        io.err("There are no runs in this store yet.");
        process.exitCode = EXIT_FAILED;
        return;
      }

      try {
        const bytes = await store.backend.get(`runs/${id}/report.md`);
        io.out(new TextDecoder().decode(bytes));
      } catch {
        io.err(`No report for run ${id}.`);
        process.exitCode = EXIT_FAILED;
      }
    });

  program
    .command("verify")
    .description("Check that stored files match what each run recorded, and that the chain is intact")
    .option("-n, --last <count>", "check only the most recent runs")
    .option("--chain-only", "check the manifest chain without re-hashing every file", false)
    .action(async (options: { last?: string; chainOnly: boolean }) => {
      const config = await load(program);
      const { store } = await openStore(config, { create: false });

      const result = await verifyStore({
        store,
        chainOnly: options.chainOnly,
        ...(options.last === undefined ? {} : { lastRuns: Number(options.last) }),
      });

      io.out(
        `Checked ${String(result.runsChecked)} run(s) and ${String(result.filesChecked)} file(s).`,
      );

      if (result.ok) {
        io.out("No problems found.");
        return;
      }

      io.err(`${String(result.problems.length)} problem(s):`);
      for (const problem of result.problems) {
        io.err(`  ${problem.kind} in run ${problem.runId}${problem.path === undefined ? "" : ` (${problem.path})`}`);
        io.err(`    ${problem.detail}`);
      }
      process.exitCode = EXIT_FAILED;
    });

  program
    .command("prune")
    .description("Remove old record versions the retention policy no longer keeps")
    .option("--keep-days <days>", "keep every version written in this many days")
    .option("--keep-run-files-days <days>", "also remove run reports older than this; manifests are kept")
    .option("--blobs", "also remove attachments no surviving version refers to", false)
    .option("--yes", "actually delete; without it this only shows the plan", false)
    .action(async (options: {
      keepDays?: string;
      keepRunFilesDays?: string;
      blobs: boolean;
      yes: boolean;
    }) => {
      const config = await load(program);
      const { store } = await openStore(config, { create: false });

      const keepDays = Number(options.keepDays ?? config.retention?.keepVersionsForDays);
      if (!Number.isFinite(keepDays)) {
        io.err("Set --keep-days, or retention.keepVersionsForDays in the config.");
        io.err("There is no default: how long your old values are worth keeping is not ours to guess.");
        process.exitCode = EXIT_FAILED;
        return;
      }

      const keepRunFilesDays =
        options.keepRunFilesDays === undefined
          ? config.retention?.keepRunFilesForDays
          : Number(options.keepRunFilesDays);

      const plan = await planPrune({
        store,
        policy: {
          keepVersionsForDays: keepDays,
          ...(keepRunFilesDays === undefined ? {} : { keepRunFilesForDays: keepRunFilesDays }),
          blobs: options.blobs || config.retention?.blobs === true,
        },
      });

      io.out(
        `Scanned ${String(plan.recordsScanned)} record(s). ` +
          `${String(plan.versionsKept)} version(s) stay; ${String(plan.candidates.length)} file(s) would go.`,
      );
      io.out(
        `Every record stays readable as it was at any time from ` +
          `${plan.versionCutoff.toISOString()} onwards.`,
      );
      for (const warning of plan.warnings) io.err(`warn: ${warning}`);

      const byReason = new Map<string, number>();
      for (const candidate of plan.candidates) {
        byReason.set(candidate.reason, (byReason.get(candidate.reason) ?? 0) + 1);
      }
      for (const [reason, count] of byReason) io.out(`  ${reason}: ${String(count)}`);

      if (plan.candidates.length === 0) return;

      if (!options.yes) {
        io.out("");
        io.out("Nothing was deleted. Re-run with --yes to carry this out.");
        for (const candidate of plan.candidates.slice(0, 10)) io.out(`  ${candidate.path}`);
        if (plan.candidates.length > 10) {
          io.out(`  … and ${String(plan.candidates.length - 10)} more`);
        }
        return;
      }

      const result = await applyPrune(store, plan, "saas-backup");
      io.out(`Removed ${String(result.removed)} file(s).`);
      if (result.recordPath !== undefined) io.out(`Recorded in ${result.recordPath}.`);

      if (result.failed.length > 0) {
        io.err(`${String(result.failed.length)} file(s) could not be removed:`);
        for (const failure of result.failed.slice(0, 10)) {
          io.err(`  ${failure.path}: ${failure.detail}`);
        }
        process.exitCode = EXIT_FAILED;
      }
    });

  program
    .command("diff")
    .argument("<connector>", "connector id, such as hubspot or jira")
    .argument("<type>", "record type, such as deals or issues")
    .argument("<id>", "the vendor's record id")
    .description("Show what changed between two stored versions of a record")
    .option("--from <when>", "compare the version in force at this time (ISO 8601)")
    .option("--to <when>", "against the version in force at this time (ISO 8601)")
    .action(async (connector: string, type: string, id: string, options: { from?: string; to?: string }) => {
      const config = await load(program);
      const { store } = await openStore(config, { create: false });

      const pair = await versionsToCompare(store, connector, type, id, {
        ...(options.from === undefined ? {} : { from: parseWhen(options.from, "--from") }),
        ...(options.to === undefined ? {} : { to: parseWhen(options.to, "--to") }),
      });

      if (pair === undefined) {
        io.err(`No stored versions of ${connector}/${type}/${id} in that range.`);
        process.exitCode = EXIT_FAILED;
        return;
      }

      if (pair.beforeFile === pair.afterFile) {
        io.out(`Only one version applies: ${pair.afterFile}. Nothing to compare.`);
        return;
      }

      io.out(`${pair.beforeFile}  ->  ${pair.afterFile}`);
      const changes = changedValues(pair.before.data, pair.after.data);
      if (changes.length === 0) {
        io.out("No field changed. The versions differ only in fields excluded from the hash.");
        return;
      }

      for (const change of changes) {
        io.out(`  ${change.field}`);
        io.out(`    - ${render(change.before)}`);
        io.out(`    + ${render(change.after)}`);
      }
    });

  program
    .command("export")
    .argument("<connector>", "connector id, such as hubspot or jira")
    .description("Write every record as it stood at a moment, as JSON lines")
    .option("--type <type>", "only this type")
    .option("--at <when>", "the moment to export (ISO 8601); defaults to the newest version")
    .option("--include-deleted", "include records that were gone by then, as nulls", false)
    .action(async (connector: string, options: { type?: string; at?: string; includeDeleted: boolean }) => {
      const config = await load(program);
      const { store } = await openStore(config, { create: false });

      let count = 0;
      for await (const record of exportRecords({
        store,
        connector,
        ...(options.type === undefined ? {} : { type: options.type }),
        ...(options.at === undefined ? {} : { at: parseWhen(options.at, "--at") }),
        includeDeleted: options.includeDeleted,
      })) {
        // One JSON object per line, so the output streams and a reader can
        // stop early without holding the whole store in memory.
        io.out(
          JSON.stringify({
            connector: record.connector,
            type: record.type,
            id: record.id,
            data: record.version?.data ?? null,
            modifiedAt: record.version?.modifiedAt ?? null,
            deleted: record.version === null,
          }),
        );
        count += 1;
      }

      if (count === 0) io.err(`No records stored for ${connector}.`);
    });

  program
    .command("restore")
    .description("Not implemented yet")
    .action(() => {
      io.err("restore is not implemented yet.");
      io.err("");
      io.err("Stored records are plain JSON under records/<connector>/<type>/<id>/,");
      io.err("one file per version, newest last. Read them with any tool; the format");
      io.err("is documented in FORMAT.md. Writing data back to a vendor is a later stage,");
      io.err("and this message will stay here until it genuinely works.");
      process.exitCode = EXIT_FAILED;
    });

  return program;
}

// ---- helpers ------------------------------------------------------------

/**
 * Turn SIGTERM and SIGINT into a request to stop, not a death.
 *
 * Node's default is to exit immediately, which would skip releasing the run
 * lock and leave the next scheduled run waiting for it to go stale. A second
 * signal does exit immediately: someone pressing Ctrl-C twice means it.
 */
function stopOnSignal(io: Io): { requested: () => boolean; dispose: () => void } {
  let asked = false;
  const signals = ["SIGTERM", "SIGINT"] as const;
  const handlers = signals.map((signal) => {
    const handler = (): void => {
      if (asked) {
        io.err(`${signal} again: stopping now, without releasing the lock.`);
        process.exit(EXIT_FAILED);
      }
      asked = true;
      io.err(`${signal}: finishing the current page, then stopping. Nothing read so far is lost.`);
    };
    process.on(signal, handler);
    return { signal, handler };
  });

  return {
    requested: () => asked,
    // Removed when the command ends. A process that runs the command more
    // than once, as the tests do, would otherwise pile up handlers.
    dispose: () => {
      for (const { signal, handler } of handlers) process.off(signal, handler);
    },
  };
}

/** A timestamp from the command line. Refused rather than guessed at. */
function parseWhen(value: string, flag: string): Date {
  const at = Date.parse(value);
  if (Number.isNaN(at)) {
    throw new ConfigError(`${flag} is not a time: "${value}". Use ISO 8601, such as 2026-12-09T06:00:00Z.`);
  }
  return new Date(at);
}

/** One value on one line, short enough to read. */
function render(value: unknown): string {
  if (value === undefined) return "(absent)";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const oneLine = (text ?? "null").replaceAll("\n", "\\n");
  return oneLine.length > 200 ? `${oneLine.slice(0, 200)}… (${String(oneLine.length)} characters)` : oneLine;
}

async function load(program: Command): Promise<Config> {
  const options = program.opts<{ config: string; allowLiteralSecrets: boolean }>();
  return await loadConfig(options.config, { allowLiteralSecrets: options.allowLiteralSecrets });
}

async function openStore(config: Config, options: { create: boolean }): Promise<{ store: Store }> {
  const backend = await openBackend(config);
  const cipher = await buildCipher(config);

  if (options.create) {
    return {
      store: await Store.create(backend, cipher, {
        recipients: config.encryption?.recipients ?? [],
        createdBy: "saas-backup",
      }),
    };
  }
  return { store: await Store.open(backend, cipher) };
}

async function openBackend(config: Config): Promise<Backend> {
  if (config.store.path !== undefined) return await openLocalBackend(config.store.path);

  const s3 = config.store.s3;
  if (s3 === undefined) throw new ConfigError("set exactly one of store.path or store.s3");

  const backend = new S3Backend({
    bucket: s3.bucket,
    region: s3.region,
    credentials: {
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      ...(s3.sessionToken === undefined ? {} : { sessionToken: s3.sessionToken }),
    },
    ...(s3.endpoint === undefined ? {} : { endpoint: s3.endpoint }),
    ...(s3.prefix === undefined ? {} : { prefix: s3.prefix }),
    ...(s3.forcePathStyle === undefined ? {} : { forcePathStyle: s3.forcePathStyle }),
  });

  // Checked once, up front. Finding out mid-incident that the lock never
  // worked is exactly the failure this is here to prevent.
  await backend.checkCapabilities();
  return backend;
}

async function buildCipher(config: Config): Promise<Cipher> {
  const recipients = config.encryption?.recipients ?? [];
  if (recipients.length === 0) return new PlaintextCipher();

  const identityFile = config.encryption?.identityFile;
  if (identityFile === undefined || identityFile === null) {
    // Write-only: this host can add to the backup but cannot read it back.
    // That is the intended arrangement for an unattended backup host.
    return new AgeCipher({ recipients });
  }

  const text = await readFile(identityFile, "utf8");
  const identities = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

  if (identities.length === 0) {
    throw new ConfigError(`${identityFile} holds no age private key`);
  }
  return new AgeCipher({ recipients, identities });
}

function build(entry: ConnectorConfig): Connector {
  switch (entry.kind) {
    case "hubspot":
      return new HubSpotConnector({
        token: entry.token,
        ...(entry.baseUrl === undefined ? {} : { baseUrl: entry.baseUrl }),
        ...(entry.types === undefined ? {} : { types: entry.types }),
        ...(entry.associationsFor === undefined ? {} : { associationsFor: entry.associationsFor }),
        ...(entry.pageSize === undefined ? {} : { pageSize: entry.pageSize }),
        ...(entry.perSecond === undefined ? {} : { perSecond: entry.perSecond }),
        ...(entry.searchLagMs === undefined ? {} : { searchLagMs: entry.searchLagMs }),
      });
    case "jira":
      return new JiraConnector({
        site: entry.site,
        email: entry.email,
        token: entry.token,
        ...(entry.baseUrl === undefined ? {} : { baseUrl: entry.baseUrl }),
        ...(entry.projects === undefined ? {} : { projects: entry.projects }),
        ...(entry.pageSize === undefined ? {} : { pageSize: entry.pageSize }),
        ...(entry.perSecond === undefined ? {} : { perSecond: entry.perSecond }),
        ...(entry.searchLagMs === undefined ? {} : { searchLagMs: entry.searchLagMs }),
        ...(entry.changelogBatchSize === undefined
          ? {}
          : { changelogBatchSize: entry.changelogBatchSize }),
      });
  }
}

function channels(config: Config): Channel[] {
  const webhook = config.alerts?.webhook;
  if (webhook === undefined) return [];
  return [
    new WebhookChannel({
      url: webhook.url,
      ...(webhook.headers === undefined ? {} : { headers: webhook.headers }),
    }),
  ];
}

function thresholdOptions(
  config: Config,
): { thresholds?: Partial<Thresholds>; allow?: AllowLists } {
  const result: { thresholds?: Partial<Thresholds>; allow?: AllowLists } = {};
  if (config.detectors?.thresholds !== undefined) {
    result.thresholds = config.detectors.thresholds;
  }
  const allow = config.detectors?.allow;
  if (allow !== undefined) {
    result.allow = {
      ...(allow.actors === undefined ? {} : { actors: allow.actors }),
      ...(allow.fields === undefined ? {} : { fields: allow.fields }),
      ...(allow.types === undefined ? {} : { types: allow.types }),
    };
  }
  return result;
}

function summarise(
  runId: string,
  status: string,
  types: { type: string; created: number; updated: number; deleted: number; missing: number }[],
): string {
  const parts = types.map(
    (t) =>
      `${t.type} +${String(t.created)} ~${String(t.updated)} -${String(t.deleted + t.missing)}`,
  );
  return `${runId}  ${status}  ${parts.join("  ")}`;
}

/** Entry point. Errors are reported in one line, without a stack or a credential. */
export async function main(argv: readonly string[], io: Io = stdio): Promise<number> {
  try {
    await buildProgram(io).parseAsync(argv, { from: "user" });
    return process.exitCode === undefined ? EXIT_OK : Number(process.exitCode);
  } catch (error) {
    if (error instanceof ConfigError) {
      io.err(error.message);
      return EXIT_FAILED;
    }
    if (isCommanderExit(error)) {
      return error.exitCode;
    }
    io.err(error instanceof Error ? error.message : String(error));
    return EXIT_FAILED;
  }
}

function isCommanderExit(error: unknown): error is { exitCode: number } {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error).code === "string" &&
    (error as { code: string }).code.startsWith("commander.")
  );
}
