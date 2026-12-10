/**
 * The detectors: rules that read one run's changes and say what looks wrong.
 *
 * Four commitments, all of which cost accuracy and are worth it:
 *
 * - **Findings, not verdicts.** A finding says what was observed and shows the
 *   arithmetic. It never claims damage. A tool that cries "data loss" at a
 *   planned import gets muted, and a muted detector catches nothing.
 * - **Explainable in one sentence.** Every rule is a threshold on a number
 *   someone can check by hand in the report. No model, no score.
 * - **Static thresholds until there is history.** A baseline built from two
 *   runs is noise. Until four weeks exist, only the fixed thresholds apply,
 *   and the finding says which it used.
 * - **No record contents.** Findings carry counts, ids and field names. The
 *   values are in the store, encrypted; a finding never quotes one.
 */
import type { FieldSummary } from "./diff.js";

export type Severity = "info" | "warning" | "critical";

export interface Finding {
  detector: string;
  severity: Severity;
  /** One sentence, with the numbers in it. */
  summary: string;
  connector: string;
  type?: string;
  /** The arithmetic behind the finding, so a reader can check it. */
  evidence: Record<string, number | string | boolean>;
  /** Up to ten record ids, as a starting point for a person looking into it. */
  examples: string[];
  /** True when the threshold came from history rather than the fixed default. */
  usedBaseline: boolean;
}

/** One run, as the detectors see it. */
export interface RunSummary {
  runId: string;
  connector: string;
  startedAt: Date;
  finishedAt: Date;
  status: "complete" | "incomplete" | "failed";
  types: TypeSummary[];
  /**
   * Keys of findings this run alerted on. Read from the stored run so a long
   * incident pages once rather than once an hour.
   */
  alertedKeys?: string[];
}

export interface TypeSummary {
  type: string;
  created: number;
  updated: number;
  unchanged: number;
  missing: number;
  deleted: number;
  /** Records stored for this type before the run, which is what shares are measured against. */
  totalBefore: number;
  fields: FieldSummary[];
  actors: ActorCount[];
  /**
   * True when `actors` was counted from a sample of the changed records rather
   * than all of them. The shares are still shares of the sample, so a finding
   * drawn from them has to say so.
   */
  actorsSampled?: boolean;
  deletedIds: string[];
  missingIds: string[];
  changedIds: string[];
}

export interface ActorCount {
  /** The vendor's id for the actor, or its label when there is no id. */
  actor: string;
  label?: string;
  /** The vendor's own word for the source, such as CRM_UI or AUTOMATION_PLATFORM. */
  source?: string;
  changes: number;
}

export interface Thresholds {
  massDeletionShare: number;
  massDeletionCount: number;
  bulkOverwriteCount: number;
  bulkOverwriteShare: number;
  bulkOverwriteConcentration: number;
  unusualVolumeFactor: number;
  /**
   * Below this many changes, the volume detector says nothing however large
   * the multiple. Five times a quiet day is still a quiet day.
   */
  unusualVolumeMinChanges: number;
  actorSpikeShare: number;
  actorSpikeMinChanges: number;
  /** A run is late once this long has passed since the last complete one. */
  expectedIntervalMs: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  massDeletionShare: 0.05,
  massDeletionCount: 200,
  bulkOverwriteCount: 200,
  bulkOverwriteShare: 0.1,
  bulkOverwriteConcentration: 0.8,
  unusualVolumeFactor: 5,
  unusualVolumeMinChanges: 50,
  actorSpikeShare: 0.8,
  actorSpikeMinChanges: 100,
  expectedIntervalMs: 24 * 60 * 60 * 1000,
};

export interface AllowLists {
  /** Actors expected to make bulk changes: a nightly import, a known integration. */
  actors?: readonly string[];
  /** Fields a bulk change is normal on, such as a recalculated score. */
  fields?: readonly string[];
  /** Types to skip entirely. */
  types?: readonly string[];
}

