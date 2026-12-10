import { hostname } from "node:os";
import type { Backend } from "./backend.js";
import { NotFoundError } from "./backend.js";
import type { Lock } from "../core/format.js";
import { lockSchema, parseJson, toJsonBytes } from "../core/format.js";

const LOCK_PATH = "lock.json";

/** How long a lock may go without a refresh before another run may take it over. */
export const DEFAULT_STALE_AFTER_MS = 60 * 60 * 1000;

/** How often a held lock is refreshed while a run is working. */
export const DEFAULT_REFRESH_EVERY_MS = 60 * 1000;

export interface LockOptions {
  staleAfterMs?: number;
  refreshEveryMs?: number;
  now?: () => Date;
}

/**
 * One run at a time per store.
 *
 * Two runs writing at once would interleave versions and manifests, and each
 * would advance cursors past records the other had not written. The lock is a
 * single object created with an exclusive write, so only one run can hold it.
 *
 * A run that dies leaves its lock behind, so a lock that has not been
 * refreshed for a while can be taken over. The takeover is reported rather
 * than silent, because it means a previous run ended badly.
 */
export class RunLock {
  readonly #backend: Backend;
  readonly #runId: string;
  readonly #staleAfterMs: number;
  readonly #refreshEveryMs: number;
  readonly #now: () => Date;

  #timer: NodeJS.Timeout | undefined;
  #held = false;
  #tookOverFrom: Lock | undefined;

  constructor(backend: Backend, runId: string, options: LockOptions = {}) {
    this.#backend = backend;
    this.#runId = runId;
    this.#staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.#refreshEveryMs = options.refreshEveryMs ?? DEFAULT_REFRESH_EVERY_MS;
    this.#now = options.now ?? (() => new Date());
  }

  get held(): boolean {
    return this.#held;
  }

  /** The lock this run took over, if it did. Non-null means a previous run ended badly. */
  get tookOverFrom(): Lock | undefined {
    return this.#tookOverFrom;
  }

  /**
   * Take the lock, or throw {@link LockedError}.
   *
   * `keepAlive` starts a timer that refreshes the lock while the run works.
   * It is off by default so tests stay deterministic.
   */
  async acquire(options: { keepAlive?: boolean } = {}): Promise<void> {
    if (!(await this.#tryWrite())) {
      const existing = await this.#read();

      if (existing === undefined) {
        // It was released between the failed write and the read.
        if (!(await this.#tryWrite())) throw new LockedError(undefined);
      } else if (this.#isStale(existing)) {
        await this.#takeOver(existing);
      } else {
        throw new LockedError(existing);
      }
    }

    this.#held = true;
    if (options.keepAlive === true) this.#startKeepAlive();
  }

  /** Update the refresh time, so other runs can tell this one is alive. */
  async refresh(): Promise<void> {
    if (!this.#held) return;
    const current = await this.#read();
    // If another run took this lock over, this run must not write over it.
    if (current === undefined || current.runId !== this.#runId) {
      this.#held = false;
      this.#stopKeepAlive();
      throw new LockLostError(this.#runId, current?.runId);
    }
    await this.#backend.put(LOCK_PATH, toJsonBytes({ ...current, refreshedAt: this.#now().toISOString() }));
  }

  /** Release the lock. Safe to call when it is not held, so it can live in a finally block. */
  async release(): Promise<void> {
    this.#stopKeepAlive();
    if (!this.#held) return;
    this.#held = false;

    // Only remove the lock if it is still this run's: another run may have
    // taken it over after deciding this one was stale.
    const current = await this.#read();
    if (current?.runId === this.#runId) await this.#backend.delete(LOCK_PATH);
  }

  async #tryWrite(): Promise<boolean> {
    const now = this.#now().toISOString();
    const lock: Lock = {
      runId: this.#runId,
      host: hostname(),
      pid: process.pid,
      acquiredAt: now,
      refreshedAt: now,
    };
    return await this.#backend.putIfAbsent(LOCK_PATH, toJsonBytes(lock));
  }

  async #takeOver(stale: Lock): Promise<void> {
    await this.#backend.delete(LOCK_PATH);
    if (!(await this.#tryWrite())) {
      // Another run won the race to take over. It holds the lock, so this one stops.
      throw new LockedError(await this.#read());
    }
    this.#tookOverFrom = stale;
  }

  async #read(): Promise<Lock | undefined> {
    try {
      return parseJson(lockSchema, LOCK_PATH, await this.#backend.get(LOCK_PATH));
    } catch (error) {
      if (error instanceof NotFoundError) return undefined;
      throw error;
    }
  }

  #isStale(lock: Lock): boolean {
    const age = this.#now().getTime() - Date.parse(lock.refreshedAt);
    return age > this.#staleAfterMs;
  }

  #startKeepAlive(): void {
    this.#timer = setInterval(() => {
      void this.refresh().catch(() => {
        // A lost lock surfaces on the next store write; the timer stops itself.
        this.#stopKeepAlive();
      });
    }, this.#refreshEveryMs);
    // Do not hold the process open just for the refresh timer.
    this.#timer.unref?.();
  }

  #stopKeepAlive(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }
}

/** Thrown when another run holds the lock. */
export class LockedError extends Error {
  constructor(readonly heldBy: Lock | undefined) {
    super(
      heldBy === undefined
        ? "another run holds the lock on this store"
        : `another run holds the lock on this store: run ${heldBy.runId} on ${heldBy.host} (pid ${heldBy.pid}), last seen ${heldBy.refreshedAt}`,
    );
    this.name = "LockedError";
  }
}

/** Thrown when a run's lock was taken over while it was working. */
export class LockLostError extends Error {
  constructor(
    readonly runId: string,
    readonly nowHeldBy: string | undefined,
  ) {
    super(
      `run ${runId} lost its lock on this store${nowHeldBy === undefined ? "" : `; run ${nowHeldBy} holds it now`}`,
    );
    this.name = "LockLostError";
  }
}
