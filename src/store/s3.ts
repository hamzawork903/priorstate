/**
 * An S3-compatible bucket as a store backend.
 *
 * Works against AWS S3 and against anything that speaks the same API, such as
 * MinIO, Garage, Ceph, Backblaze B2's S3 endpoint or Cloudflare R2. Those are
 * the interesting targets: a backup you keep in the same account as the thing
 * you are backing up is not much of a backup.
 *
 * One capability is not optional. `putIfAbsent` is how the run lock works, and
 * it needs a conditional write (`If-None-Match: *`). A bucket that quietly
 * ignores the condition would let two runs believe they both hold the lock, so
 * a store that cannot do it is refused at open time rather than discovered
 * during an incident.
 */
import { NotFoundError, type Backend } from "./backend.js";
import { signRequest, type Credentials } from "./sigv4.js";

export interface S3Options {
  bucket: string;
  region: string;
  credentials: Credentials;
  /** For a non-AWS endpoint, such as `https://s3.eu-central-1.wasabisys.com`. */
  endpoint?: string;
  /** Keys are placed under this prefix, so one bucket can hold several stores. */
  prefix?: string;
  /** Path-style addressing (`host/bucket/key`). Required by most non-AWS endpoints. */
  forcePathStyle?: boolean;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => Date;
  /** Attempts per request, for transient 5xx and 429. */
  maxAttempts?: number;
  /** Sleep between attempts. Injected so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

export class S3Backend implements Backend {
  readonly #options: S3Options;
  readonly #prefix: string;
  readonly #fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly #now: () => Date;
  readonly #maxAttempts: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: S3Options) {
    if (options.bucket.trim() === "") throw new Error("an S3 bucket name is required");
    this.#options = options;
    this.#prefix = normalisePrefix(options.prefix);
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#now = options.now ?? (() => new Date());
    this.#maxAttempts = options.maxAttempts ?? 4;
    this.#sleep =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }));
  }

  /** Never includes the access key: this string goes into logs and reports. */
  get description(): string {
    const base = this.#options.endpoint ?? "s3";
    return `${base}/${this.#options.bucket}${this.#prefix === "" ? "" : `/${this.#prefix}`}`;
  }

  async get(path: string): Promise<Uint8Array> {
    const response = await this.#send("GET", this.#key(path), { allow: [404] });
    if (response.status === 404) throw new NotFoundError(path);
    return new Uint8Array(await response.arrayBuffer());
  }

  async put(path: string, bytes: Uint8Array): Promise<void> {
    await this.#send("PUT", this.#key(path), { body: bytes });
  }

  async putIfAbsent(path: string, bytes: Uint8Array): Promise<boolean> {
    const response = await this.#send("PUT", this.#key(path), {
      body: bytes,
      // S3 returns 412 when the object already exists.
      headers: { "if-none-match": "*" },
      allow: [412, 501],
    });

    if (response.status === 412) return false;

    if (response.status === 501) {
      throw new Error(
        `${this.description} does not support conditional writes (If-None-Match). ` +
          "The run lock needs them: without one, two runs could write to this store at " +
          "the same time. Use a bucket that supports them, or a local directory.",
      );
    }

