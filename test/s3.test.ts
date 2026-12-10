import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeS3 } from "./fakes/s3.js";
import { NotFoundError } from "../src/store/backend.js";
import { S3Backend, S3Error } from "../src/store/s3.js";
import { canonicalRequestFor, encodeRfc3986, signRequest } from "../src/store/sigv4.js";
import { PlaintextCipher } from "../src/store/cipher.js";
import { Store } from "../src/store/store.js";
import { RunLock } from "../src/store/lock.js";

let fake: FakeS3;

beforeEach(async () => {
  fake = new FakeS3();
  await fake.start();
});

afterEach(async () => {
  await fake.stop();
});

function backend(options: Partial<ConstructorParameters<typeof S3Backend>[0]> = {}): S3Backend {
  return new S3Backend({
    bucket: "backups",
    region: fake.region,
    credentials: { accessKeyId: fake.accessKeyId, secretAccessKey: fake.secretAccessKey },
    endpoint: fake.url,
    sleep: () => Promise.resolve(),
    ...options,
  });
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

async function drain<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
}

describe("SigV4", () => {
  const credentials = {
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  };
  const at = new Date("2026-03-04T12:30:45.000Z");

  it("produces an authorization header with the scope and signed headers", () => {
    const headers = signRequest(
      { method: "GET", url: "https://backups.s3.eu-west-2.amazonaws.com/a/b.json", headers: {} },
      { credentials, region: "eu-west-2", now: at },
    );

    expect(headers.authorization).toContain("AWS4-HMAC-SHA256");
    expect(headers.authorization).toContain("Credential=AKIDEXAMPLE/20260304/eu-west-2/s3/aws4_request");
    expect(headers.authorization).toMatch(/Signature=[0-9a-f]{64}$/);
    expect(headers["x-amz-date"]).toBe("20260304T123045Z");
  });

  it("is deterministic for the same request and time", () => {
    const request = { method: "GET", url: "https://b.s3.eu-west-2.amazonaws.com/k", headers: {} };
    const a = signRequest(request, { credentials, region: "eu-west-2", now: at });
    const b = signRequest(request, { credentials, region: "eu-west-2", now: at });
    expect(a.authorization).toBe(b.authorization);
  });

  it("changes when anything about the request changes", () => {
    const base = { method: "GET", url: "https://b.s3.eu-west-2.amazonaws.com/k", headers: {} };
    const signed = signRequest(base, { credentials, region: "eu-west-2", now: at });

    const others = [
      signRequest({ ...base, method: "PUT" }, { credentials, region: "eu-west-2", now: at }),
      signRequest({ ...base, url: `${base.url}2` }, { credentials, region: "eu-west-2", now: at }),
      signRequest(base, { credentials, region: "us-east-1", now: at }),
      signRequest(base, { credentials, region: "eu-west-2", now: new Date(at.getTime() + 1000) }),
      signRequest(base, {
        credentials: { ...credentials, secretAccessKey: "other" },
        region: "eu-west-2",
        now: at,
      }),
    ];

    for (const other of others) {
      expect(other.authorization).not.toBe(signed.authorization);
    }
  });

  it("hashes the body, so two bodies do not share a signature", () => {
    const one = signRequest(
      { method: "PUT", url: "https://b.s3.eu-west-2.amazonaws.com/k", headers: {}, body: bytes("a") },
      { credentials, region: "eu-west-2", now: at },
    );
    const two = signRequest(
      { method: "PUT", url: "https://b.s3.eu-west-2.amazonaws.com/k", headers: {}, body: bytes("b") },
      { credentials, region: "eu-west-2", now: at },
    );

    expect(one["x-amz-content-sha256"]).not.toBe(two["x-amz-content-sha256"]);
    expect(one.authorization).not.toBe(two.authorization);
  });

  it("builds the canonical request in the documented order and form", () => {
    const canonical = canonicalRequestFor(
      {
        method: "get",
        url: "https://b.s3.eu-west-2.amazonaws.com/some/key.json?b=2&a=1",
        headers: { Host: "b.s3.eu-west-2.amazonaws.com", "X-Amz-Date": "20260304T123045Z" },
      },
      "PAYLOADHASH",
    );

    expect(canonical.split("\n")).toEqual([
      "GET",
      "/some/key.json",
      // Query parameters sorted by name.
      "a=1&b=2",
      // Headers lower-cased and sorted, one per line, trailing newline.
      "host:b.s3.eu-west-2.amazonaws.com",
      "x-amz-date:20260304T123045Z",
      "",
      "host;x-amz-date",
      "PAYLOADHASH",
    ]);
  });

  it("encodes a key's spaces and brackets the way S3 expects", () => {
    // encodeURIComponent leaves !'()* alone; AWS does not, and a mismatch
    // means every request for such a key fails to verify.
    expect(encodeRfc3986("a b")).toBe("a%20b");
    expect(encodeRfc3986("x(1)")).toBe("x%281%29");
    expect(encodeRfc3986("it's")).toBe("it%27s");
  });

  it("includes a session token in the signed headers when there is one", () => {
    const headers = signRequest(
      { method: "GET", url: "https://b.s3.eu-west-2.amazonaws.com/k", headers: {} },
      {
        credentials: { ...credentials, sessionToken: "session-token-value" },
        region: "eu-west-2",
        now: at,
      },
    );

    expect(headers["x-amz-security-token"]).toBe("session-token-value");
    expect(headers.authorization).toContain("x-amz-security-token");
  });
});

