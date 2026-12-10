import { describe, expect, it } from "vitest";
import {
  BASELINE_MIN_RUNS,
  DEFAULT_THRESHOLDS,
  detect,
  type Finding,
  type RunSummary,
  type TypeSummary,
} from "../src/core/detect.js";
import type { FieldSummary } from "../src/core/diff.js";

const RUN_START = new Date("2026-07-01T02:00:00.000Z");

function field(over: Partial<FieldSummary> & { field: string }): FieldSummary {
  return {
    records: 0,
    emptied: 0,
    added: 0,
    removed: 0,
    topValueCount: 0,
    distinctValues: 0,
    valuesTruncated: false,
    ...over,
  };
}

function type(over: Partial<TypeSummary> & { type: string }): TypeSummary {
  return {
    created: 0,
    updated: 0,
    unchanged: 0,
    missing: 0,
    deleted: 0,
    totalBefore: 10_000,
    fields: [],
    actors: [],
    deletedIds: [],
    missingIds: [],
    changedIds: [],
    ...over,
  };
}

function run(over: Partial<RunSummary> = {}): RunSummary {
  return {
    runId: "2026-07-01T02-00-00Z",
    connector: "hubspot",
    startedAt: RUN_START,
    finishedAt: new Date(RUN_START.getTime() + 300_000),
    status: "complete",
    types: [],
    ...over,
  };
}

function find(findings: Finding[], detector: string): Finding | undefined {
  return findings.find((f) => f.detector === detector);
}

describe("mass deletion", () => {
  it("fires when a share of a type disappears", () => {
    const findings = detect({
      run: run({
        types: [
          type({
            type: "deals",
            totalBefore: 10_000,
            deleted: 600,
            deletedIds: Array.from({ length: 600 }, (_, i) => `d${String(i)}`),
          }),
        ],
      }),
    });

    const finding = find(findings, "mass-deletion");
    expect(finding).toBeDefined();
    expect(finding?.summary).toContain("600 of 10000 deals");
    expect(finding?.summary).toContain("6.0%");
    expect(finding?.evidence.share).toBe(0.06);
  });

  it("fires on a large count even in a huge dataset where the share is small", () => {
    const findings = detect({
      run: run({ types: [type({ type: "deals", totalBefore: 5_000_000, deleted: 300 })] }),
    });
    expect(find(findings, "mass-deletion")?.evidence.triggeredBy).toBe("count");
  });

  it("stays quiet for a handful of deletions, which is ordinary work", () => {
    const findings = detect({
      run: run({ types: [type({ type: "deals", totalBefore: 10_000, deleted: 3 })] }),
    });
    expect(find(findings, "mass-deletion")).toBeUndefined();
  });

  it("stays quiet when nothing was deleted at all", () => {
    const findings = detect({
      run: run({ types: [type({ type: "deals", updated: 5000 })] }),
    });
    expect(find(findings, "mass-deletion")).toBeUndefined();
  });

  it("reports confirmed deletions and missing records separately", () => {
    const findings = detect({
      run: run({ types: [type({ type: "deals", totalBefore: 1000, deleted: 100, missing: 150 })] }),
    });

    const finding = find(findings, "mass-deletion");
    expect(finding?.evidence.deleted).toBe(100);
    expect(finding?.evidence.missing).toBe(150);
    expect(finding?.summary).toContain("100 confirmed deleted, 150 no longer listed");
  });

  it("calls a quarter of a type disappearing critical", () => {
    const findings = detect({
      run: run({ types: [type({ type: "deals", totalBefore: 1000, deleted: 300 })] }),
    });
    expect(find(findings, "mass-deletion")?.severity).toBe("critical");
  });

  it("gives at most ten example ids, as a starting point rather than a dump", () => {
    const findings = detect({
      run: run({
        types: [
          type({
            type: "deals",
            totalBefore: 1000,
            deleted: 500,
            deletedIds: Array.from({ length: 500 }, (_, i) => `d${String(i)}`),
          }),
        ],
      }),
    });
    expect(find(findings, "mass-deletion")?.examples).toHaveLength(10);
  });
});

