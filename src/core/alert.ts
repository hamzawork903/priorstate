/**
 * Alerts: telling someone, once, without telling them too much.
 *
 * Two rules decide the shape of this file:
 *
 * 1. **No record contents leave the user's infrastructure.** An alert goes to
 *    Slack, or an SMTP relay, or whatever the webhook points at. Those are
 *    outside the boundary the store's encryption was set up to protect. So an
 *    alert carries counts, field names and record ids, and never a value.
 * 2. **One message per run.** A long incident must not page someone every
 *    hour. Findings are grouped, and a repeat of the same finding inside the
 *    suppression window is dropped with a note saying so.
 */
import type { Finding } from "./detect.js";

export interface AlertMessage {
  /** Plain text. Slack and Mattermost incoming webhooks render a `text` field. */
  text: string;
  /** The same information structured, for anything that parses rather than displays. */
  payload: {
    runId: string;
    connector: string;
    status: string;
    findings: Finding[];
    suppressed: string[];
  };
}

export interface AlertInput {
  runId: string;
  connector: string;
  status: string;
  findings: readonly Finding[];
  /** Keys of findings already alerted on inside the suppression window. */
  alreadySent?: readonly string[];
  /** Severities worth sending. Defaults to warning and above. */
  minSeverity?: Finding["severity"];
}

const RANK: Record<Finding["severity"], number> = { info: 0, warning: 1, critical: 2 };

/** A prefix a person can scan in a crowded channel. No emoji: not every client renders them. */
function label(severity: Finding["severity"]): string {
  switch (severity) {
    case "critical":
      return "[CRITICAL]";
    case "warning":
      return "[WARNING]";
    case "info":
      return "[info]";
  }
}

/**
 * A stable key for one finding, used to suppress repeats.
 *
 * Deliberately excludes the counts: an incident that grows from 600 to 900
 * deleted records is the same incident, and renotifying on every run would be
 * the noise this is meant to prevent.
 */
export function findingKey(finding: Finding): string {
  const field = typeof finding.evidence.field === "string" ? finding.evidence.field : "";
  return [finding.detector, finding.connector, finding.type ?? "", field].join("|");
}

/** Build one message for a run, or undefined when there is nothing worth sending. */
export function buildAlert(input: AlertInput): AlertMessage | undefined {
  const minimum = RANK[input.minSeverity ?? "warning"];
  const already = new Set(input.alreadySent ?? []);

  const worth = input.findings.filter((f) => RANK[f.severity] >= minimum);
  const fresh = worth.filter((f) => !already.has(findingKey(f)));
  const suppressed = worth.filter((f) => already.has(findingKey(f))).map(findingKey);

  if (fresh.length === 0) return undefined;

  const worst = fresh.reduce((a, b) => (RANK[b.severity] > RANK[a.severity] ? b : a));
  const lines: string[] = [];

  lines.push(
    `${label(worst.severity)} ${input.connector}: ${String(fresh.length)} finding${fresh.length === 1 ? "" : "s"} in run ${input.runId}`,
  );
  lines.push("");

  for (const finding of fresh) {
    lines.push(`• [${finding.severity}] ${finding.summary}`);
    if (finding.examples.length > 0) {
      lines.push(`  ids: ${finding.examples.slice(0, 10).join(", ")}`);
    }
  }

  if (suppressed.length > 0) {
    lines.push("");
    lines.push(
      `(${String(suppressed.length)} finding${suppressed.length === 1 ? "" : "s"} repeated from an earlier run, not repeated here)`,
    );
  }

  lines.push("");
  lines.push(`Full report: saas-backup show ${input.runId}`);
  lines.push("No field values are included. Read the stored versions for those.");

  return {
    text: lines.join("\n"),
    payload: {
      runId: input.runId,
      connector: input.connector,
      status: input.status,
      findings: fresh,
      suppressed,
    },
  };
}

export interface Channel {
  readonly name: string;
  send(message: AlertMessage): Promise<void>;
}

export interface WebhookOptions {
  url: string;
  /** Extra headers, for a service that needs a token. */
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

/**
 * A generic JSON webhook. The body carries `text`, which is what Slack and
 * Mattermost incoming webhooks display, alongside the structured payload for
 * anything that parses instead.
 */
export class WebhookChannel implements Channel {
  readonly name = "webhook";
  readonly #options: WebhookOptions;

  constructor(options: WebhookOptions) {
    if (!/^https?:\/\//.test(options.url)) {
      throw new Error("a webhook url must start with http:// or https://");
    }
    this.#options = options;
  }

  async send(message: AlertMessage): Promise<void> {
    const send = this.#options.fetch ?? ((url, init) => fetch(url, init));
    const response = await send(this.#options.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.#options.headers },
      body: JSON.stringify({ text: message.text, ...message.payload }),
      signal: AbortSignal.timeout(this.#options.timeoutMs ?? 10_000),
    });

    if (!response.ok) {
      // The URL is not included: a webhook URL is itself a credential.
      throw new Error(`the alert webhook returned ${String(response.status)}`);
    }
  }
}

/** Collects messages instead of sending them. Used by `--dry-run` and by tests. */
export class CollectingChannel implements Channel {
  readonly name = "collecting";
  readonly sent: AlertMessage[] = [];

  send(message: AlertMessage): Promise<void> {
    this.sent.push(message);
    return Promise.resolve();
  }
}

export interface DeliveryResult {
  channel: string;
  ok: boolean;
  error?: string;
}

/**
 * Send to every channel, and never let one failing channel hide the alert from
 * the others. Failures are returned, not thrown: an alert that cannot be
 * delivered must not also fail the backup that produced it.
 */
export async function deliver(
  message: AlertMessage,
  channels: readonly Channel[],
): Promise<DeliveryResult[]> {
  const results: DeliveryResult[] = [];
  for (const channel of channels) {
    try {
      await channel.send(message);
      results.push({ channel: channel.name, ok: true });
    } catch (error) {
      results.push({
        channel: channel.name,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}
