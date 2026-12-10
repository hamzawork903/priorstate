import { z } from "zod";

/**
 * The storage format, as specified in FORMAT.md.
 *
 * Everything written to a store is validated against these schemas on the way
 * in and on the way out. Reading is where it matters most: a store may have
 * been written by an older release, copied between machines, or edited by
 * hand, and a backup that silently returns a malformed record is worse than
 * one that refuses to.
 */

export const FORMAT_VERSION = 1;

const isoTimestamp = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  message: "must be an ISO 8601 timestamp",
});

const sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/, "must be sha256:<64 hex characters>");

/** Who or what made a change, when the vendor reports it. */
export const actorSchema = z.object({
  /** "user", "integration", "import", "automation" or "unknown", as the connector maps it. */
  type: z.string(),
  id: z.string().optional(),
  label: z.string().optional(),
  /**
   * The vendor's own word for the source, kept unmapped. "one actor changed
   * 40,000 records" reads very differently for CRM_UI than for IMPORT, and
   * the mapping above is ours, not the vendor's.
   */
  source: z.string().optional(),
});
export type Actor = z.infer<typeof actorSchema>;

export const attachmentSchema = z.object({
  name: z.string(),
  sha256,
  size: z.number().int().nonnegative(),
  contentType: z.string().optional(),
  /**
   * The vendor's own identifier for the file. Kept so a later run can tell it
   * is the same file and skip the download: a name and a size are not enough,
   * and re-fetching every attachment because one field of the issue changed
   * would make a backup cost more than the data it protects.
   */
  ref: z.string().optional(),
});
export type Attachment = z.infer<typeof attachmentSchema>;

export const relatedSchema = z.object({
  type: z.string(),
  id: z.string(),
  association: z.string().optional(),
});
export type Related = z.infer<typeof relatedSchema>;

/** Why a record is recorded as gone. */
export const deletedKindSchema = z.enum([
  /** The vendor reports it as deleted or archived. */
  "confirmed",
  /** It stopped appearing in listings. It may also have been moved or hidden by permissions. */
  "missing",
]);
export type DeletedKind = z.infer<typeof deletedKindSchema>;

/** One stored version of one record. */
export const recordVersionSchema = z.object({
  format: z.literal(FORMAT_VERSION),
  connector: z.string().min(1),
  type: z.string().min(1),
  id: z.string().min(1),
  fetchedAt: isoTimestamp,
  modifiedAt: isoTimestamp.nullable(),
  apiVersion: z.string().optional(),
  contentHash: sha256,
  /** File name of the version before this one, or null for the first. */
  previousVersion: z.string().nullable(),
  deleted: z.boolean(),
  deletedKind: deletedKindSchema.optional(),
  changedBy: actorSchema.optional(),
  /** The vendor's own record, unmodified. Null on a tombstone. */
  data: z.unknown(),
  related: z.array(relatedSchema).optional(),
  attachments: z.array(attachmentSchema).optional(),
});
export type RecordVersion = z.infer<typeof recordVersionSchema>;

export const storeInfoSchema = z.object({
  format: z.literal(FORMAT_VERSION),
  storeId: z.string().min(1),
  createdAt: isoTimestamp,
  createdBy: z.string(),
  encryption: z.object({
    scheme: z.enum(["age", "none"]),
    /** age public keys. A private key must never appear here. */
    recipients: z.array(z.string()),
  }),
  connectors: z.array(z.string()),
});
export type StoreInfo = z.infer<typeof storeInfoSchema>;

