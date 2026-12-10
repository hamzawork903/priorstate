import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger, REDACTED_KEYS } from "../src/log.js";

/** Collects written lines so a test can read what the logger emitted. */
function sink(): Writable & { lines: () => string[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });
  return Object.assign(stream, {
    lines: () =>
      chunks
        .join("")
        .split("\n")
        .filter((line) => line !== ""),
  });
}

describe("createLogger", () => {
  it("writes nothing unless logging was asked for", () => {
    const destination = sink();
    const log = createLogger({ destination });
    log.info({ a: 1 }, "hello");
    expect(destination.lines()).toEqual([]);
  });

  it("writes one JSON record per event", () => {
    const destination = sink();
    const log = createLogger({ enabled: true, destination });

    log.info({ runId: "r1", status: "complete" }, "run finished");

    const record = JSON.parse(destination.lines()[0] ?? "{}") as Record<string, unknown>;
    expect(record.msg).toBe("run finished");
    expect(record.runId).toBe("r1");
    expect(record.level).toBe("info");
    expect(typeof record.time).toBe("string");
  });

  it("redacts a credential that reaches a log line", () => {
    const destination = sink();
    const log = createLogger({ enabled: true, destination });

    log.info(
      {
        token: "pat-na1-real-secret",
        secretAccessKey: "aws-secret-value",
        webhookUrl: "https://hooks.slack.com/services/T0/B0/zzz",
        connector: { token: "nested-secret" },
      },
      "configured",
    );

    const line = destination.lines()[0] ?? "";
    expect(line).not.toContain("pat-na1-real-secret");
    expect(line).not.toContain("aws-secret-value");
    expect(line).not.toContain("hooks.slack.com");
    expect(line).not.toContain("nested-secret");
    expect(line).toContain("[redacted]");
  });

  it("does not redact an ordinary url, which would blind every other record", () => {
    const destination = sink();
    const log = createLogger({ enabled: true, destination });

    log.info({ url: "https://api.hubapi.com/crm/v3/objects/deals" }, "request");
    expect(destination.lines()[0]).toContain("api.hubapi.com");
  });

  it("keeps host details out, since logs get shipped off the host", () => {
    const destination = sink();
    const log = createLogger({ enabled: true, destination });

    log.info({ a: 1 }, "hello");

    const record = JSON.parse(destination.lines()[0] ?? "{}") as Record<string, unknown>;
    expect(record.pid).toBeUndefined();
    expect(record.hostname).toBeUndefined();
  });

  it("covers every key the config treats as a secret", () => {
    // If a new secret-bearing field is added to the config, it should be
    // redacted here too. This asserts the obvious ones are not forgotten.
    for (const key of ["token", "secretAccessKey", "accessKeyId", "sessionToken", "webhookUrl"]) {
      expect(REDACTED_KEYS).toContain(key);
    }
  });
});
