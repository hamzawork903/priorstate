import { createHash } from "node:crypto";

/**
 * Path encoding for the storage format, as specified in FORMAT.md.
 *
 * Connector ids, type names and record ids all end up in file paths and S3
 * keys. Vendor ids are opaque: they can contain slashes, spaces, colons,
 * non-ASCII characters, or be long enough to break a filesystem. They can also
 * be `.` or `..`, or differ only by case, which collides on Windows and macOS.
 *
 * So every segment is percent-encoded to a conservative set, and anything too
 * long is replaced by a hash. The original id is always stored inside the file,
 * so encoding never has to be reversed to know what a record is.
 */

const SAFE = /^[A-Za-z0-9._-]+$/;
const MAX_ENCODED_BYTES = 200;

/** Encode one path segment. */
export function encodeSegment(value: string): string {
  if (value === "") throw new RangeError("path segment must not be empty");

  // `.` and `..` mean something to a filesystem, so they are encoded whole.
  if (value === ".") return "%2E";
  if (value === "..") return "%2E%2E";

  const encoded = SAFE.test(value) ? value : percentEncode(value);

  if (Buffer.byteLength(encoded, "utf8") > MAX_ENCODED_BYTES) {
    return `h_${createHash("sha256").update(value, "utf8").digest("hex")}`;
  }
  return encoded;
}

function percentEncode(value: string): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const char = String.fromCharCode(byte);
    out += SAFE.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/**
 * Decode a segment produced by {@link encodeSegment}.
 * Returns undefined for a hashed segment, which cannot be reversed.
 */
export function decodeSegment(encoded: string): string | undefined {
  if (encoded.startsWith("h_")) return undefined;
  return Buffer.from(
    encoded.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
    "binary",
  ).toString("utf8");
}

/** Join already-encoded segments into a store path. Always forward slashes, so disk and S3 agree. */
export function joinPath(...segments: readonly string[]): string {
  return segments.join("/");
}

/** Format an instant for use in a file name: ISO 8601 with `:` replaced by `-`. */
export function timestampForPath(at: Date): string {
  return at.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");
}

/** Reverse {@link timestampForPath}. */
export function timestampFromPath(name: string): Date {
  const iso = name.replace(/\.json(\.age)?$/, "").replace(/-(\d{2})-(\d{2})Z$/, ":$1:$2Z");
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) throw new RangeError(`not a timestamp path: ${name}`);
  return parsed;
}

/** Directory holding every stored version of one record. */
export function recordDir(connector: string, type: string, id: string): string {
  return joinPath("records", encodeSegment(connector), encodeSegment(type), encodeSegment(id));
}

/** Path of one stored version of a record. */
export function recordVersionPath(
  connector: string,
  type: string,
  id: string,
  fetchedAt: Date,
  encrypted: boolean,
): string {
  const name = `${timestampForPath(fetchedAt)}.json${encrypted ? ".age" : ""}`;
  return joinPath(recordDir(connector, type, id), name);
}

/** Path of an attachment, addressed by its content hash. */
export function blobPath(sha256: string, encrypted: boolean): string {
  const hex = sha256.startsWith("sha256:") ? sha256.slice("sha256:".length) : sha256;
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new RangeError(`not a sha256 hash: ${sha256}`);
  return joinPath("blobs", "sha256", hex.slice(0, 2), encrypted ? `${hex}.age` : hex);
}

/**
 * Path of one configuration snapshot. Written in full, with no diffing: these
 * are small, change rarely, and are what a restore needs before any record can
 * be written back.
 */
export function configPath(
  connector: string,
  fetchedAt: Date,
  name: string,
  encrypted: boolean,
): string {
  return joinPath(
    "config",
    encodeSegment(connector),
    encodeSegment(timestampForPath(fetchedAt)),
    // A name may carry a path of its own, such as "properties/deals".
    ...name.split("/").filter((p) => p !== "").map(encodeSegment),
  ).concat(`.json${encrypted ? ".age" : ""}`);
}

/**
 * Path of one prune record: what a prune removed, and why.
 *
 * Kept forever. These are what tells `verify` that a file the manifest records
 * is absent on purpose rather than lost, so deleting them would turn a tidy
 * store into one that looks corrupted.
 */
export function prunePath(prunedAt: Date): string {
  return joinPath("prunes", `${timestampForPath(prunedAt)}.json`);
}

/** Directory holding one run's manifest and reports. */
export function runDir(runId: string): string {
  return joinPath("runs", encodeSegment(runId));
}