export const runStatusSchema = z.enum([
  "complete",
  /** Stopped early at a quota or an error. The cursor is saved, so the next run resumes. */
  "incomplete",
  "failed",
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const manifestFileSchema = z.object({
  path: z.string(),
  sha256,
  size: z.number().int().nonnegative(),
});

export const typeCountsSchema = z.object({
  created: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  missing: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
});
export type TypeCounts = z.infer<typeof typeCountsSchema>;

/**
 * What one run wrote, and the hash of the run before it.
 *
 * The chain is what makes tampering visible: removing or editing a run breaks
 * the link, and `verify` reports where.
 */
export const manifestSchema = z.object({
  format: z.literal(FORMAT_VERSION),
  runId: z.string().min(1),
  startedAt: isoTimestamp,
  finishedAt: isoTimestamp,
  tool: z.string(),
  status: runStatusSchema,
  previousRunId: z.string().nullable(),
  previousManifestHash: sha256.nullable(),
  files: z.array(manifestFileSchema),
  counts: z.record(z.string(), z.record(z.string(), typeCountsSchema)),
  notes: z.array(z.string()).optional(),
});
export type Manifest = z.infer<typeof manifestSchema>;

/** Why a prune removed a file. */
export const pruneReasonSchema = z.enum([
  /** An older version of a record, past the retention window. */
  "superseded-version",
  /** A run's report or change list, past the retention window. Manifests are never removed. */
  "old-run-file",
  /** An attachment no surviving version refers to. */
  "unreferenced-blob",
]);
export type PruneReason = z.infer<typeof pruneReasonSchema>;

/**
 * What one prune removed.
 *
 * Kept forever, and chained to the prune before it, so a file the manifest
 * records and the store no longer holds can be told apart from one that was
 * lost. A prune record is evidence, and evidence that can be rewritten is
 * worth less: a store on write-once storage is what makes this trustworthy.
 */
export const pruneRecordSchema = z.object({
  format: z.literal(FORMAT_VERSION),
  prunedAt: isoTimestamp,
  tool: z.string(),
  previousPruneId: z.string().nullable(),
  previousPruneHash: sha256.nullable(),
  policy: z.record(z.string(), z.unknown()),
  removed: z.array(
    z.object({
      path: z.string().min(1),
      reason: pruneReasonSchema,
      size: z.number().int().nonnegative().optional(),
    }),
  ),
});
export type PruneRecord = z.infer<typeof pruneRecordSchema>;

export const lockSchema = z.object({
  runId: z.string(),
  host: z.string(),
  pid: z.number().int(),
  acquiredAt: isoTimestamp,
  refreshedAt: isoTimestamp,
});
export type Lock = z.infer<typeof lockSchema>;

/** Where a connector resumes from. Opaque to everything but that connector. */
export const connectorStateSchema = z.object({
  connector: z.string(),
  updatedAt: isoTimestamp,
  /** Per type: the newest modification time already seen. */
  cursors: z.record(z.string(), z.string()),
  /** Per type: when every id was last listed, which is how deletions are found. */
  lastFullListing: z.record(z.string(), isoTimestamp).optional(),
  /** Per type: when the vendor's own list of deletions was last read. */
  lastDeletionScan: z.record(z.string(), isoTimestamp).optional(),
  /**
   * Per configuration object: the content hash of the last snapshot written.
   * Configuration changes rarely, so a run that would write an identical copy
   * writes nothing instead.
   */
  configHashes: z.record(z.string(), sha256).optional(),
  vendor: z.record(z.string(), z.unknown()).optional(),
});
export type ConnectorState = z.infer<typeof connectorStateSchema>;

/** Thrown when stored bytes are not the shape the format requires. */
export class FormatError extends Error {
  constructor(
    readonly path: string,
    readonly detail: string,
  ) {
    super(`${path} is not valid for format version ${FORMAT_VERSION}: ${detail}`);
    this.name = "FormatError";
  }
}

/** Parse JSON bytes against a schema, reporting the path on failure. */
export function parseJson<T>(schema: z.ZodType<T>, path: string, bytes: Uint8Array): T {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new FormatError(path, error instanceof Error ? error.message : "not JSON");
  }

  // A future format version is refused rather than guessed at.
  if (typeof value === "object" && value !== null && "format" in value) {
    const { format } = value;
    if (typeof format === "number" && format > FORMAT_VERSION) {
      throw new FormatError(
        path,
        `written in format version ${format}; this release reads up to ${FORMAT_VERSION}. Upgrade saas-backup to read it.`,
      );
    }
  }

  const result = schema.safeParse(value);
  if (!result.success) {
    throw new FormatError(path, result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; "));
  }
  return result.data;
}

/** Serialise a value as pretty JSON bytes, so a store stays readable by hand. */
export function toJsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
}
