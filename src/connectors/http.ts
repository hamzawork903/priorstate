/**
 * The HTTP layer every connector shares: a token bucket, retries with jitter,
 * and a clean stop when a vendor quota runs out.
 *
 * Built on the runtime's `fetch`. No vendor SDK: an SDK would decide retry and
 * rate-limit behaviour for us, and those decisions are the difference between a
 * backup that finishes and one that gets the account throttled.
 */

/** Time, injectable so tests do not wait in real seconds. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
};

/**
 * A token bucket: `perSecond` sustained, `capacity` in a burst.
 *
 * Requests are served strictly in the order they called `take`, so one type's
 * paging cannot starve another's behind it.
 */
export class TokenBucket {
  readonly #capacity: number;
  readonly #perSecond: number;
  readonly #clock: Clock;
  #tokens: number;
  #last: number;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: { capacity: number; perSecond: number; clock?: Clock }) {
    if (options.capacity <= 0) throw new RangeError("capacity must be positive");
    if (options.perSecond <= 0) throw new RangeError("perSecond must be positive");
    this.#capacity = options.capacity;
    this.#perSecond = options.perSecond;
    this.#clock = options.clock ?? systemClock;
    this.#tokens = options.capacity;
    this.#last = this.#clock.now();
  }

  /** Wait until a token is free, then spend it. */
  take(): Promise<void> {
    const next = this.#queue.then(() => this.#takeOne());
    // The queue must not reject, or every later caller inherits the failure.
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Tokens available right now, for tests and for reporting. */
  available(): number {
    this.#refill();
    return this.#tokens;
  }

  /**
   * Spend every token and hold the bucket empty for `ms`. Used when a vendor
   * says to back off: the pause has to apply to all in-flight paging, not just
   * the one request that was told.
   */
  async pause(ms: number): Promise<void> {
    if (ms <= 0) return;
    this.#refill();
    this.#tokens = -(ms / 1000) * this.#perSecond;
    await this.#clock.sleep(ms);
  }

  async #takeOne(): Promise<void> {
    for (;;) {
      this.#refill();
      if (this.#tokens >= 1) {
        this.#tokens -= 1;
        return;
      }
      const needed = 1 - this.#tokens;
      await this.#clock.sleep(Math.max(1, Math.ceil((needed / this.#perSecond) * 1000)));
    }
  }

  #refill(): void {
    const now = this.#clock.now();
    const elapsed = Math.max(0, now - this.#last);
    this.#last = now;
    this.#tokens = Math.min(this.#capacity, this.#tokens + (elapsed / 1000) * this.#perSecond);
  }
}

/** A response the vendor returned that we are not going to retry. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly url: string,
    readonly body: string,
  ) {
    super(`${method} ${url} failed: ${String(status)} ${body.slice(0, 500)}`);
    this.name = "HttpError";
  }

  /** True when the credential is wrong or lacks the scope, which no retry fixes. */
  get isAuth(): boolean {
    return this.status === 401 || this.status === 403;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }
}

/**
 * The vendor is still rate-limiting after every retry, or has said a longer
 * quota is spent. The run stops, records its cursor and reports "incomplete",
 * rather than recording partial data as complete.
 */
export class QuotaExhaustedError extends Error {
  constructor(
    readonly url: string,
    readonly retryAfterMs: number | null,
    readonly body: string,
  ) {
    super(
      retryAfterMs === null
        ? `rate limited by ${url} after every retry`
        : `rate limited by ${url}; the vendor asks for ${String(Math.round(retryAfterMs / 1000))}s`,
    );
    this.name = "QuotaExhaustedError";
  }
}

export interface RetryPolicy {
  /** Total tries, the first included. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Give up once a single request has waited this long in total. */
  maxTotalWaitMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 6,
  baseDelayMs: 500,
  maxDelayMs: 60_000,
  maxTotalWaitMs: 300_000,
};

/** Statuses worth trying again. A 400 or 404 is not: the request itself is wrong. */
const RETRYABLE = new Set([408, 423, 425, 429, 500, 502, 503, 504, 507, 509]);

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface HttpClientOptions {
  /** Prefix for relative paths, such as "https://api.hubapi.com". */
  baseUrl: string;
  /** Sent on every request. Auth belongs here and is never logged. */
  headers?: Record<string, string>;
  bucket?: TokenBucket;
  retry?: Partial<RetryPolicy>;
  clock?: Clock;
  fetch?: FetchLike;
  /** Injectable so a test can pin the jitter. */
  random?: () => number;
  /** Abort one attempt after this long. */
  timeoutMs?: number;
  /** Called after every attempt, for rate-limit headers and logging. */
  onResponse?: (info: ResponseInfo) => void;
}

export interface ResponseInfo {
  method: string;
  url: string;
  status: number;
  attempt: number;
  elapsedMs: number;
  headers: Headers;
}