describe("bulk overwrite", () => {
  it("fires when one field was set to the same value on many records", () => {
    const findings = detect({
      run: run({
        types: [
          type({
            type: "deals",
            updated: 4200,
            totalBefore: 10_000,
            fields: [
              field({ field: "properties.amount", records: 4200, topValueCount: 4200, distinctValues: 1 }),
            ],
          }),
        ],
      }),
    });

    const finding = find(findings, "bulk-overwrite");
    expect(finding).toBeDefined();
    expect(finding?.summary).toContain("properties.amount");
    expect(finding?.summary).toContain("4200 deals");
    expect(finding?.severity).toBe("critical");
  });

  it("stays quiet when many records changed to many different values", () => {
    // Three hundred people editing three hundred deals. This is the case that
    // decides whether the tool is usable.
    const findings = detect({
      run: run({
        types: [
          type({
            type: "deals",
            updated: 3000,
            totalBefore: 10_000,
            fields: [
              field({
                field: "properties.dealname",
                records: 3000,
                topValueCount: 2,
                distinctValues: 2900,
              }),
            ],
          }),
        ],
      }),
    });
    expect(find(findings, "bulk-overwrite")).toBeUndefined();
  });

  it("stays quiet when one value dominates but only a few records changed", () => {
    const findings = detect({
      run: run({
        types: [
          type({
            type: "deals",
            totalBefore: 10_000,
            fields: [field({ field: "properties.stage", records: 12, topValueCount: 12 })],
          }),
        ],
      }),
    });
    expect(find(findings, "bulk-overwrite")).toBeUndefined();
  });

  it("fires on a field cleared across a type, which is the worst case", () => {
    const findings = detect({
      run: run({
        types: [
          type({
            type: "deals",
            totalBefore: 10_000,
            fields: [
              field({ field: "properties.amount", records: 900, emptied: 900, topValueCount: 900 }),
            ],
          }),
        ],
      }),
    });

    const finding = find(findings, "bulk-overwrite");
    expect(finding?.severity).toBe("critical");
    expect(finding?.summary).toContain("cleared");
  });

  it("never puts the overwritten value in the finding", () => {
    const findings = detect({
      run: run({
        types: [
          type({
            type: "contacts",
            totalBefore: 10_000,
            fields: [
              field({ field: "properties.email", records: 5000, topValueCount: 5000, distinctValues: 1 }),
            ],
          }),
        ],
      }),
    });

    const finding = find(findings, "bulk-overwrite");
    expect(finding?.evidence.valueShown).toBe(false);
    expect(Object.keys(finding?.evidence ?? {})).not.toContain("value");
  });

  it("respects a field allow list, for a score that is recalculated nightly", () => {
    const summary = type({
      type: "contacts",
      totalBefore: 10_000,
      fields: [field({ field: "properties.hs_lead_score", records: 9000, topValueCount: 9000 })],
    });

    expect(find(detect({ run: run({ types: [summary] }) }), "bulk-overwrite")).toBeDefined();
    expect(
      find(
        detect({ run: run({ types: [summary] }), allow: { fields: ["properties.hs_lead_score"] } }),
        "bulk-overwrite",
      ),
    ).toBeUndefined();
  });

  it("fires on a share of the type even when the count is below the fixed threshold", () => {
    const findings = detect({
      run: run({
        types: [
          type({
            type: "deals",
            totalBefore: 400,
            fields: [field({ field: "properties.owner", records: 80, topValueCount: 80 })],
          }),
        ],
      }),
    });
    expect(find(findings, "bulk-overwrite")).toBeDefined();
  });
});