/** Four weeks of history before a baseline is trusted. */
export const BASELINE_MIN_RUNS = 4;
export const BASELINE_WINDOW_MS = 28 * 24 * 60 * 60 * 1000;

/**
 * Same-weekday runs needed before the baseline is split by weekday. Three,
 * because 28 days of a daily schedule gives four of each weekday and a single
 * skipped run should not throw the comparison back to an all-days median.
 */
export const WEEKDAY_MIN_RUNS = 3;

export interface DetectOptions {
  run: RunSummary;
  /** Earlier runs, newest first. Used for baselines and for run health. */
  history?: readonly RunSummary[];
  thresholds?: Partial<Thresholds>;
  allow?: AllowLists;
  now?: Date;
}

export function detect(options: DetectOptions): Finding[] {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
  const allow = options.allow ?? {};
  const history = options.history ?? [];
  const now = options.now ?? options.run.finishedAt;

  const findings: Finding[] = [...runHealth(options.run, history, thresholds, now)];

  for (const type of options.run.types) {
    if (allow.types?.includes(type.type) === true) continue;

    // The first run for a type stores everything, so every count is at its
    // maximum and every comparison is against nothing. Findings here would be
    // guaranteed false positives on the day someone installs the tool.
    if (type.totalBefore === 0) continue;
    findings.push(
      ...massDeletion(options.run, type, thresholds),
      ...bulkOverwrite(options.run, type, thresholds, allow),
      ...unusualVolume(options.run, type, history, thresholds),
      ...actorSpike(options.run, type, thresholds, allow),
    );
  }

  const order: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  return findings;
}

/**
 * Mass deletion: a share or a count of a type disappeared in one run.
 *
 * Confirmed deletions and records that merely went missing are counted
 * together, because both mean the data is no longer in the live system, but
 * the finding reports them separately so a reader can tell which it is.
 */
function massDeletion(run: RunSummary, type: TypeSummary, t: Thresholds): Finding[] {
  const gone = type.deleted + type.missing;
  if (gone === 0) return [];

  const share = type.totalBefore === 0 ? 0 : gone / type.totalBefore;
  const byCount = gone >= t.massDeletionCount;
  const byShare = share >= t.massDeletionShare && type.totalBefore > 0;
  if (!byCount && !byShare) return [];

  return [
    {
      detector: "mass-deletion",
      severity: share >= 0.25 || gone >= t.massDeletionCount * 5 ? "critical" : "warning",
      summary:
        `${String(gone)} of ${String(type.totalBefore)} ${type.type} ` +
        `(${percent(share)}) are gone since the last run: ` +
        `${String(type.deleted)} confirmed deleted, ${String(type.missing)} no longer listed.`,
      connector: run.connector,
      type: type.type,
      evidence: {
        deleted: type.deleted,
        missing: type.missing,
        totalBefore: type.totalBefore,
        share: round(share),
        thresholdCount: t.massDeletionCount,
        thresholdShare: t.massDeletionShare,
        triggeredBy: byCount && byShare ? "count and share" : byCount ? "count" : "share",
      },
      examples: [...type.deletedIds, ...type.missingIds].slice(0, 10),
      usedBaseline: false,
    },
  ];
}

/**
 * Bulk overwrite: one field changed on many records, to the same value.
 *
 * The concentration test is what keeps this from firing on ordinary work.
 * Three hundred people editing three hundred deals produce three hundred
 * different values; one bad import produces one value three hundred times.
 */
