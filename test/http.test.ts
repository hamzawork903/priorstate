import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  backoffDelay,
  DEFAULT_RETRY,
  HttpClient,
  HttpError,
  parseRetryAfter,
  QuotaExhaustedError,
  TokenBucket,
  type Clock,
  type FetchLike,
} from "../src/connectors/http.js";

/** A clock that jumps rather than waits, so a 60s backoff costs no test time. */
class FakeClock implements Clock {
  #t = 1_000_000;
  readonly slept: number[] = [];

  now(): number {
    return this.#t;
  }

  async sleep(ms: number): Promise<void> {
    this.slept.push(ms);
    this.#t += ms;
    await Promise.resolve();
  }

  advance(ms: number): void {
    this.#t += ms;
  }

  get total(): number {
    return this.slept.reduce((a, b) => a + b, 0);
  }
}

interface Scripted {
  status: number;
  body?: string;
  headers?: Record<string, string>;
  /** Throw instead of responding, standing in for a dropped connection. */
  throws?: boolean;
}

function scriptedFetch(script: Scripted[]): {
  fetch: FetchLike;
  calls: { url: string; init: RequestInit }[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  let i = 0;
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init });
    const step = script[Math.min(i, script.length - 1)];
    i += 1;
    if (!step) throw new Error("empty script");
    if (step.throws) return Promise.reject(new Error("socket hang up"));
    return Promise.resolve(
      // A 204 must be constructed with a null body, as the real one is.
      new Response(step.body === "" ? null : (step.body ?? "{}"), {
        status: step.status,
        headers: step.headers ?? {},
      }),
    );
  };
  return { fetch, calls };
}

describe("TokenBucket", () => {
  it("spends the burst immediately and then paces at the sustained rate", async () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket({ capacity: 3, perSecond: 2, clock });

    await bucket.take();
    await bucket.take();
    await bucket.take();
    expect(clock.slept).toEqual([]);

    await bucket.take();
    // One token at two per second is half a second.
    expect(clock.total).toBeGreaterThanOrEqual(500);
    expect(clock.total).toBeLessThan(600);
  });

  it("refills over time", async () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket({ capacity: 5, perSecond: 1, clock });

    await bucket.take();
    await bucket.take();
    expect(bucket.available()).toBeCloseTo(3, 5);

    clock.advance(2000);
    expect(bucket.available()).toBeCloseTo(5, 5);
  });

  it("never holds more than its capacity however long it idles", () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket({ capacity: 4, perSecond: 10, clock });
    clock.advance(86_400_000);
    expect(bucket.available()).toBe(4);
  });

  it("serves waiters in the order they asked", async () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket({ capacity: 1, perSecond: 100, clock });
    const order: number[] = [];

    await Promise.all(
      [1, 2, 3, 4, 5].map(async (n) => {
        await bucket.take();
        order.push(n);
      }),
    );

    expect(order).toEqual([1, 2, 3, 4, 5]);
  });

  it("pause empties the bucket for the whole backoff, not just one caller", async () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket({ capacity: 10, perSecond: 10, clock });

    await bucket.pause(2000);
    // After a 2s pause at 10/s the debt is 20 tokens, less the 2s that elapsed.
    expect(bucket.available()).toBeLessThanOrEqual(0);
  });

  it("rejects a nonsense configuration rather than quietly not limiting", () => {
    expect(() => new TokenBucket({ capacity: 0, perSecond: 1 })).toThrow(RangeError);
    expect(() => new TokenBucket({ capacity: 1, perSecond: 0 })).toThrow(RangeError);
  });

  it("holds the average rate over a long burst", async () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket({ capacity: 10, perSecond: 5, clock });
    const start = clock.now();

    for (let i = 0; i < 60; i += 1) await bucket.take();

    // 60 requests, 10 free from the burst, 50 paced at 5/s is about 10s.
    const elapsed = clock.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(9000);
    expect(elapsed).toBeLessThanOrEqual(11_000);
  });
});

describe("parseRetryAfter", () => {
  it("reads a count of seconds", () => {
    expect(parseRetryAfter("30", 0)).toBe(30_000);
    expect(parseRetryAfter("  0 ", 0)).toBe(0);
  });

  it("reads an HTTP date, relative to now", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:10 GMT", now)).toBe(10_000);
  });

  it("never returns a negative wait for a date already past", () => {
    const now = Date.parse("2026-01-01T00:01:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:00 GMT", now)).toBe(0);
  });

  it("returns null when the header is missing or unreadable", () => {
    expect(parseRetryAfter(null, 0)).toBeNull();
    expect(parseRetryAfter("", 0)).toBeNull();
    expect(parseRetryAfter("soon", 0)).toBeNull();
  });
});