export interface RequestOptions {
  method?: string;
  /** Appended to the path. Undefined and null values are dropped. */
  query?: Record<string, string | number | boolean | undefined | null>;
  /** Sent as JSON. */
  body?: unknown;
  headers?: Record<string, string>;
  /** Statuses to return rather than throw, such as 404 when probing for a deletion. */
  allow?: readonly number[];
}

export interface RawResponse {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
}

/**
 * Parses `Retry-After`, which is either a number of seconds or an HTTP date.
 * Returns null when the header is absent or unreadable.
 */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - nowMs);
}

/**
 * How long to wait before attempt `attempt` (1 for the first retry).
 *
 * Full jitter: a delay anywhere in [0, cap]. Retrying every caller at the same
 * backed-off moment is what turns one 429 into a thundering herd.
 */
export function backoffDelay(
  attempt: number,
  policy: RetryPolicy,
  random: () => number,
): number {
  const cap = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return Math.round(random() * cap);
}

export class HttpClient {
  readonly #baseUrl: string;
  readonly #headers: Record<string, string>;
  readonly #bucket: TokenBucket | undefined;
  readonly #retry: RetryPolicy;
  readonly #clock: Clock;
  readonly #fetch: FetchLike;
  readonly #random: () => number;
  readonly #timeoutMs: number;
  readonly #onResponse: ((info: ResponseInfo) => void) | undefined;

  constructor(options: HttpClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#headers = { ...options.headers };
    this.#bucket = options.bucket;
    this.#retry = { ...DEFAULT_RETRY, ...options.retry };
    this.#clock = options.clock ?? systemClock;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#random = options.random ?? Math.random;
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#onResponse = options.onResponse;
  }

  /** A request whose body is JSON. Throws `HttpError` unless the status is allowed. */
  async json<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.raw(path, options);
    if (response.bytes.length === 0) return undefined as T;
    return JSON.parse(new TextDecoder().decode(response.bytes)) as T;
  }

  /** A request whose body is returned unparsed, for attachments. */
  async raw(path: string, options: RequestOptions = {}): Promise<RawResponse> {
    const method = options.method ?? "GET";
    const url = this.#url(path, options.query);
    const allow = new Set(options.allow ?? []);

    const init: RequestInit = {
      method,
      headers: {
        accept: "application/json",
        ...this.#headers,
        ...options.headers,
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    };

    let waited = 0;
    let lastBody = "";
    let lastStatus = 0;
    let lastRetryAfter: number | null = null;

    for (let attempt = 1; attempt <= this.#retry.maxAttempts; attempt += 1) {
      if (this.#bucket) await this.#bucket.take();

      const started = this.#clock.now();
      let response: Response;
      try {
        response = await this.#fetch(url, {
          ...init,
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
      } catch (cause) {
        // A dropped connection or a timeout. Worth retrying; a bad request is not.
        if (attempt >= this.#retry.maxAttempts) {
          throw new Error(`${method} ${url} failed after ${String(attempt)} attempts`, { cause });
        }
        waited += await this.#pause(backoffDelay(attempt, this.#retry, this.#random));
        if (waited > this.#retry.maxTotalWaitMs) {
          throw new Error(`${method} ${url} kept failing for ${String(waited)}ms`, { cause });
        }
        continue;
      }

      const bytes = new Uint8Array(await response.arrayBuffer());
      this.#onResponse?.({
        method,
        url,
        status: response.status,
        attempt,
        elapsedMs: this.#clock.now() - started,
        headers: response.headers,
      });

      if (response.ok || allow.has(response.status)) {
        return { status: response.status, headers: response.headers, bytes };
      }

      lastStatus = response.status;
      lastBody = new TextDecoder().decode(bytes);

      if (!RETRYABLE.has(response.status) || attempt >= this.#retry.maxAttempts) break;

      const retryAfter = parseRetryAfter(response.headers.get("retry-after"), this.#clock.now());
      lastRetryAfter = retryAfter;
      const delay = retryAfter ?? backoffDelay(attempt, this.#retry, this.#random);

      if (waited + delay > this.#retry.maxTotalWaitMs) break;

      // A 429 pauses the whole bucket: every other in-flight request is hitting
      // the same limit, and retrying them individually only deepens it.
      if (response.status === 429 && this.#bucket) {
        await this.#bucket.pause(delay);
        waited += delay;
      } else {
        waited += await this.#pause(delay);
      }
    }

    if (lastStatus === 429) {
      throw new QuotaExhaustedError(url, lastRetryAfter, lastBody);
    }
    throw new HttpError(lastStatus, method, url, lastBody);
  }

  async #pause(ms: number): Promise<number> {
    if (ms > 0) await this.#clock.sleep(ms);
    return ms;
  }

  #url(path: string, query: RequestOptions["query"]): string {
    const base = path.startsWith("http") ? path : `${this.#baseUrl}/${path.replace(/^\/+/, "")}`;
    if (!query) return base;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      params.set(key, String(value));
    }
    const encoded = params.toString();
    return encoded === "" ? base : `${base}${base.includes("?") ? "&" : "?"}${encoded}`;
  }
}
