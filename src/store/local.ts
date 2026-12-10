import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { Backend } from "./backend.js";
import { NotFoundError } from "./backend.js";

/** A store held in a local directory: a disk, a mounted volume or a NAS. */
export class LocalBackend implements Backend {
  readonly #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
  }

  get description(): string {
    return this.#root;
  }

  async get(path: string): Promise<Uint8Array> {
    try {
      return await readFile(this.#resolve(path));
    } catch (error) {
      if (isCode(error, "ENOENT") || isCode(error, "EISDIR")) throw new NotFoundError(path);
      throw error;
    }
  }

  /**
   * Written to a temporary name and renamed into place, so a crash midway
   * leaves either the old object or the new one, never a half-written file
   * that would later fail its checksum.
   */
  async put(path: string, bytes: Uint8Array): Promise<void> {
    const target = this.#resolve(path);
    await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeAndSync(temporary, bytes);
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  /**
   * Relies on the operating system's exclusive create, which fails if the file
   * exists. That is what makes the lock safe between two processes.
   */
  async putIfAbsent(path: string, bytes: Uint8Array): Promise<boolean> {
    const target = this.#resolve(path);
    await mkdir(dirname(target), { recursive: true });
    let handle;
    try {
      handle = await open(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
    } catch (error) {
      if (isCode(error, "EEXIST")) return false;
      throw error;
    }
    try {
      await handle.write(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return true;
  }

  async has(path: string): Promise<boolean> {
    try {
      await stat(this.#resolve(path));
      return true;
    } catch (error) {
      if (isCode(error, "ENOENT")) return false;
      throw error;
    }
  }

  async *list(prefix: string): AsyncIterable<string> {
    yield* this.#walk(prefix);
  }

  async *#walk(prefix: string): AsyncIterable<string> {
    let entries;
    try {
      entries = await readdir(this.#resolve(prefix), { withFileTypes: true });
    } catch (error) {
      if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return;
      throw error;
    }
    // Sorted so that version file names, which sort chronologically, arrive in
    // time order on every platform.
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const child = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) yield* this.#walk(child);
      else yield child;
    }
  }

  async *listChildren(prefix: string): AsyncIterable<string> {
    let entries;
    try {
      entries = await readdir(this.#resolve(prefix), { withFileTypes: true });
    } catch (error) {
      if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      yield entry.name;
    }
  }

  async delete(path: string): Promise<void> {
    await rm(this.#resolve(path), { force: true });
  }

  /**
   * Turn a store path into a filesystem path, refusing anything that would
   * escape the store root. Paths are built from encoded segments, so this
   * should never trigger; it is here because a path traversal that did get
   * through would write outside the user's store.
   */
  #resolve(path: string): string {
    if (path.includes("\\")) throw new RangeError(`store paths use forward slashes: ${path}`);
    const target = resolve(this.#root, ...path.split("/").filter((part) => part !== ""));
    if (target !== this.#root && !target.startsWith(this.#root + sep)) {
      throw new RangeError(`path escapes the store root: ${path}`);
    }
    return target;
  }
}

async function writeAndSync(target: string, bytes: Uint8Array): Promise<void> {
  const handle = await open(target, "w");
  try {
    await handle.write(bytes);
    // Durable before the rename, so a power loss cannot leave a renamed file
    // whose contents never reached the disk.
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function isCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === code
  );
}

/** Build a local backend rooted at `root`, creating the directory if needed. */
export async function openLocalBackend(root: string): Promise<LocalBackend> {
  await mkdir(resolve(root), { recursive: true });
  return new LocalBackend(join(resolve(root)));
}
