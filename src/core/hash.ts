import { createHash } from "node:crypto";

/**
 * Serialise a value so that two values that mean the same thing produce the
 * same bytes. Object keys are sorted; arrays keep their order, because order
 * is meaningful in a vendor's response.
 *
 * This is used for content hashes, which decide whether a record changed.
 * A hash that moved because a vendor reordered its JSON keys would store a new
 * version of every record on every run.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalise(value));
}

function canonicalise(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    // JSON has no -0, NaN or Infinity. Turning them into null here keeps
    // stringify's behaviour explicit rather than surprising.
    if (typeof value === "number" && !Number.isFinite(value)) return null;
    if (Object.is(value, -0)) return 0;
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalise);
  if (value instanceof Date) return value.toISOString();

  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    const entry = source[key];
    // Dropping undefined matches JSON.stringify, which omits such keys.
    if (entry !== undefined) result[key] = canonicalise(entry);
  }
  return result;
}

/** SHA-256 of a value's canonical form, as `sha256:<hex>`. */
export function contentHash(value: unknown): string {
  return hashBytes(Buffer.from(canonicalJson(value), "utf8"));
}

/** SHA-256 of raw bytes, as `sha256:<hex>`. Used for attachments and files. */
export function hashBytes(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * Remove the fields a connector declares volatile, then hash what is left.
 *
 * Some vendors return values that differ on every read without the record
 * having changed, such as computed counters or a freshly signed attachment
 * URL. Hashing those would store a new version every run and raise false
 * alerts, so each connector lists them and they are excluded here.
 *
 * Paths are dot-separated and may use `*` for every element of an array,
 * for example `properties.hs_time_in_stage` or `attachments.*.url`.
 */
export function contentHashExcluding(value: unknown, volatilePaths: readonly string[]): string {
  if (volatilePaths.length === 0) return contentHash(value);
  const copy = structuredClone(value);
  for (const path of volatilePaths) {
    removeAtPath(copy, path.split("."));
  }
  return contentHash(copy);
}

function removeAtPath(target: unknown, segments: readonly string[]): void {
  const [head, ...rest] = segments;
  if (head === undefined || target === null || typeof target !== "object") return;

  if (head === "*") {
    const items = Array.isArray(target) ? target : Object.values(target);
    for (const item of items) {
      if (rest.length === 0) continue; // `*` as the last segment removes nothing.
      removeAtPath(item, rest);
    }
    return;
  }

  const record = target as Record<string, unknown>;
  if (rest.length === 0) {
    delete record[head];
    return;
  }
  removeAtPath(record[head], rest);
}