    return true;
  }

  async has(path: string): Promise<boolean> {
    const response = await this.#send("HEAD", this.#key(path), { allow: [404] });
    return response.status !== 404;
  }

  async *list(prefix: string): AsyncIterable<string> {
    for await (const page of this.#listPages(this.#key(prefix), undefined)) {
      for (const key of page.keys) yield this.#unkey(key);
    }
  }

  async *listChildren(prefix: string): AsyncIterable<string> {
    const full = this.#key(prefix);
    const base = full === "" ? "" : `${full.replace(/\/+$/, "")}/`;

    const seen = new Set<string>();
    for await (const page of this.#listPages(base, "/")) {
      // A child is either a common prefix (a "directory") or an object sitting
      // directly under this one.
      for (const common of page.commonPrefixes) {
        const name = common.slice(base.length).replace(/\/+$/, "");
        if (name !== "" && !seen.has(name)) {
          seen.add(name);
          yield name;
        }
      }
      for (const key of page.keys) {
        const name = key.slice(base.length);
        if (name !== "" && !name.includes("/") && !seen.has(name)) {
          seen.add(name);
          yield name;
        }
      }
    }
  }

  async delete(path: string): Promise<void> {
    // S3 returns 204 whether or not the object was there, which matches the
    // contract: deleting something absent is not an error.
    await this.#send("DELETE", this.#key(path), { allow: [404] });
  }

  /**
   * Check that the bucket is reachable and that conditional writes work.
   *
   * Run once at open time. Finding out mid-incident that the lock never worked
   * is the failure this prevents.
   */
  async checkCapabilities(): Promise<void> {
    const probe = `${this.#prefix === "" ? "" : `${this.#prefix}/`}.saas-backup-probe`;
    const bytes = new TextEncoder().encode("probe");

    const first = await this.#send("PUT", probe, {
      body: bytes,
      headers: { "if-none-match": "*" },
      allow: [412, 501],
    });
    if (first.status === 501) {
      throw new Error(
        `${this.description} does not support conditional writes (If-None-Match), ` +
          "which the run lock needs.",
      );
    }

    const second = await this.#send("PUT", probe, {
      body: bytes,
      headers: { "if-none-match": "*" },
      allow: [412, 501],
    });
    if (second.status !== 412) {
      throw new Error(
        `${this.description} accepted a conditional write over an object that already ` +
          "exists. Two runs could hold the lock at once, so this store cannot be used safely.",
      );
    }

    await this.#send("DELETE", probe, { allow: [404] });
  }

  // ---- internals -------------------------------------------------------

  #key(path: string): string {
    const clean = path.replace(/^\/+/, "");
    return this.#prefix === "" ? clean : `${this.#prefix}/${clean}`;
  }

  #unkey(key: string): string {
    return this.#prefix === "" ? key : key.slice(this.#prefix.length + 1);
  }

  #url(key: string, query?: Record<string, string>): string {
    const { bucket, region, endpoint, forcePathStyle } = this.#options;

    const base =
      endpoint === undefined
        ? forcePathStyle === true
          ? `https://s3.${region}.amazonaws.com/${bucket}`
          : `https://${bucket}.s3.${region}.amazonaws.com`
        : forcePathStyle === false
          ? withSubdomain(endpoint, bucket)
          : `${endpoint.replace(/\/+$/, "")}/${bucket}`;

    const path = key
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");

    const url = new URL(`${base}/${path}`);
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
    return url.toString();
  }

  async #send(
    method: string,
    key: string,
    options: {
      body?: Uint8Array;
      headers?: Record<string, string>;
      query?: Record<string, string>;
      allow?: readonly number[];
    } = {},
  ): Promise<Response> {
    const url = this.#url(key, options.query);
    const allow = new Set(options.allow ?? []);

    let lastStatus = 0;
    let lastBody = "";

    for (let attempt = 1; attempt <= this.#maxAttempts; attempt += 1) {
      // Signed afresh on every attempt: the signature covers the timestamp,
      // and a retried request carrying the first attempt's signature fails.
      const headers = signRequest(
        {
          method,
          url,
          headers: { ...options.headers },
          ...(options.body === undefined ? {} : { body: options.body }),
        },
        {
          credentials: this.#options.credentials,
          region: this.#options.region,
          now: this.#now(),
        },
      );

      const response = await this.#fetch(url, {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: options.body }),
      });

      if (response.ok || allow.has(response.status)) return response;

      lastStatus = response.status;
      lastBody = await response.text();

      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt === this.#maxAttempts) break;

      await this.#sleep(100 * 2 ** (attempt - 1));
    }

    // The URL is included because it holds no credential: SigV4 puts the
    // signature in a header, not the query string, for the requests made here.
    throw new S3Error(lastStatus, method, url, lastBody);
  }

  async *#listPages(
    prefix: string,
    delimiter: string | undefined,
  ): AsyncIterable<{ keys: string[]; commonPrefixes: string[] }> {
    let token: string | undefined;

    do {
      const query: Record<string, string> = { "list-type": "2", prefix, "max-keys": "1000" };
      if (delimiter !== undefined) query.delimiter = delimiter;
      if (token !== undefined) query["continuation-token"] = token;

      const response = await this.#send("GET", "", { query });
      const xml = await response.text();

      yield { keys: extractAll(xml, "Key"), commonPrefixes: extractCommonPrefixes(xml) };

      token = extractOne(xml, "NextContinuationToken");
    } while (token !== undefined);
  }
}

export class S3Error extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly url: string,
    readonly body: string,
  ) {
    super(`${method} ${url} failed: ${String(status)} ${body.slice(0, 300)}`);
    this.name = "S3Error";
  }
}

function normalisePrefix(prefix: string | undefined): string {
  if (prefix === undefined) return "";
  return prefix.replace(/^\/+|\/+$/g, "");
}

function withSubdomain(endpoint: string, bucket: string): string {
  const url = new URL(endpoint);
  url.host = `${bucket}.${url.host}`;
  return url.toString().replace(/\/+$/, "");
}

/**
 * ListObjectsV2 answers in XML. Rather than take an XML parser as a
 * dependency, the three elements that matter are read directly.
 *
 * This is narrow on purpose: it reads text content of known leaf elements from
 * a response whose shape S3 documents. It is not a general XML parser and must
 * not be used as one.
 */
function extractAll(xml: string, tag: string): string[] {
  const pattern = new RegExp(`<${tag}>([^<]*)</${tag}>`, "g");
  const found: string[] = [];
  for (const match of xml.matchAll(pattern)) found.push(unescapeXml(match[1] ?? ""));
  return found;
}

/**
 * `<Prefix>` appears both as the request echo and inside each
 * `<CommonPrefixes>`. Reading the blocks first keeps the two apart; taking
 * every `<Prefix>` and dropping the first would depend on an element order
 * S3 does not promise.
 */
function extractCommonPrefixes(xml: string): string[] {
  const found: string[] = [];
  for (const block of xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)) {
    const prefix = extractOne(block[1] ?? "", "Prefix");
    if (prefix !== undefined) found.push(prefix);
  }
  return found;
}

function extractOne(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return match === null ? undefined : unescapeXml(match[1] ?? "");
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}
