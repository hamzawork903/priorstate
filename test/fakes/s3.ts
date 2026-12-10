/**
 * A fake S3, served over real HTTP on a loopback port.
 *
 * It implements the five operations this project uses, ListObjectsV2 paging
 * and delimiters, and conditional writes with `If-None-Match: *`.
 *
 * **What it does and does not prove.** It re-signs each request with the same
 * signer the client uses and rejects a mismatch. That catches a request that
 * was not signed, was signed before being retried, or was signed against a
 * different URL than the one sent, all of which are real bugs. It does not
 * prove the signature is one AWS would accept, because both sides share an
 * implementation. Only a run against a real endpoint proves that, and
 * DESIGN.md records it as unverified until then.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { signRequest } from "../../src/store/sigv4.js";

export interface FakeS3Options {
  accessKeyId?: string;
  secretAccessKey?: string;
  region?: string;
  /** Reject conditional writes, as an older S3-compatible store would. */
  noConditionalWrites?: boolean;
  /** Accept a conditional write even when the object exists: a dangerous store. */
  brokenConditionalWrites?: boolean;
}

export class FakeS3 {
  #server: Server | undefined;
  #url = "";

  readonly objects = new Map<string, Buffer>();
  readonly requests: { method: string; path: string; query: string }[] = [];

  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  noConditionalWrites: boolean;
  brokenConditionalWrites: boolean;

  /** Statuses returned before serving normally, for retry tests. */
  readonly failures: number[] = [];

  /** Set true when a request arrived without a usable signature. */
  unsignedRequests = 0;
  badSignatures = 0;

  constructor(options: FakeS3Options = {}) {
    this.accessKeyId = options.accessKeyId ?? "AKIAFAKEFAKEFAKEFAKE";
    this.secretAccessKey = options.secretAccessKey ?? "fake-secret-key-value-for-tests-only";
    this.region = options.region ?? "eu-west-2";
    this.noConditionalWrites = options.noConditionalWrites ?? false;
    this.brokenConditionalWrites = options.brokenConditionalWrites ?? false;
  }