describe("S3Backend", () => {
  it("writes and reads an object", async () => {
    const s3 = backend();
    await s3.put("store.json", bytes('{"a":1}'));
    expect(text(await s3.get("store.json"))).toBe('{"a":1}');
  });

  it("signs every request", async () => {
    const s3 = backend();
    await s3.put("a", bytes("1"));
    await s3.get("a");
    await s3.has("a");

    expect(fake.unsignedRequests).toBe(0);
    expect(fake.badSignatures).toBe(0);
  });

  it("raises NotFoundError for a missing object, as a local store does", async () => {
    await expect(backend().get("absent")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("reports whether an object exists without downloading it", async () => {
    const s3 = backend();
    await s3.put("a", bytes("1"));

    expect(await s3.has("a")).toBe(true);
    expect(await s3.has("b")).toBe(false);
    expect(fake.requests.some((r) => r.method === "HEAD")).toBe(true);
  });

  it("writes conditionally, so only one of two racing writers wins", async () => {
    const s3 = backend();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => s3.putIfAbsent("lock.json", bytes(String(i)))),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("refuses a bucket that does not support conditional writes", async () => {
    fake.noConditionalWrites = true;
    await expect(backend().putIfAbsent("lock.json", bytes("x"))).rejects.toThrow(
      /does not support conditional writes/,
    );
  });

  it("refuses a bucket whose conditional writes do not actually work", async () => {
    // A store that accepts If-None-Match and ignores it is worse than one that
    // rejects it: the lock would appear to work and would not.
    fake.brokenConditionalWrites = true;
    await expect(backend().checkCapabilities()).rejects.toThrow(/could hold the lock at once/);
  });

  it("passes the capability check against a correct bucket, leaving nothing behind", async () => {
    const s3 = backend();
    await s3.checkCapabilities();
    expect([...fake.objects.keys()]).toEqual([]);
  });

  it("deletes, and deleting something absent is not an error", async () => {
    const s3 = backend();
    await s3.put("a", bytes("1"));
    await s3.delete("a");
    await s3.delete("a");
    expect(await s3.has("a")).toBe(false);
  });

  it("lists every object under a prefix in lexical order", async () => {
    const s3 = backend();
    for (const name of ["c", "a", "b"]) await s3.put(`records/${name}`, bytes(name));
    await s3.put("other/x", bytes("x"));

    expect(await drain(s3.list("records"))).toEqual(["records/a", "records/b", "records/c"]);
  });

  it("pages through more objects than fit in one response", async () => {
    const s3 = backend();
    for (let i = 0; i < 25; i += 1) {
      await s3.put(`r/${String(i).padStart(3, "0")}`, bytes("x"));
    }

    // The fake honours max-keys, so this exercises the continuation token.
    const listed = await drain(s3.list("r"));
    expect(listed).toHaveLength(25);
    expect([...listed].sort()).toEqual(listed);
  });

  it("lists immediate children without their contents", async () => {
    const s3 = backend();
    await s3.put("records/hubspot/deals/d1/v1.json", bytes("x"));
    await s3.put("records/hubspot/deals/d2/v1.json", bytes("x"));
    await s3.put("records/hubspot/contacts/c1/v1.json", bytes("x"));

    expect(await drain(s3.listChildren("records/hubspot"))).toEqual(["contacts", "deals"]);
    expect(await drain(s3.listChildren("records/hubspot/deals"))).toEqual(["d1", "d2"]);
  });

  it("keeps stores apart when a prefix is configured", async () => {
    const one = backend({ prefix: "team-a" });
    const two = backend({ prefix: "team-b" });

    await one.put("store.json", bytes("one"));
    await two.put("store.json", bytes("two"));

    expect(text(await one.get("store.json"))).toBe("one");
    expect(text(await two.get("store.json"))).toBe("two");
    // The prefix is internal: callers see the path they asked for.
    expect(await drain(one.list(""))).toEqual(["store.json"]);
  });

  it("retries a throttled request and signs the retry afresh", async () => {
    const s3 = backend();
    fake.failNext(503, 2);

    await s3.put("a", bytes("1"));

    expect(text(await s3.get("a"))).toBe("1");
    expect(fake.badSignatures).toBe(0);
  });

  it("gives up on a request that keeps failing", async () => {
    const s3 = backend({ maxAttempts: 2 });
    fake.failNext(500, 10);
    await expect(s3.get("a")).rejects.toBeInstanceOf(S3Error);
  });

  it("keeps the access key out of its description, which goes into reports", () => {
    const description = backend({ prefix: "team-a" }).description;
    expect(description).toContain("backups");
    expect(description).not.toContain(fake.accessKeyId);
    expect(description).not.toContain(fake.secretAccessKey);
  });

  it("refuses a configuration with no bucket rather than guessing one", () => {
    expect(() =>
      new S3Backend({
        bucket: "  ",
        region: "eu-west-2",
        credentials: { accessKeyId: "a", secretAccessKey: "b" },
      }),
    ).toThrow(/bucket name is required/);
  });
});

describe("a store on S3", () => {
  it("behaves like a store on disk", async () => {
    const s3 = backend();
    const store = await Store.create(s3, new PlaintextCipher(), {
      createdBy: "test",
      now: new Date("2026-04-01T00:00:00.000Z"),
    });

    await store.putVersion({
      connector: "hubspot",
      type: "deals",
      id: "d1",
      fetchedAt: new Date("2026-04-01T00:00:01.000Z"),
      contentHash: "sha256:" + "a".repeat(64),
      data: { properties: { dealname: "Acme" } },
    });

    const current = await store.currentVersion("hubspot", "deals", "d1");
    expect((current?.data as { properties: { dealname: string } }).properties.dealname).toBe("Acme");

    expect(await drain(store.listRecordIds("hubspot", "deals"))).toEqual(["d1"]);
  });

  it("will not let two runs hold the lock at once", async () => {
    const s3 = backend();
    const first = new RunLock(s3, "run-1");
    await first.acquire();

    await expect(new RunLock(s3, "run-2").acquire()).rejects.toThrow(/another run holds the lock/);

    await first.release();
    await expect(new RunLock(s3, "run-3").acquire()).resolves.toBeUndefined();
  });

  it("refuses to create a store where one already exists", async () => {
    const s3 = backend();
    await Store.create(s3, new PlaintextCipher(), { createdBy: "test" });
    await expect(Store.create(s3, new PlaintextCipher(), { createdBy: "test" })).rejects.toThrow(
      /already exists/,
    );
  });
});
