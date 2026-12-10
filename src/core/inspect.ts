/**
 * Reading a store back: what changed between two versions of a record, and
 * every record as it stood at a point in time.
 *
 * This is the one place field values are allowed out, and the reason is the
 * audience. A run report sits unencrypted beside the encrypted records and may
 * be posted to a chat channel, so it carries hashes only ({@link ./diff.js}).
 * What this module produces is asked for by a person at a terminal who already
 * holds the private key and is looking at their own data.
 */
import { contentHash } from "./hash.js";
import { flatten, WHOLE_RECORD } from "./diff.js";
import type { RecordVersion } from "./format.js";
import type { Store } from "../store/store.js";

export interface ValueChange {
  /** Dot path, such as `fields.summary`. */
  field: string;
  before: unknown;
  after: unknown;
}

/**
 * The values that differ between two versions of a record.
 *
 * Same walk as the detector's diff — objects recurse, arrays compare whole —
 * so the fields named here are the fields a report counted.
 */
export function changedValues(
  before: unknown,
  after: unknown,
  volatilePaths: readonly string[] = [],
): ValueChange[] {
  if (!isPlainObject(before) || !isPlainObject(after)) {
    if (contentHash(before) === contentHash(after)) return [];
    return [{ field: WHOLE_RECORD, before, after }];
  }

  const left = flatten(before);
  const right = flatten(after);
  const volatile = new Set(volatilePaths);

  const changes: ValueChange[] = [];
  for (const field of new Set([...left.keys(), ...right.keys()])) {
    if (volatile.has(field) || matchesWildcard(field, volatilePaths)) continue;
    const from = left.get(field);
    const to = right.get(field);
    if (left.has(field) && right.has(field) && contentHash(from) === contentHash(to)) continue;
    changes.push({ field, before: from, after: to });
  }

  changes.sort((a, b) => a.field.localeCompare(b.field));
  return changes;
}

/** Match a volatile path that uses `*`, such as `fields.attachment.*.content`. */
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface VersionPair {
  before: RecordVersion;
  after: RecordVersion;
  beforeFile: string;
  afterFile: string;
}

/**
 * The two versions of a record to compare.
 *
 * With no bounds, the last two. With `at`, the version in force then and the
 * newest one, which answers the question people actually ask after an
 * incident: what did this look like before Tuesday?
 */
export async function versionsToCompare(
  store: Store,
  connector: string,
  type: string,
  id: string,
  bounds: { from?: Date; to?: Date } = {},
): Promise<VersionPair | undefined> {
  const names = await store.listVersionFiles(connector, type, id);
  if (names.length === 0) return undefined;

  const pick = (at: Date | undefined, fallback: string | undefined): string | undefined => {
    if (at === undefined) return fallback;
    let chosen: string | undefined;
    for (const name of names) {
      if (fileTime(name) <= at.getTime()) chosen = name;
      else break;
    }
    return chosen;
  };

  const afterFile = pick(bounds.to, names.at(-1));
  const beforeFile = pick(bounds.from, names.at(-2) ?? names.at(-1));
  if (afterFile === undefined || beforeFile === undefined) return undefined;

  return {
    beforeFile,
    afterFile,
    before: await store.readVersion(connector, type, id, beforeFile),
    after: await store.readVersion(connector, type, id, afterFile),
  };
}

function fileTime(name: string): number {
  const iso = name.replace(/\.json(\.age)?$/, "").replace(/-(\d{2})-(\d{2})Z$/, ":$1:$2Z");
  const at = Date.parse(iso);
  return Number.isNaN(at) ? 0 : at;
}

export interface ExportOptions {
  store: Store;
  connector: string;
  /** Only this type. Omitted, every type stored for the connector. */
  type?: string;
  /** The moment to export. Omitted, the newest version of each record. */
  at?: Date;
  /** Include tombstones, so a consumer can tell "gone" from "never existed". */
  includeDeleted?: boolean;
}

export interface ExportedRecord {
  connector: string;
  type: string;
  id: string;
  /** Null for a record that was deleted by `at`, when deleted records are included. */
  version: RecordVersion | null;
}

/**
 * Every record as it stood at a moment, one at a time.
 *
 * Streamed rather than collected: a store can hold far more records than fit
 * in memory, and the whole point of this command is that it works on a store
 * too large to open by hand.
 */
export async function* exportRecords(options: ExportOptions): AsyncIterable<ExportedRecord> {
  const { store, connector } = options;

  const types: string[] = [];
  if (options.type === undefined) {
    for await (const type of store.listTypes(connector)) types.push(type);
  } else {
    types.push(options.type);
  }

  for (const type of types) {
    for await (const id of store.listRecordIds(connector, type)) {
      const version =
        options.at === undefined
          ? await store.currentVersion(connector, type, id)
          : await store.versionAt(connector, type, id, options.at);

      // `versionAt` and `currentVersion` differ here: one hides a tombstone,
      // the other returns it. Both are normalised to null, so "deleted" and
      // "did not exist yet" read the same to a consumer that asked for live
      // records only.
      if (version === undefined || version.deleted) {
        if (options.includeDeleted === true) yield { connector, type, id, version: null };
        continue;
      }

      yield { connector, type, id, version };
    }
  }
}