  get url(): string {
    if (this.#url === "") throw new Error("the fake is not started");
    return this.#url;
  }

  async start(): Promise<string> {
    const server = createServer((req, res) => {
      void this.#handle(req, res).catch(() => {
        res.writeHead(500).end("<Error><Code>InternalError</Code></Error>");
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    this.#server = server;
    this.#url = `http://127.0.0.1:${String(address.port)}`;
    return this.#url;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    this.#url = "";
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  failNext(status: number, count = 1): void {
    for (let i = 0; i < count; i += 1) this.failures.push(status);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.#url);
    const body = await readBody(req);

    this.requests.push({
      method: req.method ?? "GET",
      path: url.pathname,
      query: url.searchParams.toString(),
    });

    if (!this.#signatureOk(req, url, body)) {
      res.writeHead(403).end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
      return;
    }

    const failure = this.failures.shift();
    if (failure !== undefined) {
      res.writeHead(failure).end("<Error><Code>SlowDown</Code></Error>");
      return;
    }

    // The first path segment is the bucket, in the path-style addressing the
    // tests use. Everything after it is the key.
    const segments = url.pathname.split("/").filter((s) => s !== "");
    const key = segments.slice(1).map(decodeURIComponent).join("/");

    if (url.searchParams.get("list-type") === "2") {
      this.#list(res, url);
      return;
    }

    switch (req.method) {
      case "GET":
        this.#get(res, key, false);
        return;
      case "HEAD":
        this.#get(res, key, true);
        return;
      case "PUT":
        this.#put(req, res, key, body);
        return;
      case "DELETE":
        this.objects.delete(key);
        res.writeHead(204).end();
        return;
      default:
        res.writeHead(405).end();
    }
  }

  /** Re-sign the request as received and compare. See the note at the top. */
  #signatureOk(req: IncomingMessage, url: URL, body: Buffer): boolean {
    const authorization = req.headers.authorization;
    if (typeof authorization !== "string" || !authorization.startsWith("AWS4-HMAC-SHA256")) {
      this.unsignedRequests += 1;
      return false;
    }

    const amzDate = req.headers["x-amz-date"];
    if (typeof amzDate !== "string") {
      this.unsignedRequests += 1;
      return false;
    }

    // Only the headers the client said it signed are reconstructed.
    const signed = /SignedHeaders=([^,]+)/.exec(authorization)?.[1]?.split(";") ?? [];
    const headers: Record<string, string> = {};
    for (const name of signed) {
      if (name === "host") continue;
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }

    const when = new Date(
      `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T` +
        `${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`,
    );

    const expected = signRequest(
      {
        method: req.method ?? "GET",
        url: `${this.#url}${url.pathname}${url.search}`,
        headers,
        body: new Uint8Array(body),
      },
      {
        credentials: { accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey },
        region: this.region,
        now: when,
      },
    );

    if (expected.authorization !== authorization) {
      this.badSignatures += 1;
      return false;
    }
    return true;
  }

  #get(res: ServerResponse, key: string, headOnly: boolean): void {
    const object = this.objects.get(key);
    if (object === undefined) {
      res.writeHead(404).end(headOnly ? undefined : "<Error><Code>NoSuchKey</Code></Error>");
      return;
    }
    res.writeHead(200, {
      "content-length": String(object.length),
      "content-type": "application/octet-stream",
    });
    res.end(headOnly ? undefined : object);
  }

  #put(req: IncomingMessage, res: ServerResponse, key: string, body: Buffer): void {
    const conditional = req.headers["if-none-match"] === "*";

    if (conditional) {
      if (this.noConditionalWrites) {
        res.writeHead(501).end("<Error><Code>NotImplemented</Code></Error>");
        return;
      }
      if (!this.brokenConditionalWrites && this.objects.has(key)) {
        res.writeHead(412).end("<Error><Code>PreconditionFailed</Code></Error>");
        return;
      }
    }

    this.objects.set(key, body);
    res.writeHead(200, { etag: `"${String(body.length)}"` }).end();
  }

  #list(res: ServerResponse, url: URL): void {
    const prefix = url.searchParams.get("prefix") ?? "";
    const delimiter = url.searchParams.get("delimiter");
    const maxKeys = Number(url.searchParams.get("max-keys") ?? "1000");
    const after = url.searchParams.get("continuation-token");

    const matching = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();

    const keys: string[] = [];
    const commonPrefixes = new Set<string>();

    for (const key of matching) {
      if (delimiter !== null) {
        const rest = key.slice(prefix.length);
        const cut = rest.indexOf(delimiter);
        if (cut >= 0) {
          commonPrefixes.add(prefix + rest.slice(0, cut + delimiter.length));
          continue;
        }
      }
      keys.push(key);
    }

    const start = after === null ? 0 : keys.indexOf(after) + 1;
    const page = keys.slice(start, start + maxKeys);
    const next = start + maxKeys < keys.length ? page.at(-1) : undefined;

    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
      `<Name>bucket</Name>`,
      `<Prefix>${escapeXml(prefix)}</Prefix>`,
      `<KeyCount>${String(page.length)}</KeyCount>`,
      `<IsTruncated>${next === undefined ? "false" : "true"}</IsTruncated>`,
      ...(next === undefined
        ? []
        : [`<NextContinuationToken>${escapeXml(next)}</NextContinuationToken>`]),
      ...page.map(
        (key) =>
          `<Contents><Key>${escapeXml(key)}</Key><Size>${String(this.objects.get(key)?.length ?? 0)}</Size></Contents>`,
      ),
      ...[...commonPrefixes]
        .sort()
        .map((p) => `<CommonPrefixes><Prefix>${escapeXml(p)}</Prefix></CommonPrefixes>`),
      "</ListBucketResult>",
    ].join("");

    res.writeHead(200, { "content-type": "application/xml" }).end(xml);
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
