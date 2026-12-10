import { describe, expect, it } from "vitest";
import {
  buildAlert,
  CollectingChannel,
  deliver,
  findingKey,
  WebhookChannel,
  type AlertMessage,
} from "../src/core/alert.js";
import type { Finding, RunSummary } from "../src/core/detect.js";
import { renderReport } from "../src/core/report.js";

const START = new Date("2026-09-02T02:00:00.000Z");

function finding(over: Partial<Finding> = {}): Finding {
  return {
    detector: "mass-deletion",
    severity: "critical",
    summary: "600 of 10000 deals (6.0%) are gone since the last run.",
    connector: "hubspot",
    type: "deals",
    evidence: { deleted: 600, totalBefore: 10_000 },
    examples: ["d1", "d2"],
    usedBaseline: false,
    ...over,
  };
}

function run(over: Partial<RunSummary> = {}): RunSummary {
  return {
    runId: "2026-09-02T02-00-00Z",
    connector: "hubspot",
    startedAt: START,
    finishedAt: new Date(START.getTime() + 95_000),
    status: "complete",
    types: [
      {
        type: "deals",
        created: 4,
        updated: 600,
        unchanged: 9000,
        missing: 0,
        deleted: 600,
        totalBefore: 10_000,
        fields: [
          {
            field: "properties.amount",
            records: 600,
            emptied: 0,
            added: 0,
            removed: 0,
            topValueCount: 580,
            distinctValues: 3,
            valuesTruncated: false,
          },
        ],
        actors: [{ actor: "integration:88", label: "Revenue Sync", source: "API", changes: 190 }],
        deletedIds: ["d1", "d2"],
        missingIds: [],
        changedIds: ["d1"],
      },
    ],
    ...over,
  };
}

describe("renderReport", () => {
  it("leads with the run, its status and how long it took", () => {
    const report = renderReport({ run: run(), findings: [] });
    expect(report).toContain("# Backup run 2026-09-02T02-00-00Z");
    expect(report).toContain("**Status:** complete");
    expect(report).toContain("1m 35s");
  });

  it("says plainly when a run was incomplete", () => {
    const report = renderReport({ run: run({ status: "incomplete" }), findings: [] });
    expect(report).toContain("only part of the data");
  });

  it("says so clearly when nothing fired, rather than leaving a blank section", () => {
    const report = renderReport({ run: run(), findings: [] });
    expect(report).toContain("Nothing to report. No detector fired.");
  });

  it("shows each finding with its evidence and examples", () => {
    const report = renderReport({ run: run(), findings: [finding()] });
    expect(report).toContain("mass-deletion — critical");
    expect(report).toContain("deleted=600");
    expect(report).toContain("**Examples:** d1, d2");
  });

  it("says which basis a finding used, so a reader knows how much to trust it", () => {
    const fixed = renderReport({ run: run(), findings: [finding()] });
    expect(fixed).toContain("**Basis:** fixed threshold");

    const baselined = renderReport({ run: run(), findings: [finding({ usedBaseline: true })] });
    expect(baselined).toContain("**Basis:** compared against recent runs");
  });

  it("tabulates the counts per type", () => {
    const report = renderReport({ run: run(), findings: [] });
    expect(report).toContain("| deals | 4 | 600 | 9000 | 600 | 0 | 10000 |");
  });

  it("shows how concentrated each field's new values were", () => {
    const report = renderReport({ run: run(), findings: [] });
    expect(report).toContain("properties.amount");
    expect(report).toContain("97%");
  });

  it("marks a truncated value count rather than reporting it as exact", () => {
    const summary = run();
    const field = summary.types[0]?.fields[0];
    if (field) {
      field.distinctValues = 10_000;
      field.valuesTruncated = true;
    }
    expect(renderReport({ run: summary, findings: [] })).toContain("10000+");
  });

  it("says the actor counts came from a sample rather than presenting them as totals", () => {
    const report = renderReport({ run: run(), findings: [] });
    expect(report).toContain("Revenue Sync");
    expect(report).toContain("sample");
  });

  it("states that findings are observations, not verdicts", () => {
    const report = renderReport({ run: run(), findings: [finding()] });
    expect(report).toContain("do not claim damage");
  });

  it("carries no field values, only names and counts", () => {
    const report = renderReport({ run: run(), findings: [finding()] });
    expect(report).toContain("No field values appear in this report");
  });

  it("includes the run notes when there are any", () => {
    const report = renderReport({
      run: run(),
      findings: [],
      notes: ["took over a stale lock from run abc"],
    });
    expect(report).toContain("took over a stale lock from run abc");
  });
});

