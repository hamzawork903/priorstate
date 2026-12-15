import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Backend } from "./backend.js";
import { NotFoundError } from "./backend.js";
import type { Cipher } from "./cipher.js";
import type {
  Attachment,
  ConnectorState,
  Manifest,
  RecordVersion,
  StoreInfo,
} from "../core/format.js";
import {
  connectorStateSchema,
  FORMAT_VERSION,
  manifestSchema,
  parseJson,
  recordVersionSchema,
  storeInfoSchema,
  toJsonBytes,
} from "../core/format.js";
import { hashBytes } from "../core/hash.js";
import {
  blobPath,
  configPath,
  decodeSegment,
  encodeSegment,
  joinPath,
  recordDir,
  runDir,
  timestampForPath,
  timestampFromPath,
} from "../core/paths.js";

const STORE_INFO_PATH = "store.json";

/**
 * What every store carries so it can be read without this tool.
 *
 * FORMAT.md promises both of these, in as many words: that a copy of the
 * specification is written into every store, and that a dependency-free
 * reader ships alongside it. A promise a store does not keep is worse than
 * one never made, because the person relying on it finds out at the moment
 * they need it most. So these are copied in at creation, from the installed
 * package, and a store is not considered created until they are there.
 *
 * `source` is resolved from this module, which puts the package root two
 * levels up from both `src/store/` and `dist/store/`.
 */
const SELF_DESCRIBING_FILES: readonly { source: string; path: string }[] = [
  { source: "FORMAT.md", path: "FORMAT.md" },
  { source: "examples/read-store.mjs", path: "read-store.mjs" },
];

async function writeSelfDescribingFiles(backend: Backend): Promise<void> {
  for (const file of SELF_DESCRIBING_FILES) {
    const from = fileURLToPath(new URL(`../../${file.source}`, import.meta.url));
    let bytes: Buffer;
    try {
      bytes = await readFile(from);
    } catch (error) {
      // A packaging mistake, not a user error. Saying so plainly beats
      // creating a store that silently fails the promise FORMAT.md makes.
      throw new Error(
        `cannot write ${file.path} into the store: ${file.source} is missing from this ` +
          `installation (looked in ${from}). The storage format requires every store to ` +
          `carry its own specification and reader.`,
        { cause: error },
      );
    }
    // Never encrypted: these are what someone reads *before* they can decrypt
    // anything, and they contain nothing of the account's.
    await backend.putIfAbsent(file.path, bytes);
  }
}

function statePath(connector: string): string {
  return joinPath("state", `${encodeSegment(connector)}.json`);
}

/** What a caller wants written. The store fills in the bookkeeping fields. */
export interface VersionInput {
  connector: string;
  type: string;
  id: string;
  fetchedAt: Date;
  modifiedAt?: Date | null;
  apiVersion?: string;
  contentHash: string;
  deleted?: boolean;
  deletedKind?: "confirmed" | "missing";
  changedBy?: RecordVersion["changedBy"];
  data: unknown;
  related?: RecordVersion["related"];
  attachments?: Attachment[];
}

/** A file this run wrote, collected for the manifest. */
export interface WrittenFile {
  path: string;
  sha256: string;
  size: number;
}

/**
 * The typed layer over a backend: it writes record versions, reads a record as
 * it was at a point in time, and keeps the manifest chain.
 *
 * It holds no connector knowledge and no vendor types.
 */
export class Store {
  readonly #backend: Backend;
  readonly #cipher: Cipher;
  readonly #info: StoreInfo;

  private constructor(backend: Backend, cipher: Cipher, info: StoreInfo) {
    this.#backend = backend;
    this.#cipher = cipher;
    this.#info = info;
  }

  get info(): StoreInfo {
    return this.#info;
  }

  get backend(): Backend {
    return this.#backend;
  }

  /** Create a store. Fails if one already exists, so an existing store is never overwritten. */
  static async create(
    backend: Backend,
    cipher: Cipher,
    options: { recipients?: readonly string[]; createdBy: string; now?: Date },
  ): Promise<Store> {
    const info: StoreInfo = {
      format: FORMAT_VERSION,
      storeId: randomUUID(),
      createdAt: (options.now ?? new Date()).toISOString(),
      createdBy: options.createdBy,
      encryption: {
        scheme: cipher.enabled ? "age" : "none",
        recipients: [...(options.recipients ?? [])],
      },
      connectors: [],
    };

    const written = await backend.putIfAbsent(STORE_INFO_PATH, toJsonBytes(info));
    if (!written) {
      throw new StoreExistsError(`a store already exists at ${backend.description}`);
    }

    await writeSelfDescribingFiles(backend);

    return new Store(backend, cipher, info);
  }

  /** Open an existing store. */
  static async open(backend: Backend, cipher: Cipher): Promise<Store> {
    let bytes: Uint8Array;
    try {
      bytes = await backend.get(STORE_INFO_PATH);
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new NoStoreError(`no store at ${backend.description}; run "priorstate init" first`);
      }
      throw error;
    }
    const info = parseJson(storeInfoSchema, STORE_INFO_PATH, bytes);