describe("unusual volume", () => {
  function history(counts: number[]): RunSummary[] {
    return counts.map((changed, i) =>
      run({
        runId: `old-${String(i)}`,
        startedAt: new Date(RUN_START.getTime() - (i + 1) * 24 * 60 * 60 * 1000),
        finishedAt: new Date(RUN_START.getTime() - (i + 1) * 24 * 60 * 60 * 1000 + 300_000),
        types: [type({ type: "contacts", updated: changed })],
      }),
    );
  }

  it("fires when a run is far above the usual volume", () => {
    const findings = detect({
      run: run({ types: [type({ type: "contacts", updated: 31_000 })] }),
      history: history([2000, 1900, 2100, 2000, 2200]),
    });

    const finding = find(findings, "unusual-volume");
    expect(finding).toBeDefined();
    expect(finding?.summary).toContain("31000 contacts changed");
    expect(finding?.usedBaseline).toBe(true);
  });

  it("says nothing at all until there is enough history to compare against", () => {
    const findings = detect({
      run: run({ types: [type({ type: "contacts", updated: 31_000 })] }),
      history: history([2000, 1900]).slice(0, BASELINE_MIN_RUNS - 1),
    });
    expect(find(findings, "unusual-volume")).toBeUndefined();
  });

  it("uses the median, so one past incident does not hide the next one", () => {
    // A single 100,000-change run in the history would drag a mean up far
    // enough to mask this run. The median ignores it.
    const findings = detect({
      run: run({ types: [type({ type: "contacts", updated: 31_000 })] }),
      history: history([2000, 2000, 100_000, 2000, 2000]),
    });
    expect(find(findings, "unusual-volume")).toBeDefined();
  });

  it("ignores runs older than the baseline window", () => {
    const old = history([2000, 2000, 2000, 2000]).map((h) =>
      run({ ...h, startedAt: new Date(RUN_START.getTime() - 200 * 24 * 60 * 60 * 1000) }),
    );
    const findings = detect({
      run: run({ types: [type({ type: "contacts", updated: 31_000 })] }),
      history: old,
    });
    expect(find(findings, "unusual-volume")).toBeUndefined();
  });

  it("ignores incomplete runs, which would make the usual look smaller than it is", () => {
    const partial = history([2000, 2000, 2000, 2000, 2000]).map((h) =>
      run({ ...h, status: "incomplete" }),
    );
    const findings = detect({
      run: run({ types: [type({ type: "contacts", updated: 31_000 })] }),
      history: partial,
    });
    expect(find(findings, "unusual-volume")).toBeUndefined();
  });

  it("stays quiet for a busy but ordinary run", () => {
    const findings = detect({
      run: run({ types: [type({ type: "contacts", updated: 4000 })] }),
      history: history([2000, 1900, 2100, 2000, 2200]),
    });
    expect(find(findings, "unusual-volume")).toBeUndefined();
  });

  it("says nothing about a small number of changes, however large the multiple", () => {
    // Five times a quiet day is still a quiet day. Without a floor, a Sunday
    // baseline of two changes makes twelve of them an incident, and a
    // detector that cries wolf on twelve records gets muted.
    const findings = detect({
      run: run({ types: [type({ type: "contacts", updated: 40 })] }),
      history: history([2, 2, 2, 2, 2]),
    });
    expect(find(findings, "unusual-volume")).toBeUndefined();
  });

  /** Runs on the same weekday as the run under test, one week apart. */
  function weeklyHistory(counts: number[], offsetDays = 0): RunSummary[] {
    const week = 7 * 24 * 60 * 60 * 1000;
    return counts.map((changed, i) => {
      const at = new Date(RUN_START.getTime() - (i + 1) * week - offsetDays * 24 * 60 * 60 * 1000);
      return run({
        runId: `weekly-${String(offsetDays)}-${String(i)}`,
        startedAt: at,
        finishedAt: new Date(at.getTime() + 300_000),
        types: [type({ type: "contacts", updated: changed })],
      });
    });
  }

  it("compares a Wednesday against other Wednesdays", () => {
    // Every Wednesday is a big import day; every other day is quiet. Against
    // an all-days median this ordinary Wednesday looks like an incident.
    const findings = detect({
      run: run({ types: [type({ type: "contacts", updated: 3000 })] }),
      history: [
        ...weeklyHistory([3000, 3100, 2900]),
        ...weeklyHistory([100, 110, 90], 1),
        ...weeklyHistory([100, 110, 90], 2),
      ],
    });

    expect(find(findings, "unusual-volume")).toBeUndefined();
  });

  it("still catches a real spike on a quiet weekday", () => {
    const findings = detect({
      run: run({ types: [type({ type: "contacts", updated: 3000 })] }),
      history: [
        ...weeklyHistory([100, 110, 90]),
        ...weeklyHistory([3000, 3100, 2900], 1),
      ],
    });

    const finding = find(findings, "unusual-volume");
    expect(finding).toBeDefined();
    expect(finding?.evidence.baseline).toBe("same weekday");
    expect(finding?.summary).toContain("Wednesday runs");
  });

  it("falls back to all runs when there are too few of the same weekday", () => {
    const findings = detect({
      run: run({ types: [type({ type: "contacts", updated: 31_000 })] }),
      history: history([2000, 1900, 2100, 2000, 2200]),
    });

    const finding = find(findings, "unusual-volume");
    expect(finding?.evidence.baseline).toBe("all runs");
  });
});

