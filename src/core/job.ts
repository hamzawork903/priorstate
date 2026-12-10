/**
 * A whole job: back up, compare against recent runs, write the report, alert.
 *
 * Kept separate from the run loop so that reading data and judging it stay
 * apart. A detector that could influence what gets stored would be a detector
 * nobody could trust.
 */
import type { Store } from "../store/store.js";
import { toJsonBytes } from "./format.js";
import type { AllowLists, Finding, RunSummary, Thresholds, TypeSummary } from "./detect.js";
import { detect } from "./detect.js";
import type { Channel } from "./alert.js";
import { buildAlert, deliver, findingKey, type DeliveryResult } from "./alert.js";
import { renderReport } from "./report.js";
import type { RunOptions, RunResult } from "./run.js";
import { runBackup, toRunSummary } from "./run.js";

/** How many earlier runs are read to form a baseline. */
export const HISTORY_RUNS = 30;

/**
 * How long a finding stays suppressed. A long incident should page once, not
 * once an hour, but it must page again eventually or it gets forgotten.
 */
export const DEFAULT_SUPPRESSION_MS = 12 * 60 * 60 * 1000;

export interface JobOptions extends RunOptions {
  thresholds?: Partial<Thresholds>;
  allow?: AllowLists;
  channels?: readonly Channel[];
  minSeverity?: Finding["severity"];
  suppressionMs?: number;
  /** Skip detection and alerting. Used by `--no-detect`. */
  detect?: boolean;
}

export interface JobResult {
  run: RunResult;
  findings: Finding[];
  report: string;
  alerted: boolean;
  deliveries: DeliveryResult[];
}

export async function runJob(options: JobOptions): Promise<JobResult> {
  const run = await runBackup(options);

  if (options.detect === false) {
    const report = renderReport({
      run: toRunSummary(run),
      findings: [],
      notes: run.notes,
      storeDescription: options.store.backend.description,
    });
    await options.store.putRunFile(run.runId, "report.md", encode(report));
    return { run, findings: [], report, alerted: false, deliveries: [] };
  }

  const history = await loadHistory(options.store, run.connector, run.runId);
  const summary = toRunSummary(run);

  const findings = detect({
    run: summary,
    history,
    now: run.finishedAt,
    ...(options.thresholds === undefined ? {} : { thresholds: options.thresholds }),
    ...(options.allow === undefined ? {} : { allow: options.allow }),
  });

  const report = renderReport({
    run: summary,
    findings,
    notes: run.notes,
    storeDescription: options.store.backend.description,
  });
  await options.store.putRunFile(run.runId, "report.md", encode(report));

  const alreadySent = recentlyAlerted(
    history,
    run.finishedAt,
    options.suppressionMs ?? DEFAULT_SUPPRESSION_MS,
  );

  const message = buildAlert({
    runId: run.runId,
    connector: run.connector,
    status: run.status,
    findings,
    alreadySent,
    ...(options.minSeverity === undefined ? {} : { minSeverity: options.minSeverity }),
  });

  const deliveries =
    message === undefined ? [] : await deliver(message, options.channels ?? []);

  await options.store.putRunFile(
    run.runId,
    "alerts.json",
    toJsonBytes({
      runId: run.runId,
      sentAt: run.finishedAt.toISOString(),
      // Keys only, so the file stays a record of what was notified without
      // becoming a second copy of the findings.
      findingKeys: findings.map(findingKey),
      alerted: message !== undefined,
      suppressed: message?.payload.suppressed ?? [],
      deliveries,
    }),
  );

  return { run, findings, report, alerted: message !== undefined, deliveries };
}

/** Earlier runs for this connector, newest first. */
export async function loadHistory(
  store: Store,
  connector: string,
  excludeRunId?: string,
  limit = HISTORY_RUNS,
): Promise<RunSummary[]> {
  const ids = (await store.listRunIds()).filter((id) => id !== excludeRunId).slice(-limit).reverse();
  const summaries: RunSummary[] = [];

  for (const runId of ids) {
    try {
      const manifest = await store.readManifest(runId);
      if (!(connector in manifest.counts)) continue;

      const changes = await readRunJson<StoredChanges>(store, runId, "changes.json");
      const alerts = await readRunJson<{ alerted?: boolean; findingKeys?: string[] }>(
        store,
        runId,
        "alerts.json",
      );

      summaries.push({
        runId: manifest.runId,
        connector,
        startedAt: new Date(manifest.startedAt),
        finishedAt: new Date(manifest.finishedAt),
        status: manifest.status,
        types: (changes?.types ?? []).map(toTypeSummary),
        // Only a run that actually sent an alert suppresses a later one. A run
        // that merely found something, with no channel configured, must not
        // silence the first run that does have one.
        alertedKeys: alerts?.alerted === true ? (alerts.findingKeys ?? []) : [],
      });
    } catch {
      // A run whose files are unreadable is skipped rather than failing the
      // job: history is an optimisation, and `verify` is what reports damage.
      continue;
    }
  }

  return summaries;
}

/** Finding keys alerted on recently enough that a repeat would be noise. */
function recentlyAlerted(
  history: readonly RunSummary[],
  now: Date,
  windowMs: number,
): string[] {
  const keys = new Set<string>();
  for (const past of history) {
    if (now.getTime() - past.finishedAt.getTime() > windowMs) continue;
    for (const key of past.alertedKeys ?? []) keys.add(key);
  }
  return [...keys];
}

interface StoredChanges {
  types?: {
    type?: string;
    counts?: Record<string, number>;
    totalBefore?: number;
    created?: string[];
    updated?: string[];
    deleted?: string[];
    missing?: string[];
    fields?: TypeSummary["fields"];
    actors?: TypeSummary["actors"];
  }[];
}

async function readRunJson<T>(store: Store, runId: string, name: string): Promise<T | undefined> {
  try {
    const bytes = await store.backend.get(`runs/${runId}/${name}`);
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return undefined;
  }
}

function toTypeSummary(stored: NonNullable<StoredChanges["types"]>[number]): TypeSummary {
  const counts = stored.counts ?? {};
  return {
    type: stored.type ?? "",
    created: counts.created ?? 0,
    updated: counts.updated ?? 0,
    unchanged: counts.unchanged ?? 0,
    missing: counts.missing ?? 0,
    deleted: counts.deleted ?? 0,
    totalBefore: stored.totalBefore ?? 0,
    fields: stored.fields ?? [],
    actors: stored.actors ?? [],
    deletedIds: stored.deleted ?? [],
    missingIds: stored.missing ?? [],
    changedIds: stored.updated ?? [],
  };
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