    // A store encrypted with age cannot be read by a plaintext cipher, and the
    // failure would otherwise surface as unreadable JSON much later.
    if (info.encryption.scheme === "age" && !cipher.enabled) {
      throw new NoStoreError(
        `the store at ${backend.description} is encrypted; configure the age key to open it`,
      );
    }
    if (info.encryption.scheme === "none" && cipher.enabled) {
      throw new NoStoreError(
        `the store at ${backend.description} is not encrypted, but an age key is configured`,
      );
    }
    return new Store(backend, cipher, info);
  }

  // Records

  /**
   * Write a new version of a record.
   *
   * The caller decides whether anything changed, by comparing content hashes;
   * this only writes. `previousVersion` is filled in from what is already
   * stored, so the chain can be walked without an index.
   */
  async putVersion(input: VersionInput): Promise<WrittenFile> {
    const existing = await this.listVersionFiles(input.connector, input.type, input.id);
    const previous = existing.at(-1) ?? null;

    const version: RecordVersion = {
      format: FORMAT_VERSION,
      connector: input.connector,
      type: input.type,
      id: input.id,
      fetchedAt: input.fetchedAt.toISOString(),
      modifiedAt: input.modifiedAt?.toISOString() ?? null,
      ...(input.apiVersion === undefined ? {} : { apiVersion: input.apiVersion }),
      contentHash: input.contentHash,
      previousVersion: previous,
      deleted: input.deleted ?? false,
      ...(input.deletedKind === undefined ? {} : { deletedKind: input.deletedKind }),
      ...(input.changedBy === undefined ? {} : { changedBy: input.changedBy }),
      data: input.deleted ? null : input.data,
      ...(input.related === undefined ? {} : { related: input.related }),
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    };

    const name = `${timestampForPath(input.fetchedAt)}.json${this.#cipher.suffix}`;
    const path = joinPath(recordDir(input.connector, input.type, input.id), name);

    // Two versions of one record in the same second would collide, and the
    // second would silently replace the first.
    if (await this.#backend.has(path)) {
      throw new VersionExistsError(path);
    }

    return await this.#writeEncrypted(path, toJsonBytes(version));
  }

  /** Every version file name for a record, oldest first. */
  async listVersionFiles(connector: string, type: string, id: string): Promise<string[]> {
    const names: string[] = [];
    for await (const name of this.#backend.listChildren(recordDir(connector, type, id))) {
      if (name.endsWith(".json") || name.endsWith(".json.age")) names.push(name);
    }
    // Names are timestamps, which sort chronologically.
    return names.sort();
  }

  /** Read one version by file name. */
  async readVersion(
    connector: string,
    type: string,
    id: string,
    fileName: string,
  ): Promise<RecordVersion> {
    const path = joinPath(recordDir(connector, type, id), fileName);
    const bytes = await this.#cipher.decrypt(await this.#backend.get(path));
    return parseJson(recordVersionSchema, path, bytes);
  }

  /** The newest stored version of a record, or undefined if there is none. */
  async currentVersion(
    connector: string,
    type: string,
    id: string,
  ): Promise<RecordVersion | undefined> {
    const names = await this.listVersionFiles(connector, type, id);
    const latest = names.at(-1);
    if (latest === undefined) return undefined;
    return await this.readVersion(connector, type, id, latest);
  }

  /**
   * The record as it was at a point in time: the newest version fetched at or
   * before `at`. Returns undefined if the record did not exist then, including
   * when the version in force is a tombstone.
   */
  async versionAt(
    connector: string,
    type: string,
    id: string,
    at: Date,
  ): Promise<RecordVersion | undefined> {
    const names = await this.listVersionFiles(connector, type, id);
    let chosen: string | undefined;
    for (const name of names) {
      if (timestampFromPath(name).getTime() <= at.getTime()) chosen = name;
      else break; // Names are in time order, so nothing later can qualify.
    }
    if (chosen === undefined) return undefined;

    const version = await this.readVersion(connector, type, id, chosen);
    return version.deleted ? undefined : version;
  }

  /** Every connector that has records in this store. */
  async *listConnectors(): AsyncIterable<string> {
    for await (const segment of this.#backend.listChildren("records")) {
      if (segment !== "") yield decodeSegment(segment) ?? segment;
    }
  }

  /** Every type stored for a connector. */
  async *listTypes(connector: string): AsyncIterable<string> {
    const prefix = joinPath("records", encodeSegment(connector));
    for await (const segment of this.#backend.listChildren(prefix)) {
      if (segment !== "") yield decodeSegment(segment) ?? segment;
    }
  }

  /**
   * Every record id stored for a type, as the vendor spells it.
   *
   * Path segments are encoded, so they are decoded on the way out. An id long
   * enough to have been hashed cannot be reversed, so for those the id is read
   * from inside the file, where it is always stored. Returning the encoded
   * form instead would make deletion detection compare an encoded id against a
   * vendor's raw one and call every such record deleted on every run.
   */
  async *listRecordIds(connector: string, type: string): AsyncIterable<string> {
    const prefix = joinPath("records", encodeSegment(connector), encodeSegment(type));
    for await (const segment of this.#backend.listChildren(prefix)) {
      if (segment === "") continue;

      const decoded = decodeSegment(segment);
      if (decoded !== undefined) {
        yield decoded;
        continue;
      }

      const dir = joinPath(prefix, segment);
      const names: string[] = [];
      for await (const name of this.#backend.listChildren(dir)) {
        if (name.endsWith(".json") || name.endsWith(".json.age")) names.push(name);
      }
      const latest = names.sort().at(-1);
      if (latest === undefined) continue;

      const path = joinPath(dir, latest);
      const bytes = await this.#cipher.decrypt(await this.#backend.get(path));
      yield parseJson(recordVersionSchema, path, bytes).id;
    }
  }

  // Attachments

  /** Store an attachment, addressed by its content hash. Identical bytes are stored once. */
  async putBlob(bytes: Uint8Array): Promise<{ sha256: string; written: WrittenFile | undefined }> {
    const sha256 = hashBytes(bytes);
    const path = blobPath(sha256, this.#cipher.enabled);
    if (await this.#backend.has(path)) return { sha256, written: undefined };
    return { sha256, written: await this.#writeEncrypted(path, bytes) };
  }

  async getBlob(sha256: string): Promise<Uint8Array> {
    const path = blobPath(sha256, this.#cipher.enabled);
    return await this.#cipher.decrypt(await this.#backend.get(path));
  }

  // Configuration

  /**
   * Write a configuration snapshot: pipelines, property definitions, issue
   * types, statuses. Encrypted like a record, because a property definition
   * can name a customer and a status can name an internal process.
   */
  async putConfig(
    connector: string,
    fetchedAt: Date,
    name: string,
    data: unknown,
  ): Promise<WrittenFile> {
    const path = configPath(connector, fetchedAt, name, this.#cipher.enabled);
    return await this.#writeEncrypted(path, toJsonBytes(data));
  }

  // Runs

  /**
   * Write a run's manifest, linking it to the previous run.
   *
   * Manifests are never encrypted: they hold paths, checksums and counts, not
   * record contents, and `verify` must work without the private key.
   */
  async putManifest(manifest: Manifest): Promise<void> {
    const path = joinPath(runDir(manifest.runId), "manifest.json");
    await this.#backend.put(path, toJsonBytes(manifest));
  }

  async readManifest(runId: string): Promise<Manifest> {
    const path = joinPath(runDir(runId), "manifest.json");
    return parseJson(manifestSchema, path, await this.#backend.get(path));
  }

  /** Run ids in the store, oldest first. Run ids are timestamps, so they sort that way. */
  async listRunIds(): Promise<string[]> {
    const ids: string[] = [];
    for await (const name of this.#backend.listChildren("runs")) ids.push(name);
    return ids.sort();
  }

  async lastRunId(): Promise<string | undefined> {
    return (await this.listRunIds()).at(-1);
  }

  /** The hash of a run's manifest, which the next run records to form the chain. */
  async manifestHash(runId: string): Promise<string> {
    const path = joinPath(runDir(runId), "manifest.json");
    return hashBytes(await this.#backend.get(path));
  }

  /** Write a run's report, change list or alerts. Never encrypted, like the manifest. */
  async putRunFile(runId: string, name: string, bytes: Uint8Array): Promise<void> {
    await this.#backend.put(joinPath(runDir(runId), name), bytes);
  }

  // Connector state

  /**
   * Where a connector resumes from. Undefined before its first run.
   *
   * Not encrypted: cursors are timestamps and ids, not record contents, and a
   * run must be able to resume without the private key being present.
   */
  async readState(connector: string): Promise<ConnectorState | undefined> {
    const path = statePath(connector);
    try {
      return parseJson(connectorStateSchema, path, await this.#backend.get(path));
    } catch (error) {
      if (error instanceof NotFoundError) return undefined;
      throw error;
    }
  }

  /**
   * Save a connector's cursors.
   *
   * Only ever called after the versions those cursors cover are written. A
   * cursor saved first would make an interrupted run skip the records it had
   * not yet stored, and no later run would go back for them.
   */
  async putState(state: ConnectorState): Promise<void> {
    await this.#backend.put(statePath(state.connector), toJsonBytes(state));
  }

  // Internals

  async #writeEncrypted(path: string, plaintext: Uint8Array): Promise<WrittenFile> {
    const bytes = await this.#cipher.encrypt(plaintext);
    await this.#backend.put(path, bytes);
    // The manifest records the bytes as stored, so `verify` can check a store
    // without needing the private key.
    return { path, sha256: hashBytes(bytes), size: bytes.length };
  }
}

export class StoreExistsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreExistsError";
  }
}

export class NoStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoStoreError";
  }
}

export class VersionExistsError extends Error {
  constructor(readonly path: string) {
    super(`a version already exists at ${path}; two runs in the same second would overwrite it`);
    this.name = "VersionExistsError";
  }
}
