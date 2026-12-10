import { describe, expect, it } from "vitest";
import { AgeCipher, NoIdentityError, PlaintextCipher, generateKeyPair } from "../src/store/cipher.js";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

describe("AgeCipher", () => {
  it("round-trips a record", async () => {
    const { identity, recipient } = await generateKeyPair();
    const cipher = new AgeCipher({ recipients: [recipient], identities: [identity] });
    const plaintext = bytes(JSON.stringify({ amount: 100 }));
    expect(text(await cipher.decrypt(await cipher.encrypt(plaintext)))).toBe('{"amount":100}');
  });

  it("produces an age file, not the plaintext", async () => {
    const { recipient } = await generateKeyPair();
    const cipher = new AgeCipher({ recipients: [recipient] });
    const ciphertext = await cipher.encrypt(bytes("ada@example.com"));
    expect(text(ciphertext)).toContain("age-encryption.org/v1");
    expect(text(ciphertext)).not.toContain("ada@example.com");
  });

  it("writes backups without being able to read them, which is the point of public-key encryption", async () => {
    const { identity, recipient } = await generateKeyPair();
    // What a backup host holds: the public key only.
    const backupHost = new AgeCipher({ recipients: [recipient] });
    const ciphertext = await backupHost.encrypt(bytes("secret"));
    await expect(backupHost.decrypt(ciphertext)).rejects.toThrow(NoIdentityError);

    // What an operator with the private key can do.
    const operator = new AgeCipher({ recipients: [recipient], identities: [identity] });
    expect(text(await operator.decrypt(ciphertext))).toBe("secret");
  });

  it("refuses a key that cannot open the file", async () => {
    const { recipient } = await generateKeyPair();
    const other = await generateKeyPair();
    const cipher = new AgeCipher({ recipients: [recipient] });
    const wrongKey = new AgeCipher({ recipients: [recipient], identities: [other.identity] });
    await expect(wrongKey.decrypt(await cipher.encrypt(bytes("secret")))).rejects.toThrow();
  });

  it("can encrypt to several recipients, so a second key can also recover the store", async () => {
    const first = await generateKeyPair();
    const second = await generateKeyPair();
    const cipher = new AgeCipher({ recipients: [first.recipient, second.recipient] });
    const ciphertext = await cipher.encrypt(bytes("shared"));

    for (const identity of [first.identity, second.identity]) {
      const reader = new AgeCipher({ recipients: [first.recipient], identities: [identity] });
      expect(text(await reader.decrypt(ciphertext))).toBe("shared");
    }
  });

  it("refuses to be built with no recipient", () => {
    expect(() => new AgeCipher({ recipients: [] })).toThrow(RangeError);
  });

  it("names its files with the age suffix", () => {
    expect(new AgeCipher({ recipients: ["age1x"] }).suffix).toBe(".age");
  });

  it("detects a corrupted file rather than returning wrong bytes", async () => {
    const { identity, recipient } = await generateKeyPair();
    const cipher = new AgeCipher({ recipients: [recipient], identities: [identity] });
    const ciphertext = await cipher.encrypt(bytes("important"));
    const damaged = Uint8Array.from(ciphertext);
    const last = damaged.length - 1;
    damaged[last] = (damaged[last] ?? 0) ^ 0xff;
    await expect(cipher.decrypt(damaged)).rejects.toThrow();
  });
});

describe("PlaintextCipher", () => {
  it("returns the bytes unchanged", async () => {
    const cipher = new PlaintextCipher();
    expect(text(await cipher.decrypt(await cipher.encrypt(bytes("plain"))))).toBe("plain");
  });

  it("adds no suffix and reports that encryption is off", () => {
    const cipher = new PlaintextCipher();
    expect(cipher.suffix).toBe("");
    expect(cipher.enabled).toBe(false);
  });
});

describe("generateKeyPair", () => {
  it("produces an age key pair", async () => {
    const { identity, recipient } = await generateKeyPair();
    expect(identity).toMatch(/^AGE-SECRET-KEY-1/);
    expect(recipient).toMatch(/^age1/);
  });

  it("produces a different pair each time", async () => {
    const first = await generateKeyPair();
    const second = await generateKeyPair();
    expect(first.identity).not.toBe(second.identity);
  });
});