describe("backoffDelay", () => {
  it("grows exponentially and stops at the cap", () => {
    const policy = { ...DEFAULT_RETRY, baseDelayMs: 100, maxDelayMs: 1000 };
    const full = () => 1;
    expect(backoffDelay(1, policy, full)).toBe(100);
    expect(backoffDelay(2, policy, full)).toBe(200);
    expect(backoffDelay(3, policy, full)).toBe(400);
    expect(backoffDelay(10, policy, full)).toBe(1000);
  });

  it("uses full jitter, so retries do not all land together", () => {
    const policy = { ...DEFAULT_RETRY, baseDelayMs: 100, maxDelayMs: 1000 };
    expect(backoffDelay(5, policy, () => 0)).toBe(0);
    const spread = new Set(
      Array.from({ length: 50 }, (_, i) => backoffDelay(5, policy, () => i / 50)),
    );
    expect(spread.size).toBeGreaterThan(10);
  });

  it("never exceeds the cap for any attempt or any random draw", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 40 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (attempt, r) => {
          const delay = backoffDelay(attempt, DEFAULT_RETRY, () => r);
          expect(delay).toBeGreaterThanOrEqual(0);
          expect(delay).toBeLessThanOrEqual(DEFAULT_RETRY.maxDelayMs);
        },
      ),
    );
  });
});

