/**
 * The run report: what happened, in a form a person reads in the morning.
 *
 * Markdown, not a dashboard. A report that needs a running service to read is
 * a report nobody reads during the incident the service is down for.
 *
 * It holds counts, field names, record ids and findings. It never holds a
 * field value, because reports sit unencrypted beside encrypted records.
 */
import type { Finding, RunSummary, TypeSummary } from "./detect.js";

export interface ReportInput {
  run: RunSummary;
  findings: readonly Finding[];
  notes?: readonly string[];
  /** Shown so a reader can find the store without guessing. */
  storeDescription?: string;
}

export function renderReport(input: ReportInput): string {
  const { run, findings } = input;
  const lines: string[] = [];

  lines.push(`# Backup run ${run.runId}`, "");
  lines.push(`- **Connector:** ${run.connector}`);
  lines.push(`- **Started:** ${run.startedAt.toISOString()}`);
  lines.push(`- **Finished:** ${run.finishedAt.toISOString()}`);
  lines.push(`- **Duration:** ${duration(run.finishedAt.getTime() - run.startedAt.getTime())}`);
  lines.push(`- **Status:** ${statusLine(run.status)}`);
  if (input.storeDescription !== undefined) {
    lines.push(`- **Store:** ${input.storeDescription}`);
  }
  lines.push("");

  lines.push(...findingsSection(findings));
  lines.push(...countsSection(run.types));
  lines.push(...fieldsSection(run.types));
  lines.push(...actorsSection(run.types));

  if (input.notes !== undefined && input.notes.length > 0) {
    lines.push("## Notes", "");
    for (const note of input.notes) lines.push(`- ${note}`);
    lines.push("");
  }

  lines.push("---", "");
  lines.push(
    "Findings describe what was observed. They do not claim damage: a planned",
    "import and a mistake look alike from outside, and only someone who knows",
    "the business can tell them apart.",
    "",
    "No field values appear in this report. The values are in the record",
    "versions, which are encrypted if the store is.",
    "",
  );

  return lines.join("\n");
}

function findingsSection(findings: readonly Finding[]): string[] {
  if (findings.length === 0) {
    return ["## Findings", "", "Nothing to report. No detector fired.", ""];
  }

  const lines = ["## Findings", ""];
  for (const finding of findings) {
    lines.push(`### ${icon(finding.severity)} ${finding.detector} — ${finding.severity}`, "");
    lines.push(finding.summary, "");

    const scope = finding.type === undefined ? finding.connector : `${finding.connector}/${finding.type}`;
    lines.push(`- **Scope:** ${scope}`);
    lines.push(
      `- **Basis:** ${finding.usedBaseline ? "compared against recent runs" : "fixed threshold"}`,
    );

    const evidence = Object.entries(finding.evidence)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(", ");
    lines.push(`- **Evidence:** ${evidence}`);

    if (finding.examples.length > 0) {
      lines.push(`- **Examples:** ${finding.examples.join(", ")}`);
    }
    lines.push("");
  }
  return lines;
}

function countsSection(types: readonly TypeSummary[]): string[] {
  if (types.length === 0) return [];

  const lines = ["## What changed", "", "| Type | Created | Updated | Unchanged | Deleted | Missing | Stored before |", "|---|---:|---:|---:|---:|---:|---:|"];
  for (const type of types) {
    lines.push(
      `| ${type.type} | ${String(type.created)} | ${String(type.updated)} | ` +
        `${String(type.unchanged)} | ${String(type.deleted)} | ${String(type.missing)} | ` +
        `${String(type.totalBefore)} |`,
    );
  }
  lines.push("");
  return lines;
}

function fieldsSection(types: readonly TypeSummary[]): string[] {
  const rows: string[] = [];
  for (const type of types) {
    for (const field of type.fields.slice(0, 10)) {
      const concentration = field.records === 0 ? 0 : field.topValueCount / field.records;
      rows.push(
        `| ${type.type} | ${field.field} | ${String(field.records)} | ` +
          `${String(field.distinctValues)}${field.valuesTruncated ? "+" : ""} | ` +
          `${(concentration * 100).toFixed(0)}% | ${String(field.emptied)} |`,
      );
    }
  }
  if (rows.length === 0) return [];

  return [
    "## Fields that changed",
    "",
    "`Same value` is the share of changed records that were set to the single",
    "most common new value. A high share with a high count is what a bulk",
    "overwrite looks like.",
    "",
    "| Type | Field | Records | Distinct values | Same value | Cleared |",
    "|---|---|---:|---:|---:|---:|",
    ...rows,
    "",
  ];
}

function actorsSection(types: readonly TypeSummary[]): string[] {
  const rows: string[] = [];
  for (const type of types) {
    for (const actor of type.actors.slice(0, 5)) {
      rows.push(
        `| ${type.type} | ${actor.label ?? actor.actor} | ${actor.source ?? "—"} | ` +
          `${String(actor.changes)} |`,
      );
    }
  }
  if (rows.length === 0) return [];

  return [
    "## Who changed things",
    "",
    "Counted from a sample of the records that changed, so these are",
    "proportions rather than totals.",
    "",
    "| Type | Actor | Source | Changes in sample |",
    "|---|---|---|---:|",
    ...rows,
    "",
  ];
}

function statusLine(status: RunSummary["status"]): string {
  switch (status) {
    case "complete":
      return "complete";
    case "incomplete":
      return "**incomplete** — the run stopped early and covers only part of the data";
    case "failed":
      return "**failed** — nothing from this run can be relied on as a backup";
  }
}

function icon(severity: Finding["severity"]): string {
  return severity === "critical" ? "!!" : severity === "warning" ? "!" : "·";
}

function duration(ms: number): string {
  if (ms < 1000) return `${String(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${String(minutes)}m ${String(seconds)}s`;
}
