/**
 * Where a store's bytes live. A local directory and an S3-compatible bucket
 * both implement this, so the rest of the code never knows which is in use.
 *
 * Paths are always forward-slash separated and relative to the store root,
 * exactly as FORMAT.md spells them, so a store copied from disk to a bucket
 * is the same store.
 */
export interface Backend {
  /** Human-readable location, for logs and error messages. Must not contain credentials. */
  readonly description: string;

  /** Read a whole object. Throws {@link NotFoundError} if it is not there. */
  get(path: string): Promise<Uint8Array>;

  /** Write an object, replacing anything already at that path. */
  put(path: string, bytes: Uint8Array): Promise<void>;

  /**
   * Write an object only if nothing exists at that path.
   * Returns false if something already does.
   *
   * The lock depends on this being atomic: two runs starting at once must not
   * both believe they hold it.
   */
  putIfAbsent(path: string, bytes: Uint8Array): Promise<boolean>;

  /** Whether an object exists. */
  has(path: string): Promise<boolean>;

  /**
   * Every object path under a prefix, in lexical order.
   *
   * Version file names sort chronologically, so callers can rely on the order
   * instead of sorting again.
   */
  list(prefix: string): AsyncIterable<string>;

  /** Immediate child "directory" names under a prefix, without their contents. */
  listChildren(prefix: string): AsyncIterable<string>;

  /** Delete an object. Deleting something that is not there is not an error. */
  delete(path: string): Promise<void>;
}

/** Thrown when a path does not exist. */
export class NotFoundError extends Error {
  constructor(readonly path: string) {
    super(`not found in store: ${path}`);
    this.name = "NotFoundError";
  }
}
