import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openLocalBackend } from "../src/store/local.js";
import type { LocalBackend } from "../src/store/local.js";
import { AgeCipher, PlaintextCipher, generateKeyPair } from "../src/store/cipher.js";
import { NoStoreError, Store, StoreExistsError, VersionExistsError } from "../src/store/store.js";
import { contentHash } from "../src/core/hash.js";
import { FormatError } from "../src/core/format.js";
import type { Manifest } from "../src/core/format.js";

const at = (iso: string): Date => new Date(iso);

function deal(amount: number) {
  return { id: "1844", properties: { dealname: "Acme", amount: String(amount) } };
}

describe("Store", () => {
  let root: string;
  let backend: LocalBackend;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "saas-backup-store-"));
    backend = await openLocalBackend(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const newStore = async (): Promise<Store> =>
    await Store.create(backend, new PlaintextCipher(), { createdBy: "test" });

  describe("create and open", () => {
    it("records the format, an id and who made it", async () => {
      const store = await newStore();
      expect(store.info.format).toBe(1);
      expect(store.info.storeId).toMatch(/^[0-9a-f-]{36}$/);
      expect(store.info.createdBy).toBe("test");
    });

    it("refuses to overwrite an existing store", async () => {
      await newStore();
      await expect(newStore()).rejects.toThrow(StoreExistsError);
    });

    it("reopens a store that exists", async () => {
      const created = await newStore();
      const opened = await Store.open(backend, new PlaintextCipher());
      expect(opened.info.storeId).toBe(created.info.storeId);
    });

    it("explains that there is no store rather than failing obscurely", async () => {
      await expect(Store.open(backend, new PlaintextCipher())).rejects.toThrow(NoStoreError);
    });

    it("never writes a private key into the store", async () => {
      const { identity, recipient } = await generateKeyPair();
      const store = await Store.create(backend, new AgeCipher({ recipients: [recipient], identities: [identity] }), {
        createdBy: "test",
        recipients: [recipient],
      });
      const written = JSON.stringify(store.info);
      expect(written).toContain(recipient);
      expect(written).not.toContain(identity);
    });

    it("refuses to open an encrypted store without a key, instead of reading rubbish", async () => {
      const { recipient } = await generateKeyPair();
      await Store.create(backend, new AgeCipher({ recipients: [recipient] }), {
        createdBy: "test",
        recipients: [recipient],
      });
      await expect(Store.open(backend, new PlaintextCipher())).rejects.toThrow(NoStoreError);
    });

    it("refuses to open a plaintext store with a key configured", async () => {
      await newStore();
      const { recipient } = await generateKeyPair();
      await expect(Store.open(backend, new AgeCipher({ recipients: [recipient] }))).rejects.toThrow(
        NoStoreError,
      );
    });
  });

  describe("record versions", () => {
    it("writes a version and reads it back unchanged", async () => {
      const store = await newStore();
      const data = deal(100);
      await store.putVersion({
        connector: "hubspot",
        type: "deal",
        id: "1844",
        fetchedAt: at("2026-12-09T06:00:12Z"),
        modifiedAt: at("2026-12-08T22:14:03Z"),
        contentHash: contentHash(data),
        data,
      });

      const current = await store.currentVersion("hubspot", "deal", "1844");
      expect(current?.data).toEqual(data);
      expect(current?.modifiedAt).toBe("2026-12-08T22:14:03.000Z");
      expect(current?.previousVersion).toBeNull();
    });

    it("links each version to the one before it", async () => {
      const store = await newStore();
      await store.putVersion({ ...base(deal(100)), fetchedAt: at("2026-12-09T06:00:00Z") });
      await store.putVersion({ ...base(deal(0)), fetchedAt: at("2026-12-10T06:00:00Z") });

      const current = await store.currentVersion("hubspot", "deal", "1844");
      expect(current?.previousVersion).toBe("2026-12-09T06-00-00Z.json");
      const previous = await store.readVersion("hubspot", "deal", "1844", current!.previousVersion!);
      expect(previous.previousVersion).toBeNull();
    });

    it("refuses two versions in the same second rather than silently replacing one", async () => {
      const store = await newStore();
      await store.putVersion({ ...base(deal(100)), fetchedAt: at("2026-12-09T06:00:00Z") });
      await expect(
        store.putVersion({ ...base(deal(0)), fetchedAt: at("2026-12-09T06:00:00Z") }),
      ).rejects.toThrow(VersionExistsError);
    });

    it("stores the vendor's record unmodified", async () => {
      const store = await newStore();
      const odd = { id: "1", properties: { weird: null, nested: { "a.b": [1, { c: true }] } } };
      await store.putVersion({ ...base(odd), fetchedAt: at("2026-12-09T06:00:00Z") });
      expect((await store.currentVersion("hubspot", "deal", "1844"))?.data).toEqual(odd);
    });

    it("stores a tombstone with no data when a record is gone", async () => {
      const store = await newStore();
      await store.putVersion({
        ...base(deal(100)),
        fetchedAt: at("2026-12-09T06:00:00Z"),
      });
      await store.putVersion({
        ...base(deal(100)),
        fetchedAt: at("2026-12-10T06:00:00Z"),
        deleted: true,
        deletedKind: "confirmed",
      });

      const current = await store.currentVersion("hubspot", "deal", "1844");
      expect(current?.deleted).toBe(true);
      expect(current?.deletedKind).toBe("confirmed");
      expect(current?.data).toBeNull();
    });

    it("keeps the actor when the vendor reports one", async () => {
      const store = await newStore();
      await store.putVersion({
        ...base(deal(0)),
        fetchedAt: at("2026-12-09T06:00:00Z"),
        changedBy: { type: "integration", id: "4410921", label: "Acme Sync" },
      });
      expect((await store.currentVersion("hubspot", "deal", "1844"))?.changedBy?.label).toBe("Acme Sync");
    });

    it("lists ids stored for a type", async () => {
      const store = await newStore();
      for (const id of ["1844", "2955"]) {
        await store.putVersion({ ...base(deal(1)), id, fetchedAt: at("2026-12-09T06:00:00Z") });
      }
      const ids: string[] = [];
      for await (const id of store.listRecordIds("hubspot", "deal")) ids.push(id);
      expect(ids).toEqual(["1844", "2955"]);
    });
  });

  describe("point-in-time reads", () => {
    const build = async (store: Store): Promise<void> => {
      await store.putVersion({ ...base(deal(100)), fetchedAt: at("2026-12-01T06:00:00Z") });
      await store.putVersion({ ...base(deal(250)), fetchedAt: at("2026-12-05T06:00:00Z") });
      await store.putVersion({ ...base(deal(0)), fetchedAt: at("2026-12-09T06:00:00Z") });
    };

    it("returns the version in force at a time", async () => {
      const store = await newStore();
      await build(store);
      const version = await store.versionAt("hubspot", "deal", "1844", at("2026-12-07T00:00:00Z"));
      expect((version?.data as ReturnType<typeof deal>).properties.amount).toBe("250");
    });

    it("returns the exact version when the time matches a run", async () => {
      const store = await newStore();
      await build(store);
      const version = await store.versionAt("hubspot", "deal", "1844", at("2026-12-05T06:00:00Z"));
      expect((version?.data as ReturnType<typeof deal>).properties.amount).toBe("250");
    });

    it("returns nothing from before the record was first seen", async () => {
      const store = await newStore();
      await build(store);
      expect(await store.versionAt("hubspot", "deal", "1844", at("2026-11-01T00:00:00Z"))).toBeUndefined();
    });

    it("returns the newest version for a time after the last run", async () => {
      const store = await newStore();
      await build(store);
      const version = await store.versionAt("hubspot", "deal", "1844", at("2027-06-01T00:00:00Z"));
      expect((version?.data as ReturnType<typeof deal>).properties.amount).toBe("0");
    });

    it("treats a record as absent while a tombstone is in force", async () => {
      const store = await newStore();
      await store.putVersion({ ...base(deal(100)), fetchedAt: at("2026-12-01T06:00:00Z") });
      await store.putVersion({ ...base(deal(100)), fetchedAt: at("2026-12-05T06:00:00Z"), deleted: true });

      expect(await store.versionAt("hubspot", "deal", "1844", at("2026-12-03T00:00:00Z"))).toBeDefined();
      expect(await store.versionAt("hubspot", "deal", "1844", at("2026-12-06T00:00:00Z"))).toBeUndefined();
    });

    it("returns nothing for a record the store never held", async () => {
      const store = await newStore();
      expect(await store.versionAt("hubspot", "deal", "nope", at("2026-12-09T06:00:00Z"))).toBeUndefined();
    });
  });

  describe("encryption", () => {
    it("round-trips a record through age", async () => {
      const { identity, recipient } = await generateKeyPair();
      const cipher = new AgeCipher({ recipients: [recipient], identities: [identity] });
      const store = await Store.create(backend, cipher, { createdBy: "test", recipients: [recipient] });

      const data = deal(100);
      await store.putVersion({ ...base(data), fetchedAt: at("2026-12-09T06:00:00Z") });
      expect((await store.currentVersion("hubspot", "deal", "1844"))?.data).toEqual(data);
    });

    it("writes .age files whose bytes do not contain the record", async () => {
      const { identity, recipient } = await generateKeyPair();
      const store = await Store.create(
        backend,
        new AgeCipher({ recipients: [recipient], identities: [identity] }),
        { createdBy: "test", recipients: [recipient] },
      );
      await store.putVersion({
        ...base({ properties: { email: "ada@example.com" } }),
        fetchedAt: at("2026-12-09T06:00:00Z"),
      });

      const paths: string[] = [];
      for await (const path of backend.list("records")) paths.push(path);
      expect(paths).toEqual(["records/hubspot/deal/1844/2026-12-09T06-00-00Z.json.age"]);
      const raw = new TextDecoder().decode(await backend.get(paths[0]!));
      expect(raw).not.toContain("ada@example.com");
    });
  });

  describe("attachments", () => {
    it("stores and returns bytes", async () => {
      const store = await newStore();
      const bytes = new TextEncoder().encode("%PDF-1.7 synthetic quote");
      const { sha256 } = await store.putBlob(bytes);
      expect(new TextDecoder().decode(await store.getBlob(sha256))).toBe("%PDF-1.7 synthetic quote");
    });

    it("stores identical bytes once", async () => {
      const store = await newStore();
      const bytes = new TextEncoder().encode("same");
      const first = await store.putBlob(bytes);
      const second = await store.putBlob(bytes);
      expect(second.sha256).toBe(first.sha256);
      expect(second.written).toBeUndefined();
    });
  });

  describe("manifests", () => {
    const manifest = (runId: string, previous: Manifest | null, hash: string | null): Manifest => ({
      format: 1,
      runId,
      startedAt: `${runId.replace(/-(\d{2})-(\d{2})Z$/, ":$1:$2Z")}`,
      finishedAt: `${runId.replace(/-(\d{2})-(\d{2})Z$/, ":$1:$2Z")}`,
      tool: "saas-backup test",
      status: "complete",
      previousRunId: previous?.runId ?? null,
      previousManifestHash: hash,
      files: [],
      counts: {},
    });

    it("writes and reads a manifest", async () => {
      const store = await newStore();
      await store.putManifest(manifest("2026-12-09T06-00-00Z", null, null));
      expect((await store.readManifest("2026-12-09T06-00-00Z")).tool).toBe("saas-backup test");
    });

    it("chains runs by the previous manifest's hash", async () => {
      const store = await newStore();
      const first = manifest("2026-12-09T06-00-00Z", null, null);
      await store.putManifest(first);

      const firstHash = await store.manifestHash(first.runId);
      const second = manifest("2026-12-10T06-00-00Z", first, firstHash);
      await store.putManifest(second);

      expect((await store.readManifest(second.runId)).previousManifestHash).toBe(firstHash);
      expect(await store.manifestHash(first.runId)).toBe(firstHash);
    });

    it("lists runs oldest first and reports the latest", async () => {
      const store = await newStore();
      for (const runId of ["2026-12-10T06-00-00Z", "2026-12-09T06-00-00Z"]) {
        await store.putManifest(manifest(runId, null, null));
      }
      expect(await store.listRunIds()).toEqual(["2026-12-09T06-00-00Z", "2026-12-10T06-00-00Z"]);
      expect(await store.lastRunId()).toBe("2026-12-10T06-00-00Z");
    });

    it("leaves the manifest unencrypted, so verify works without the private key", async () => {
      const { identity, recipient } = await generateKeyPair();
      const store = await Store.create(
        backend,
        new AgeCipher({ recipients: [recipient], identities: [identity] }),
        { createdBy: "test", recipients: [recipient] },
      );
      await store.putManifest(manifest("2026-12-09T06-00-00Z", null, null));
      const raw = new TextDecoder().decode(await backend.get("runs/2026-12-09T06-00-00Z/manifest.json"));
      expect(raw).toContain('"runId"');
    });
  });

  describe("format validation", () => {
    it("refuses a record version written in a newer format", async () => {
      const store = await newStore();
      await backend.put(
        "records/hubspot/deal/1844/2026-12-09T06-00-00Z.json",
        new TextEncoder().encode(JSON.stringify({ format: 99, id: "1844" })),
      );
      await expect(store.currentVersion("hubspot", "deal", "1844")).rejects.toThrow(/format version 99/);
    });

    it("refuses a record version that is not valid JSON", async () => {
      const store = await newStore();
      await backend.put(
        "records/hubspot/deal/1844/2026-12-09T06-00-00Z.json",
        new TextEncoder().encode("{ truncated"),
      );
      await expect(store.currentVersion("hubspot", "deal", "1844")).rejects.toThrow(FormatError);
    });

    it("refuses a record version missing required fields", async () => {
      const store = await newStore();
      await backend.put(
        "records/hubspot/deal/1844/2026-12-09T06-00-00Z.json",
        new TextEncoder().encode(JSON.stringify({ format: 1, id: "1844" })),
      );
      await expect(store.currentVersion("hubspot", "deal", "1844")).rejects.toThrow(FormatError);
    });
  });
});

function base(data: unknown) {
  return {
    connector: "hubspot",
    type: "deal",
    id: "1844",
    contentHash: contentHash(data),
    data,
  };
}
