/**
 * Which fields changed between two versions of a record.
 *
 * This feeds the bulk-overwrite detector, which needs to know not just that
 * 4,200 deals changed but that all of them had `amount` set to the same value.
 *
 * **No field value ever leaves this module.** A change carries the hash of the
 * new value, not the value. Run reports live unencrypted beside the encrypted
 * records, so a report that quoted values would undo the encryption for
 * exactly the fields someone just overwrote. The hash is enough to measure
 * concentration, and anyone who wants the value reads the stored version.
 */
import { contentHash } from "./hash.js";

export interface FieldChange {
  /** Dot path, such as `properties.amount`. */
  field: string;
  /** Hash of the new value. Never the value. */
  valueHash: string;
  /** The new value is null, an empty string or an empty list. */
  emptied: boolean;
  /** The field had no value before and has one now. */
  added: boolean;
  /** The field was present before and is absent now. */
  removed: boolean;
}

/**
 * Compare two versions of a record's data.
 *
 * Objects are walked; arrays are compared whole. Treating each array element
 * as its own field would turn one reordered list into hundreds of changes and
 * drown the signal.
 */
/**
 * The field name used when a record's body is not an object, or when its
 * whole shape changed. Without it a record that went from `{...}` to `null`
 * would store a new version with no field change to explain it.
 */
export const WHOLE_RECORD = "(record)";

export function diffFields(
  before: unknown,
  after: unknown,
  volatilePaths: readonly string[] = [],
): FieldChange[] {
  if (!isPlainObject(before) || !isPlainObject(after)) {
    if (contentHash(before) === contentHash(after)) return [];
    return [
      {
        field: WHOLE_RECORD,
        valueHash: contentHash(after),
        emptied: isEmpty(after),
        added: isEmpty(before),
        removed: after === undefined,
      },
    ];
  }

  const left = flatten(before);
  const right = flatten(after);
  const volatile = new Set(volatilePaths);

  const changes: FieldChange[] = [];
  for (const field of new Set([...left.keys(), ...right.keys()])) {
    if (volatile.has(field) || matchesWildcard(field, volatilePaths)) continue;

    const had = left.has(field);
    const has = right.has(field);
    const from = left.get(field);
    const to = right.get(field);

    if (had && has && contentHash(from) === contentHash(to)) continue;

    changes.push({
      field,
      valueHash: contentHash(has ? to : null),
      emptied: has && isEmpty(to),
      added: !had || isEmpty(from),
      removed: !has,
    });
  }

  changes.sort((a, b) => a.field.localeCompare(b.field));
  return changes;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A value the vendor treats as "no value". */
export function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/**
 * Leaf values by dot path. Objects recurse; arrays and primitives are leaves.
 *
 * A key containing a dot would make an ambiguous path, so it is escaped.
 *
 * `prefix` is `undefined` at the root and a string everywhere below it. It
 * used to be `""` at the root, which is a path a record can really have: JSON
 * allows `""` as a key, so `{"": false}` produced the empty path, was taken
 * for the root, and was dropped. It flattened to nothing, exactly like `{}`,
 * and `diffFields` reported no change between them. `{"": {a: 1}}` collided
 * with `{a: 1}` the same way. A backup tool that says "nothing changed" about
 * a record that did change is failing at the one thing it exists to do, so
 * the root is now marked by a value no key can produce.
 *
 * Found by the property test below it, which asserts that a moved content
 * hash always yields at least one field change. fast-check draws a new seed
 * each run, so this sat latent until a run happened to generate `""` as a key.
 */
export function flatten(
  value: unknown,
  prefix?: string,
  into = new Map<string, unknown>(),
): Map<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    if (prefix !== undefined) into.set(prefix, value);
    return into;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0 && prefix !== undefined) {
    into.set(prefix, value);
    return into;
  }

  for (const key of keys) {
    const path = prefix === undefined ? escapeKey(key) : `${prefix}.${escapeKey(key)}`;
    flatten(record[key], path, into);
  }
  return into;
}

function escapeKey(key: string): string {
  return key.includes(".") ? key.replaceAll(".", "%2E") : key;
}

/** Match a volatile path that uses `*`, such as `attachments.*.url`. */
function matchesWildcard(field: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (!pattern.includes("*")) continue;
    const parts = pattern.split(".");
    const segments = field.split(".");
    if (parts.length !== segments.length) continue;
    if (parts.every((part, i) => part === "*" || part === segments[i])) return true;
  }
  return false;
}

/**
 * What one field looked like across a whole run.
 *
 * `topValueCount` is how many records were set to the single most common new
 * value. That one number is what separates "sales edited 300 deals" from
 * "something set `amount` to 0 on 4,200 deals".
 */
export interface FieldSummary {
  field: string;
  records: number;
  emptied: number;
  added: number;
  removed: number;
  topValueCount: number;
  distinctValues: number;
  /** True once distinct values stopped being counted, so `distinctValues` is a floor. */
  valuesTruncated: boolean;
}

/** How many distinct values one field is tracked for before counting stops. */
export const MAX_TRACKED_VALUES = 10_000;

/** Accumulates field changes across a run without holding a record's values. */
export class FieldTally {
  readonly #fields = new Map<
    string,
    {
      records: number;
      emptied: number;
      added: number;
      removed: number;
      values: Map<string, number>;
      truncated: boolean;
    }
  >();

  add(changes: readonly FieldChange[]): void {
    for (const change of changes) {
      let entry = this.#fields.get(change.field);
      if (!entry) {
        entry = { records: 0, emptied: 0, added: 0, removed: 0, values: new Map(), truncated: false };
        this.#fields.set(change.field, entry);
      }

      entry.records += 1;
      if (change.emptied) entry.emptied += 1;
      if (change.added) entry.added += 1;
      if (change.removed) entry.removed += 1;

      const seen = entry.values.get(change.valueHash);
      if (seen !== undefined) {
        entry.values.set(change.valueHash, seen + 1);
      } else if (entry.values.size < MAX_TRACKED_VALUES) {
        entry.values.set(change.valueHash, 1);
      } else {
        // A field with ten thousand distinct new values is not an overwrite.
        // Stop growing the map rather than let one run exhaust memory.
        entry.truncated = true;
      }
    }
  }

  /** Field summaries, the most-changed field first. */
  summarise(): FieldSummary[] {
    const summaries: FieldSummary[] = [];
    for (const [field, entry] of this.#fields) {
      let top = 0;
      for (const count of entry.values.values()) top = Math.max(top, count);
      summaries.push({
        field,
        records: entry.records,
        emptied: entry.emptied,
        added: entry.added,
        removed: entry.removed,
        topValueCount: top,
        distinctValues: entry.values.size,
        valuesTruncated: entry.truncated,
      });
    }
    summaries.sort((a, b) => b.records - a.records || a.field.localeCompare(b.field));
    return summaries;
  }
}