describe("HttpClient", () => {
  const base = { baseUrl: "https://api.example.test", random: () => 1 } as const;

  it("returns a parsed body on the first try", async () => {
    const { fetch, calls } = scriptedFetch([{ status: 200, body: '{"ok":true}' }]);
    const client = new HttpClient({ ...base, fetch, clock: new FakeClock() });

    await expect(client.json<{ ok: boolean }>("/v1/thing")).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.example.test/v1/thing");
  });

  it("retries a 500 and succeeds", async () => {
    const clock = new FakeClock();
    const { fetch, calls } = scriptedFetch([
      { status: 500 },
      { status: 503 },
      { status: 200, body: '{"ok":true}' },
    ]);
    const client = new HttpClient({ ...base, fetch, clock });

    await expect(client.json("/v1/thing")).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(3);
    expect(clock.slept).toEqual([500, 1000]);
  });

  it("does not retry a 400, because the request itself is wrong", async () => {
    const { fetch, calls } = scriptedFetch([{ status: 400, body: '{"message":"bad filter"}' }]);
    const client = new HttpClient({ ...base, fetch, clock: new FakeClock() });

    await expect(client.json("/v1/thing")).rejects.toBeInstanceOf(HttpError);
    expect(calls).toHaveLength(1);
  });

  it("marks 401 and 403 as auth failures so a run can stop with a clear message", async () => {
    const { fetch } = scriptedFetch([{ status: 403, body: "missing scope crm.objects.deals.read" }]);
    const client = new HttpClient({ ...base, fetch, clock: new FakeClock() });

    const error = await client.json("/v1/thing").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).isAuth).toBe(true);
    expect((error as HttpError).message).toContain("missing scope");
  });

  it("waits exactly as long as Retry-After asks, in place of its own backoff", async () => {
    const clock = new FakeClock();
    const { fetch } = scriptedFetch([
      { status: 429, headers: { "retry-after": "7" } },
      { status: 200, body: "{}" },
    ]);
    const client = new HttpClient({ ...base, fetch, clock });

    await client.json("/v1/thing");
    expect(clock.slept).toEqual([7000]);
  });

  it("falls back to jittered backoff when a 429 carries no Retry-After", async () => {
    const clock = new FakeClock();
    const { fetch } = scriptedFetch([{ status: 429 }, { status: 200, body: "{}" }]);
    const client = new HttpClient({ ...base, fetch, clock, retry: { baseDelayMs: 250 } });

    await client.json("/v1/thing");
    expect(clock.slept).toEqual([250]);
  });

  it("stops with QuotaExhaustedError rather than recording a partial read as done", async () => {
    const clock = new FakeClock();
    const { fetch, calls } = scriptedFetch([
      { status: 429, headers: { "retry-after": "1" }, body: "daily limit reached" },
    ]);
    const client = new HttpClient({ ...base, fetch, clock, retry: { maxAttempts: 3 } });

    const error = await client.json("/v1/thing").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QuotaExhaustedError);
    expect((error as QuotaExhaustedError).body).toContain("daily limit");
    expect(calls).toHaveLength(3);
  });

  it("gives up once one request has waited longer than the total budget", async () => {
    const clock = new FakeClock();
    const { fetch, calls } = scriptedFetch([{ status: 503, headers: { "retry-after": "600" } }]);
    const client = new HttpClient({
      ...base,
      fetch,
      clock,
      retry: { maxAttempts: 10, maxTotalWaitMs: 60_000 },
    });

    await expect(client.json("/v1/thing")).rejects.toBeInstanceOf(HttpError);
    // The first 600s wait already exceeds the budget, so there is no second try.
    expect(calls).toHaveLength(1);
    expect(clock.total).toBe(0);
  });

  it("retries a dropped connection", async () => {
    const clock = new FakeClock();
    const { fetch, calls } = scriptedFetch([
      { status: 0, throws: true },
      { status: 200, body: '{"ok":true}' },
    ]);
    const client = new HttpClient({ ...base, fetch, clock });

    await expect(client.json("/v1/thing")).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("surfaces a connection that never recovers, keeping the cause", async () => {
    const { fetch } = scriptedFetch([{ status: 0, throws: true }]);
    const client = new HttpClient({
      ...base,
      fetch,
      clock: new FakeClock(),
      retry: { maxAttempts: 2 },
    });

    const error = await client.json("/v1/thing").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("after 2 attempts");
    expect((error as { cause?: Error }).cause?.message).toBe("socket hang up");
  });

  it("returns an allowed status instead of throwing, for probing a deletion", async () => {
    const { fetch } = scriptedFetch([{ status: 404, body: '{"message":"gone"}' }]);
    const client = new HttpClient({ ...base, fetch, clock: new FakeClock() });

    const response = await client.raw("/v1/thing/1", { allow: [404] });
    expect(response.status).toBe(404);
  });

  it("builds a query string and drops absent values", async () => {
    const { fetch, calls } = scriptedFetch([{ status: 200, body: "{}" }]);
    const client = new HttpClient({ ...base, fetch, clock: new FakeClock() });

    await client.json("/v1/things", {
      query: { limit: 100, after: undefined, archived: true, since: null },
    });

    expect(calls[0]?.url).toBe("https://api.example.test/v1/things?limit=100&archived=true");
  });

  it("keeps the credential out of the error, which ends up in logs", async () => {
    const { fetch } = scriptedFetch([{ status: 500, body: "boom" }]);
    const client = new HttpClient({
      ...base,
      fetch,
      clock: new FakeClock(),
      headers: { authorization: "Bearer pat-na1-secret-value" },
      retry: { maxAttempts: 1 },
    });

    const error = await client.json("/v1/thing").catch((e: unknown) => e);
    expect(String(error)).not.toContain("secret-value");
    expect(JSON.stringify((error as HttpError).body)).not.toContain("secret-value");
  });

  it("sends the shared headers on every attempt", async () => {
    const { fetch, calls } = scriptedFetch([{ status: 500 }, { status: 200, body: "{}" }]);
    const client = new HttpClient({
      ...base,
      fetch,
      clock: new FakeClock(),
      headers: { authorization: "Bearer token" },
    });

    await client.json("/v1/thing");
    for (const call of calls) {
      expect((call.init.headers as Record<string, string>).authorization).toBe("Bearer token");
    }
  });

  it("serialises a JSON body and sets the content type", async () => {
    const { fetch, calls } = scriptedFetch([{ status: 200, body: "{}" }]);
    const client = new HttpClient({ ...base, fetch, clock: new FakeClock() });

    await client.json("/v1/search", { method: "POST", body: { limit: 100 } });

    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe('{"limit":100}');
    expect((calls[0]?.init.headers as Record<string, string>)["content-type"]).toBe(
      "application/json",
    );
  });

  it("paces its requests through the bucket it is given", async () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket({ capacity: 1, perSecond: 1, clock });
    const { fetch } = scriptedFetch([{ status: 200, body: "{}" }]);
    const client = new HttpClient({ ...base, fetch, clock, bucket });

    await client.json("/a");
    await client.json("/b");

    expect(clock.total).toBeGreaterThanOrEqual(1000);
  });

  it("a 429 pauses the bucket, so other paging backs off too", async () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket({ capacity: 100, perSecond: 100, clock });
    const { fetch } = scriptedFetch([
      { status: 429, headers: { "retry-after": "5" } },
      { status: 200, body: "{}" },
    ]);
    const client = new HttpClient({ ...base, fetch, clock, bucket });

    await client.json("/v1/thing");
    expect(bucket.available()).toBeLessThan(100);
  });

  it("accepts an absolute URL, for a cursor the vendor returns in full", async () => {
    const { fetch, calls } = scriptedFetch([{ status: 200, body: "{}" }]);
    const client = new HttpClient({ ...base, fetch, clock: new FakeClock() });

    await client.json("https://other.example.test/next?page=2");
    expect(calls[0]?.url).toBe("https://other.example.test/next?page=2");
  });

  it("returns undefined for an empty body rather than failing to parse it", async () => {
    const { fetch } = scriptedFetch([{ status: 204, body: "" }]);
    const client = new HttpClient({ ...base, fetch, clock: new FakeClock() });

    await expect(client.json("/v1/thing", { method: "DELETE" })).resolves.toBeUndefined();
  });
});
