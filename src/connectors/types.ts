import type { Actor, Attachment, Related } from "../core/format.js";

/**
 * What a connector can do, so the core can adapt instead of assuming.
 *
 * Every entry here exists because some vendor lacks the feature and the core
 * has to behave differently when it does. A design that pretends vendors are
 * alike pushes the difference somewhere worse later.
 */
export interface Capabilities {
  /** The vendor can list records it reports as deleted. Without it, deletions are only ever "missing". */
  listsDeleted: boolean;
  /** Changes carry who made them. Without it, the actor-spike detector cannot run. */
  reportsActor: boolean;
  /** Records carry a version or ETag, so ordering does not rest on timestamps alone. */
  recordVersions: boolean;
  /** Incremental reads are capped and must be windowed, as HubSpot search is at 10,000. */
  incrementalResultCap?: number;
  /**
   * How long a change may take to appear in incremental reads. The cursor is
   * rewound by this much so a record changed near the boundary is not skipped.
   */
  incrementalLagMs: number;
}

/** One kind of record a connector backs up, and what the core needs to know about it. */
export interface TypeInfo {
  /** Stable name used in paths and reports, such as "deal". */
  name: string;
  /** Plural name for reports. */
  label: string;
  /**
   * Fields whose values change on every read without the record changing.
   * Excluded from the content hash, or every run would store a new version of
   * every record and the detectors would see constant churn.
   */
  volatileFields: readonly string[];
}

export interface ConnectorInfo {
  id: string;
  /** The vendor API version in use, recorded in every stored record. */
  apiVersion: string;
  capabilities: Capabilities;
  types: readonly TypeInfo[];
}

/** The outcome of checking credentials and access, without reading data. */
export interface CheckResult {
  ok: boolean;
  /** What the credentials are, as the vendor sees them. Never the credential itself. */
  identity?: string;
  /** Problems that stop a backup, such as a missing scope. */
  problems: readonly string[];
  /** Things worth knowing that do not stop a backup. */
  warnings: readonly string[];
}

/** A record as the connector found it. */
export interface FetchedRecord {
  type: string;
  /** The vendor's stable id. Never a display key, which can change. */
  id: string;
  modifiedAt: Date | null;
  /** The vendor's response for this record, unmodified. */
  data: unknown;
  related?: Related[];
  attachments?: AttachmentRef[];
  changedBy?: Actor;
}

/** A record the vendor reports as gone. */
export interface DeletedRecord {
  type: string;
  id: string;
  deletedAt: Date | null;
}

/** An attachment to fetch, identified however the vendor identifies it. */
export interface AttachmentRef {
  name: string;
  /** Opaque to the core; the connector uses it to fetch the bytes. */
  ref: string;
  size?: number;
  contentType?: string;
}

/** Where a type's incremental read resumes from. */
export interface TypeCursor {
  /** The newest modification time already seen for this type. */
  modifiedAfter: Date | null;
}

/** A page of changed records, plus the cursor to resume from. */
export interface ChangePage {
  records: FetchedRecord[];
  cursor: TypeCursor;
  /** False when more pages follow. */
  done: boolean;
}

/** A small configuration object backed up in full each run. */
export interface ConfigObject {
  name: string;
  data: unknown;
}

/**
 * One vendor. Connectors know nothing about storage, formats or alerts, so a
 * new one can be written without touching the core.
 */
export interface Connector {
  readonly info: ConnectorInfo;

  /** Verify credentials and access. Reads no record data. */
  check(): Promise<CheckResult>;

  /** Records changed since the cursor, a page at a time, oldest change first. */
  changes(type: string, cursor: TypeCursor): AsyncIterable<ChangePage>;

  /** Every id that currently exists, which is how deletions are found. */
  listIds(type: string): AsyncIterable<string>;

  /** Records the vendor reports as deleted. Only when `listsDeleted` is true. */
  listDeleted?(type: string, since: Date | null): AsyncIterable<DeletedRecord>;

  /** Fetch one record by id, used to confirm a deletion or fill a gap. */
  get(type: string, id: string): Promise<FetchedRecord | undefined>;

  /** Who changed which fields, for records the detectors flagged. */
  fetchChangeHistory?(type: string, ids: readonly string[]): Promise<Map<string, FieldHistory[]>>;

  /** Stream an attachment's bytes. */
  fetchAttachment?(ref: AttachmentRef): Promise<Uint8Array>;

  /** Configuration to snapshot: pipelines, property definitions, statuses. */
  snapshotConfig(): AsyncIterable<ConfigObject>;
}

/** One recorded change to one field. */
export interface FieldHistory {
  field: string;
  value: string | null;
  at: Date;
  actor: Actor;
}

/** Turn a connector's attachment reference into the stored form once its bytes are hashed. */
export function attachmentFrom(ref: AttachmentRef, sha256: string, size: number): Attachment {
  return {
    name: ref.name,
    sha256,
    size,
    ...(ref.contentType === undefined ? {} : { contentType: ref.contentType }),
    ref: ref.ref,
  };
}
