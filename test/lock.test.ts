import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openLocalBackend } from "../src/store/local.js";
import type { LocalBackend } from "../src/store/local.js";
import { DEFAULT_STALE_AFTER_MS, LockLostError, LockedError, RunLock } from "../src/store/lock.js";

describe("RunLock", () => {
  let root: string;
  let backend: LocalBackend;
  let clock: Date;

  const now = (): Date => clock;
  const advance = (ms: number): void => {
    clock = new Date(clock.getTime() + ms);
  };
  const lockFor = (runId: string): RunLock => new RunLock(backend, runId, { now });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "saas-backup-lock-"));
    backend = await openLocalBackend(root);
    clock = new Date("2026-12-09T06:00:00Z");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("takes a free lock", async () => {
    const lock = lockFor("run-1");
    await lock.acquire();
    expect(lock.held).toBe(true);
    expect(await backend.has("lock.json")).toBe(true);
  });

  it("stops a second run while the first holds it", async () => {
    await lockFor("run-1").acquire();
    await expect(lockFor("run-2").acquire()).rejects.toThrow(LockedError);
  });

  it("says who holds the lock, so an operator can find the run", async () => {
    await lockFor("run-1").acquire();
    await expect(lockFor("run-2").acquire()).rejects.toThrow(/run run-1 on .+ \(pid \d+\)/);
  });

  it("frees the lock on release", async () => {
    const first = lockFor("run-1");
    await first.acquire();
    await first.release();

    expect(await backend.has("lock.json")).toBe(false);
    await expect(lockFor("run-2").acquire()).resolves.toBeUndefined();
  });

  it("lets exactly one of many concurrent runs win", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) => lockFor(`run-${index}`).acquire()),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  describe("a run that died", () => {
    it("still blocks another run while its lock looks fresh", async () => {
      await lockFor("run-1").acquire();
      advance(DEFAULT_STALE_AFTER_MS - 1000);
      await expect(lockFor("run-2").acquire()).rejects.toThrow(LockedError);
    });

    it("is taken over once its lock goes stale", async () => {
      await lockFor("run-1").acquire();
      advance(DEFAULT_STALE_AFTER_MS + 1000);

      const second = lockFor("run-2");
      await second.acquire();
      expect(second.held).toBe(true);
    });

    it("reports the takeover, because it means a run ended badly", async () => {
      await lockFor("run-1").acquire();
      advance(DEFAULT_STALE_AFTER_MS + 1000);

      const second = lockFor("run-2");
      await second.acquire();
      expect(second.tookOverFrom?.runId).toBe("run-1");
    });

    it("does not report a takeover for a lock that was free", async () => {
      const lock = lockFor("run-1");
      await lock.acquire();
      expect(lock.tookOverFrom).toBeUndefined();
    });

    it("stays held by a run that keeps refreshing", async () => {
      const first = lockFor("run-1");
      await first.acquire();

      for (let elapsed = 0; elapsed < DEFAULT_STALE_AFTER_MS * 2; elapsed += 60_000) {
        advance(60_000);
        await first.refresh();
      }
      await expect(lockFor("run-2").acquire()).rejects.toThrow(LockedError);
    });
  });

  describe("losing the lock", () => {
    it("tells a run that was taken over, rather than letting it keep writing", async () => {
      const first = lockFor("run-1");
      await first.acquire();
      advance(DEFAULT_STALE_AFTER_MS + 1000);
      await lockFor("run-2").acquire();

      await expect(first.refresh()).rejects.toThrow(LockLostError);
      expect(first.held).toBe(false);
    });

    it("tells a run whose lock vanished", async () => {
      const lock = lockFor("run-1");
      await lock.acquire();
      await backend.delete("lock.json");
      await expect(lock.refresh()).rejects.toThrow(LockLostError);
    });

    it("does not delete a lock another run now holds", async () => {
      const first = lockFor("run-1");
      await first.acquire();
      advance(DEFAULT_STALE_AFTER_MS + 1000);

      const second = lockFor("run-2");
      await second.acquire();
      await first.release();

      // run-2 is still working, so its lock must survive run-1 tidying up.
      expect(await backend.has("lock.json")).toBe(true);
      expect(second.held).toBe(true);
    });
  });

  describe("release", () => {
    it("is safe when the lock was never taken, so it can sit in a finally block", async () => {
      await expect(lockFor("run-1").release()).resolves.toBeUndefined();
    });

    it("is safe to call twice", async () => {
      const lock = lockFor("run-1");
      await lock.acquire();
      await lock.release();
      await expect(lock.release()).resolves.toBeUndefined();
    });
  });

  it("refuses a lock file that is not valid", async () => {
    await backend.put("lock.json", new TextEncoder().encode("{ not json"));
    await expect(lockFor("run-1").acquire()).rejects.toThrow(/not valid for format/);
  });
});