describe("actor spike", () => {
  it("fires when one actor made nearly all the changes", () => {
    const findings = detect({
      run: run({
        types: [
          type({
            type: "deals",
            actors: [
              { actor: "integration:9", label: "Sync Bot", source: "API", changes: 4750 },
              { actor: "userId:3", changes: 250 },
            ],
          }),
        ],
      }),
    });

    const finding = find(findings, "actor-spike");
    expect(finding?.summary).toContain("Sync Bot");
    expect(finding?.summary).toContain("95%");
  });

  it("says so when the share is a share of a sample, not of the whole run", () => {
    const actors = [
      { actor: "integration:9", label: "Sync Bot", changes: 190 },
      { actor: "userId:3", changes: 10 },
    ];

    const sampled = find(
      detect({
        run: run({ types: [type({ type: "deals", updated: 5000, actors, actorsSampled: true })] }),
      }),
      "actor-spike",
    );
    expect(sampled?.summary).toContain("sampled from this run (5000 changed in all)");
    expect(sampled?.evidence.sampled).toBe(true);

    const whole = find(
      detect({ run: run({ types: [type({ type: "deals", updated: 200, actors })] }) }),
      "actor-spike",
    );
    expect(whole?.summary).toContain("of the 200 deals changes in this run.");
    expect(whole?.evidence.sampled).toBeUndefined();
  });

  it("stays quiet for an actor the operator has listed as a known bulk actor", () => {
    const summary = type({
      type: "deals",
      actors: [{ actor: "integration:9", label: "Sync Bot", changes: 4750 }, { actor: "u", changes: 250 }],
    });

    expect(find(detect({ run: run({ types: [summary] }) }), "actor-spike")).toBeDefined();
    expect(
      find(detect({ run: run({ types: [summary] }), allow: { actors: ["integration:9"] } }), "actor-spike"),
    ).toBeUndefined();
  });

  it("stays quiet when the run was small, where one actor means nothing", () => {
    const findings = detect({
      run: run({ types: [type({ type: "deals", actors: [{ actor: "u", changes: 20 }] })] }),
    });
    expect(find(findings, "actor-spike")).toBeUndefined();
  });

  it("stays quiet when the work was spread across people", () => {
    const findings = detect({
      run: run({
        types: [
          type({
            type: "deals",
            actors: Array.from({ length: 10 }, (_, i) => ({ actor: `u${String(i)}`, changes: 100 })),
          }),
        ],
      }),
    });
    expect(find(findings, "actor-spike")).toBeUndefined();
  });

  it("is only ever informational, because a nightly sync looks exactly like this", () => {
    const findings = detect({
      run: run({
        types: [type({ type: "deals", actors: [{ actor: "bot", changes: 10_000 }] })],
      }),
    });
    expect(find(findings, "actor-spike")?.severity).toBe("info");
  });
});