function bulkOverwrite(
  run: RunSummary,
  type: TypeSummary,
  t: Thresholds,
  allow: AllowLists,
): Finding[] {
  const findings: Finding[] = [];

  for (const field of type.fields) {
    if (allow.fields?.includes(field.field) === true) continue;

    const share = type.totalBefore === 0 ? 0 : field.records / type.totalBefore;
    const manyRecords = field.records >= t.bulkOverwriteCount || share >= t.bulkOverwriteShare;
    if (!manyRecords) continue;

    const concentration = field.records === 0 ? 0 : field.topValueCount / field.records;
    const emptiedShare = field.records === 0 ? 0 : field.emptied / field.records;
    const concentrated = concentration >= t.bulkOverwriteConcentration;
    const wiped = emptiedShare >= t.bulkOverwriteConcentration;
    if (!concentrated && !wiped) continue;

    findings.push({
      detector: "bulk-overwrite",
      severity: wiped || concentration >= 0.95 ? "critical" : "warning",
      summary: wiped
        ? `${field.field} was cleared on ${String(field.emptied)} ${type.type} in one run (${percent(emptiedShare)} of the records that changed).`
        : `${field.field} changed on ${String(field.records)} ${type.type} in one run, and ${percent(concentration)} of them were set to the same value.`,
      connector: run.connector,
      type: type.type,
      evidence: {
        field: field.field,
        records: field.records,
        totalBefore: type.totalBefore,
        share: round(share),
        sameValue: field.topValueCount,
        concentration: round(concentration),
        emptied: field.emptied,
        distinctValues: field.distinctValues,
        // The value itself is deliberately absent: run reports are not
        // encrypted, and the records they describe are.
        valueShown: false,
      },
      examples: type.changedIds.slice(0, 10),
      usedBaseline: false,
    });
  }

  return findings;
}

/**
 * Unusual volume: far more changed than usual for this type.
 *
 * Compared against the median of earlier runs, not the mean, so one previous
 * incident does not raise the bar and hide the next one.
 */
function unusualVolume(
  run: RunSummary,
  type: TypeSummary,
  history: readonly RunSummary[],
  t: Thresholds,
): Finding[] {
  const changed = type.created + type.updated;

  // A quiet Sunday has a baseline of two changes, and six of them is not an
  // incident. Without a floor this detector spends its credibility on noise.
  if (changed < t.unusualVolumeMinChanges) return [];

  const cutoff = run.startedAt.getTime() - BASELINE_WINDOW_MS;
  const comparable = history
    .filter((h) => h.status === "complete" && h.startedAt.getTime() >= cutoff)
    .map((h) => ({ at: h.startedAt, type: h.types.find((x) => x.type === type.type) }))
    .filter((h): h is { at: Date; type: TypeSummary } => h.type !== undefined);

  // Weekdays first, because a weekly import makes every Monday look like an
  // incident against an all-days median, and makes a real Sunday incident
  // disappear into one. UTC, so the finding does not depend on the timezone
  // of whichever machine happened to run the backup.
  const weekday = run.startedAt.getUTCDay();
  const sameWeekday = comparable.filter((h) => h.at.getUTCDay() === weekday);

  const useWeekday = sameWeekday.length >= WEEKDAY_MIN_RUNS;
  const past = (useWeekday ? sameWeekday : comparable).map((h) => h.type.created + h.type.updated);

  // A baseline from two runs is noise. Without enough history this detector
  // says nothing rather than guessing.
  if (past.length < (useWeekday ? WEEKDAY_MIN_RUNS : BASELINE_MIN_RUNS)) return [];

  const usual = median(past);
  if (usual === 0 || changed < usual * t.unusualVolumeFactor) return [];

  const basis = useWeekday ? `${DAY_NAMES[weekday] ?? "same-weekday"} runs` : "runs";

  return [
    {
      detector: "unusual-volume",
      severity: changed >= usual * t.unusualVolumeFactor * 2 ? "warning" : "info",
      summary:
        `${String(changed)} ${type.type} changed in this run; the median of the last ` +
        `${String(past.length)} ${basis} is ${String(usual)}.`,
      connector: run.connector,
      type: type.type,
      evidence: {
        changed,
        medianOfPastRuns: usual,
        runsCompared: past.length,
        baseline: useWeekday ? "same weekday" : "all runs",
        factor: round(changed / usual),
        threshold: t.unusualVolumeFactor,
        minimumChanges: t.unusualVolumeMinChanges,
      },
      examples: type.changedIds.slice(0, 10),
      usedBaseline: true,
    },
  ];
}

