/**
 * AWS Signature Version 4, for S3.
 *
 * Written out rather than pulled in. The S3 surface this project needs is five
 * operations, and an SDK brings a large dependency, its own retry and timeout
 * behaviour, and a credential-resolution chain that reads files and metadata
 * endpoints without being asked. For a tool whose whole point is custody of
 * someone's data, "this is every request we make, and this is how it is
 * signed" is worth more than the convenience.
 *
 * The signing process is specified at
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv4-signing-elements.html
 */
import { createHash, createHmac } from "node:crypto";

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Present for temporary credentials from STS or an instance role. */
  sessionToken?: string;
}

export interface SignableRequest {
  method: string;
  /** Absolute URL. Its path and query are signed. */
  url: string;
  headers: Record<string, string>;
  /** Empty for a GET. */
  body?: Uint8Array;
}

export interface SignOptions {
  credentials: Credentials;
  region: string;
  service?: string;
  /** Overridden in tests so a signature is reproducible. */
  now?: Date;
  /**
   * Send the payload hash as UNSIGNED-PAYLOAD. Only valid over HTTPS, where
   * TLS already protects the body; over plain HTTP it would let a body be
   * swapped in transit.
   */
  unsignedPayload?: boolean;
}

const ALGORITHM = "AWS4-HMAC-SHA256";

/** SHA-256 of an empty body, which S3 requires on every GET and DELETE. */
export const EMPTY_PAYLOAD_HASH = createHash("sha256").update("").digest("hex");

/**
 * Sign a request, returning the headers to send.
 *
 * The input headers are not modified: a caller that retries must sign again,
 * because the signature covers the timestamp and expires.
 */
export function signRequest(
  request: SignableRequest,
  options: SignOptions,
): Record<string, string> {
  const url = new URL(request.url);
  const service = options.service ?? "s3";
  const now = options.now ?? new Date();

  const amzDate = toAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);

  const payloadHash =
    options.unsignedPayload === true
      ? "UNSIGNED-PAYLOAD"
      : request.body === undefined || request.body.length === 0
        ? EMPTY_PAYLOAD_HASH
        : createHash("sha256").update(request.body).digest("hex");

  const headers: Record<string, string> = {
    ...request.headers,
    host: url.host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
  };
  if (options.credentials.sessionToken !== undefined) {
    headers["x-amz-security-token"] = options.credentials.sessionToken;
  }

  const { canonicalHeaders, signedHeaders } = canonicaliseHeaders(headers);

  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${options.region}/${service}/aws4_request`;
  const stringToSign = [
    ALGORITHM,
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");

  const signingKey = deriveKey(
    options.credentials.secretAccessKey,
    dateStamp,
    options.region,
    service,
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");

  return {
    ...headers,
    authorization:
      `${ALGORITHM} Credential=${options.credentials.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/**
 * Exposed for tests: the canonical request is the part of signing that is
 * easy to get subtly wrong, and a test that reads it is worth more than a test
 * that only checks a signature is 64 hex characters.
 */
export function canonicalRequestFor(
  request: SignableRequest,
  payloadHash: string,
): string {
  const url = new URL(request.url);
  const { canonicalHeaders, signedHeaders } = canonicaliseHeaders(request.headers);
  return [
    request.method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
}

function deriveKey(secret: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = createHmac("sha256", `AWS4${secret}`).update(dateStamp).digest();
  const kRegion = createHmac("sha256", kDate).update(region).digest();
  const kService = createHmac("sha256", kRegion).update(service).digest();
  return createHmac("sha256", kService).update("aws4_request").digest();
}

function canonicaliseHeaders(headers: Record<string, string>): {
  canonicalHeaders: string;
  signedHeaders: string;
} {
  const entries = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    canonicalHeaders: entries.map(([name, value]) => `${name}:${value}\n`).join(""),
    signedHeaders: entries.map(([name]) => name).join(";"),
  };
}

/**
 * Each path segment is encoded, but the separators are not.
 *
 * S3 does not double-encode the path, unlike every other AWS service. A key
 * containing a space must arrive as `%20` in the URI and be signed that way.
 */
function canonicalUri(pathname: string): string {
  if (pathname === "") return "/";
  return pathname
    .split("/")
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join("/");
}

function canonicalQuery(params: URLSearchParams): string {
  const entries = [...params.entries()]
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : 1) : ak < bk ? -1 : 1));
  return entries.map(([key, value]) => `${key}=${value}`).join("&");
}

/**
 * `encodeURIComponent` leaves `!'()*` alone; RFC 3986 and AWS do not.
 * A key with a bracket in it would otherwise sign differently from how it is
 * sent, and every request for it would fail with a signature mismatch.
 */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function toAmzDate(date: Date): string {
  return `${date.toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`;
}