describe("buildAlert", () => {
  it("sends nothing when nothing fired", () => {
    expect(
      buildAlert({ runId: "r1", connector: "hubspot", status: "complete", findings: [] }),
    ).toBeUndefined();
  });

  it("sends nothing for informational findings by default", () => {
    const message = buildAlert({
      runId: "r1",
      connector: "hubspot",
      status: "complete",
      findings: [finding({ severity: "info" })],
    });
    expect(message).toBeUndefined();
  });

  it("sends informational findings when asked to", () => {
    const message = buildAlert({
      runId: "r1",
      connector: "hubspot",
      status: "complete",
      findings: [finding({ severity: "info" })],
      minSeverity: "info",
    });
    expect(message).toBeDefined();
  });

  it("groups every finding into one message, so a run pages once", () => {
    const message = buildAlert({
      runId: "r1",
      connector: "hubspot",
      status: "complete",
      findings: [finding(), finding({ detector: "bulk-overwrite", severity: "warning" })],
    });

    expect(message?.payload.findings).toHaveLength(2);
    expect(message?.text).toContain("2 findings in run r1");
  });

  it("drops a finding already alerted on, and says it did", () => {
    const repeat = finding();
    const message = buildAlert({
      runId: "r2",
      connector: "hubspot",
      status: "complete",
      findings: [repeat, finding({ detector: "bulk-overwrite", severity: "warning" })],
      alreadySent: [findingKey(repeat)],
    });

    expect(message?.payload.findings.map((f) => f.detector)).toEqual(["bulk-overwrite"]);
    expect(message?.text).toContain("repeated from an earlier run");
  });

  it("sends nothing at all when every finding is a repeat", () => {
    const repeat = finding();
    expect(
      buildAlert({
        runId: "r3",
        connector: "hubspot",
        status: "complete",
        findings: [repeat],
        alreadySent: [findingKey(repeat)],
      }),
    ).toBeUndefined();
  });

  it("treats a growing incident as the same finding, not a new one", () => {
    // 600 deleted on one run and 900 on the next is one incident. Keying on
    // the counts would page someone again every hour it continued.
    const first = finding({ evidence: { deleted: 600 } });
    const later = finding({ evidence: { deleted: 900 } });
    expect(findingKey(first)).toBe(findingKey(later));
  });

  it("treats a different field as a different finding", () => {
    const amount = finding({ detector: "bulk-overwrite", evidence: { field: "amount" } });
    const stage = finding({ detector: "bulk-overwrite", evidence: { field: "dealstage" } });
    expect(findingKey(amount)).not.toBe(findingKey(stage));
  });

  it("carries record ids but no field values", () => {
    const message = buildAlert({
      runId: "r1",
      connector: "hubspot",
      status: "complete",
      findings: [finding()],
    });

    expect(message?.text).toContain("ids: d1, d2");
    expect(message?.text).toContain("No field values are included");
  });

  it("tells the reader how to see the whole report", () => {
    const message = buildAlert({
      runId: "r1",
      connector: "hubspot",
      status: "complete",
      findings: [finding()],
    });
    expect(message?.text).toContain("saas-backup show r1");
  });
});

describe("WebhookChannel", () => {
  const message: AlertMessage = {
    text: "something happened",
    payload: { runId: "r1", connector: "hubspot", status: "complete", findings: [], suppressed: [] },
  };

  it("posts the text alongside the structured payload", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const channel = new WebhookChannel({
      url: "https://hooks.example.test/abc",
      fetch: (url, init) => {
        calls.push({ url, init });
        return Promise.resolve(new Response("ok", { status: 200 }));
      },
    });

    await channel.send(message);

    const sent = calls[0]?.init.body;
    expect(typeof sent).toBe("string");
    const body = JSON.parse(sent as string) as { text: string; runId: string };
    expect(body.text).toBe("something happened");
    expect(body.runId).toBe("r1");
  });

  it("refuses a url that is not http, rather than failing at send time", () => {
    expect(() => new WebhookChannel({ url: "file:///etc/passwd" })).toThrow(/must start with/);
  });

  it("does not put the webhook url in the error, because the url is a credential", async () => {
    const channel = new WebhookChannel({
      url: "https://hooks.example.test/T000/B000/secret-token",
      fetch: () => Promise.resolve(new Response("no", { status: 404 })),
    });

    const error = await channel.send(message).catch((e: unknown) => e);
    expect(String(error)).not.toContain("secret-token");
    expect(String(error)).toContain("404");
  });
});

describe("deliver", () => {
  it("reports a failing channel instead of failing the backup", async () => {
    const good = new CollectingChannel();
    const bad: { name: string; send: () => Promise<void> } = {
      name: "bad",
      send: () => Promise.reject(new Error("connection refused")),
    };

    const results = await deliver(
      {
        text: "x",
        payload: { runId: "r", connector: "c", status: "complete", findings: [], suppressed: [] },
      },
      [bad, good],
    );

    expect(results[0]).toEqual({ channel: "bad", ok: false, error: "connection refused" });
    expect(results[1]?.ok).toBe(true);
    // The working channel still got it, which is the point.
    expect(good.sent).toHaveLength(1);
  });
});