const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/**
 * Actor spike: one actor made nearly all of a run's changes.
 *
 * On its own this is not alarming; a nightly sync should look exactly like
 * this, which is why the allow list exists. It is worth a finding when the
 * actor is one nobody listed.
 */
function actorSpike(
  run: RunSummary,
  type: TypeSummary,
  t: Thresholds,
  allow: AllowLists,
): Finding[] {
  const total = type.actors.reduce((sum, a) => sum + a.changes, 0);
  if (total < t.actorSpikeMinChanges) return [];

  const top = [...type.actors].sort((a, b) => b.changes - a.changes)[0];
  if (!top) return [];

  const share = top.changes / total;
  if (share < t.actorSpikeShare) return [];
  if (allow.actors?.includes(top.actor) === true) return [];
  if (top.label !== undefined && allow.actors?.includes(top.label) === true) return [];

  return [
    {
      detector: "actor-spike",
      severity: "info",
      summary:
        `${top.label ?? top.actor} made ${percent(share)} of the ${String(total)} ` +
        `${type.type} changes ` +
        (type.actorsSampled === true
          ? `sampled from this run (${String(type.updated + type.created)} changed in all).`
          : "in this run."),
      connector: run.connector,
      type: type.type,
      evidence: {
        actor: top.actor,
        ...(top.label === undefined ? {} : { label: top.label }),
        ...(top.source === undefined ? {} : { source: top.source }),
        changesByActor: top.changes,
        changesTotal: total,
        ...(type.actorsSampled === true ? { sampled: true } : {}),
        share: round(share),
        threshold: t.actorSpikeShare,
      },
      examples: type.changedIds.slice(0, 10),
      usedBaseline: false,
    },
  ];
}

/**
 * Run health: the backup itself.
 *
 * The worst failure this tool can have is being quietly broken for a month and
 * then being asked to restore. A failed run, an incomplete run and a run that
 * never happened are all findings.
 */
function runHealth(
  run: RunSummary,
  history: readonly RunSummary[],
  t: Thresholds,
  now: Date,
): Finding[] {
  const findings: Finding[] = [];

  if (run.status === "failed") {
    findings.push({
      detector: "run-health",
      severity: "critical",
      summary: `Run ${run.runId} failed; nothing from it can be relied on as a backup.`,
      connector: run.connector,
      evidence: { status: run.status, runId: run.runId },
      examples: [],
      usedBaseline: false,
    });
  } else if (run.status === "incomplete") {
    findings.push({
      detector: "run-health",
      severity: "warning",
      summary: `Run ${run.runId} stopped before it finished; it covers only part of the data.`,
      connector: run.connector,
      evidence: { status: run.status, runId: run.runId },
      examples: [],
      usedBaseline: false,
    });
  }

  const lastComplete = history.find((h) => h.status === "complete");
  if (lastComplete !== undefined) {
    const gap = now.getTime() - lastComplete.finishedAt.getTime();
    if (gap > t.expectedIntervalMs) {
      findings.push({
        detector: "run-health",
        severity: gap > t.expectedIntervalMs * 3 ? "critical" : "warning",
        summary:
          `No run completed for ${hours(gap)} before this one; ` +
          `a run is expected every ${hours(t.expectedIntervalMs)}.`,
        connector: run.connector,
        evidence: {
          gapMs: gap,
          expectedIntervalMs: t.expectedIntervalMs,
          lastCompleteRunId: lastComplete.runId,
        },
        examples: [],
        usedBaseline: false,
      });
    }
  }

  return findings;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return 0;
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function percent(share: number): string {
  const value = share * 100;
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}%`;
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function hours(ms: number): string {
  const h = ms / (60 * 60 * 1000);
  return h >= 2 ? `${h.toFixed(0)} hours` : `${(ms / 60_000).toFixed(0)} minutes`;
}
