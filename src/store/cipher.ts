import * as age from "age-encryption";

/**
 * How record bytes are protected at rest.
 *
 * Backups are encrypted to age public keys. The machine running backups holds
 * only the public key, so it can write backups but cannot read earlier ones:
 * stealing the backup host does not give an attacker the archive. The private
 * key is needed only to read or restore, and is kept somewhere else.
 */
export interface Cipher {
  /** Suffix added to encrypted file names, including the dot. Empty when not encrypting. */
  readonly suffix: string;
  /** Whether encryption is active. Used by `check` to warn when it is off. */
  readonly enabled: boolean;
  encrypt(plaintext: Uint8Array): Promise<Uint8Array>;
  /** Throws if no configured identity can open the file. */
  decrypt(ciphertext: Uint8Array): Promise<Uint8Array>;
}

/** Encrypts to one or more age recipients. Decryption needs identities as well. */
export class AgeCipher implements Cipher {
  readonly suffix = ".age";
  readonly enabled = true;

  readonly #recipients: readonly string[];
  readonly #identities: readonly string[];

  constructor(options: { recipients: readonly string[]; identities?: readonly string[] }) {
    if (options.recipients.length === 0) {
      throw new RangeError("encryption needs at least one recipient public key");
    }
    this.#recipients = [...options.recipients];
    this.#identities = [...(options.identities ?? [])];
  }

  async encrypt(plaintext: Uint8Array): Promise<Uint8Array> {
    const encrypter = new age.Encrypter();
    for (const recipient of this.#recipients) encrypter.addRecipient(recipient);
    return await encrypter.encrypt(plaintext);
  }

  async decrypt(ciphertext: Uint8Array): Promise<Uint8Array> {
    if (this.#identities.length === 0) {
      throw new NoIdentityError(
        "this store is encrypted and no private key is configured; set the identity to read it",
      );
    }
    const decrypter = new age.Decrypter();
    for (const identity of this.#identities) decrypter.addIdentity(identity);
    return await decrypter.decrypt(ciphertext, "uint8array");
  }
}

/** Stores bytes as they are. For users whose storage is already encrypted. */
export class PlaintextCipher implements Cipher {
  readonly suffix = "";
  readonly enabled = false;

  encrypt(plaintext: Uint8Array): Promise<Uint8Array> {
    return Promise.resolve(plaintext);
  }

  decrypt(ciphertext: Uint8Array): Promise<Uint8Array> {
    return Promise.resolve(ciphertext);
  }
}

/** Thrown when an encrypted store is opened without a private key. */
export class NoIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoIdentityError";
  }
}

/**
 * Generate a key pair for a new store.
 *
 * The recipient (public key) goes into the store's `store.json` and onto the
 * backup host. The identity (private key) is what the user must keep safe and
 * away from that host; without it the backup cannot be read.
 */
export async function generateKeyPair(): Promise<{ identity: string; recipient: string }> {
  const identity = await age.generateIdentity();
  return { identity, recipient: await age.identityToRecipient(identity) };
}
