/**
 * Structured logging for unattended runs.
 *
 * A run in cron or in a container has nobody reading its output at the time,
 * so the output has to be worth reading later: one JSON record per event,
 * shipped to wherever logs go.
 *
 * This is separate from what the commands print. `saas-backup backup` writes
 * lines for a person to read on stdout; the log is a second, machine-readable
 * stream on stderr, off unless asked for. Making one output serve both ends up
 * serving neither.
 *
 * Redaction is a backstop, not the plan. Credentials are not supposed to reach
 * a log line at all; this catches the case where one does, because a log line
 * is the most likely way for a secret to escape — logs get shipped,
 * aggregated and pasted into tickets.
 */
import { pino, type Logger } from "pino";

export interface LoggerOptions {
  /** Off by default: a person running a command does not want JSON. */
  enabled?: boolean;
  level?: "debug" | "info" | "warn" | "error";
  /** Defaults to stderr, leaving stdout for what the command prints. */
  destination?: NodeJS.WritableStream;
}

/**
 * Keys whose values are never logged, wherever they appear in a record.
 *
 * `url` is deliberately absent. Most URLs are useful and harmless, and the one
 * that is a credential — a webhook — is logged as `webhookUrl` so it can be
 * redacted without blinding every other record.
 */
export const REDACTED_KEYS = [
  "token",
  "accessToken",
  "apiKey",
  "authorization",
  "password",
  "secret",
  "secretAccessKey",
  "accessKeyId",
  "sessionToken",
  "webhookUrl",
  "identity",
  "privateKey",
  "*.token",
  "*.authorization",
  "*.secretAccessKey",
  "*.accessKeyId",
  "*.sessionToken",
  "*.webhookUrl",
  "headers.authorization",
];

export function createLogger(options: LoggerOptions = {}): Logger {
  if (options.enabled !== true) return pino({ level: "silent" });

  return pino(
    {
      level: options.level ?? "info",
      redact: { paths: REDACTED_KEYS, censor: "[redacted]" },
      // No pid or hostname: a backup tool should not put host details into a
      // log that may be shipped off the host.
      base: null,
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
    },
    options.destination ?? process.stderr,
  );
}

export type { Logger };