describe("run health", () => {
  it("calls a failed run critical", () => {
    const findings = detect({ run: run({ status: "failed" }) });
    const finding = find(findings, "run-health");
    expect(finding?.severity).toBe("critical");
    expect(finding?.summary).toContain("can be relied on as a backup");
  });

  it("warns on an incomplete run without calling it a failure", () => {
    const finding = find(detect({ run: run({ status: "incomplete" }) }), "run-health");
    expect(finding?.severity).toBe("warning");
    expect(finding?.summary).toContain("only part of the data");
  });

  it("says nothing about a healthy run that happened on time", () => {
    const yesterday = run({
      runId: "yesterday",
      finishedAt: new Date(RUN_START.getTime() - 23 * 60 * 60 * 1000),
    });
    expect(find(detect({ run: run(), history: [yesterday] }), "run-health")).toBeUndefined();
  });

  it("notices that no run completed for longer than expected", () => {
    const stale = run({
      runId: "last-good",
      finishedAt: new Date(RUN_START.getTime() - 26 * 60 * 60 * 1000),
    });

    const finding = find(detect({ run: run(), history: [stale] }), "run-health");
    expect(finding?.summary).toContain("26 hours");
    expect(finding?.evidence.lastCompleteRunId).toBe("last-good");
  });

  it("escalates a long silence, which is how a quietly broken backup looks", () => {
    const stale = run({
      runId: "last-good",
      finishedAt: new Date(RUN_START.getTime() - 10 * 24 * 60 * 60 * 1000),
    });
    expect(find(detect({ run: run(), history: [stale] }), "run-health")?.severity).toBe("critical");
  });

  it("skips over failed runs when looking for the last good one", () => {
    const findings = detect({
      run: run(),
      history: [
        run({ runId: "f1", status: "failed", finishedAt: new Date(RUN_START.getTime() - 3600_000) }),
        run({
          runId: "last-good",
          finishedAt: new Date(RUN_START.getTime() - 30 * 60 * 60 * 1000),
        }),
      ],
    });
    expect(find(findings, "run-health")?.evidence.lastCompleteRunId).toBe("last-good");
  });
});

describe("detect, overall", () => {
  it("puts the most severe finding first", () => {
    const findings = detect({
      run: run({
        status: "incomplete",
        types: [type({ type: "deals", totalBefore: 1000, deleted: 400 })],
      }),
    });

    expect(findings[0]?.severity).toBe("critical");
    expect(findings.map((f) => f.severity)).toEqual([...findings.map((f) => f.severity)].sort());
  });

  it("skips a type the operator excluded entirely", () => {
    const findings = detect({
      run: run({ types: [type({ type: "deals", totalBefore: 1000, deleted: 900 })] }),
      allow: { types: ["deals"] },
    });
    expect(findings).toEqual([]);
  });

  it("says nothing about a quiet, healthy run", () => {
    const findings = detect({
      run: run({ types: [type({ type: "deals", updated: 12, created: 3, unchanged: 9000 })] }),
    });
    expect(findings).toEqual([]);
  });

  it("lets every threshold be overridden", () => {
    const summary = type({ type: "deals", totalBefore: 10_000, deleted: 50 });
    expect(find(detect({ run: run({ types: [summary] }) }), "mass-deletion")).toBeUndefined();
    expect(
      find(
        detect({ run: run({ types: [summary] }), thresholds: { massDeletionCount: 10 } }),
        "mass-deletion",
      ),
    ).toBeDefined();
  });

  it("carries defaults that are conservative rather than eager", () => {
    // A tool that fires on 1% of a type would be muted within a week.
    expect(DEFAULT_THRESHOLDS.massDeletionShare).toBeGreaterThanOrEqual(0.05);
    expect(DEFAULT_THRESHOLDS.bulkOverwriteConcentration).toBeGreaterThanOrEqual(0.8);
  });
});
