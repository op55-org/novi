import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { NoviError } from "@novi/core";

/**
 * Encryption of secrets at rest: data source passwords, sign-in provider
 * secrets, and the like. AES-256-GCM with a fresh 96-bit nonce per value.
 * The record and field a value belongs to are bound in as associated data,
 * so a ciphertext copied to another record or field does not decrypt.
 *
 * A sealed value is one string: `nv1.<key id>.<nonce>.<ciphertext and tag>`,
 * base64url parts. The key id lets several keys be configured (the first
 * encrypts, all decrypt), so a key can be replaced without losing data.
 * Bytes (query results kept outside a server's memory) are sealed the same
 * way, as bytes: a version byte, the key id's 8 bytes, the nonce, then the
 * ciphertext and its tag.
 */

/** What a secret belongs to: `{ entity: "datasource", id, field: "password" }`. */
export interface SecretBinding {
  entity: string;
  id: string;
  field: string;
}

export interface SecretBox {
  /** Encrypts `plaintext` for the record and field in `binding`. */
  seal(plaintext: string, binding: SecretBinding): string;
  /**
   * Decrypts a value sealed for the same binding. Throws a `NoviError` when
   * the value was sealed with a key that is not configured, was changed, or
   * belongs to another record or field.
   */
  open(sealed: string, binding: SecretBinding): string;
  /** Whether `open` would give the value for this binding; false where it would throw. */
  canOpen(sealed: string, binding: SecretBinding): boolean;
  /** Whether the key `sealed` was sealed with is one of this box's; false for text in another form. */
  hasKeyFor(sealed: string): boolean;
  /** Encrypts bytes for the record and field in `binding`. */
  sealBytes(data: Uint8Array, binding: SecretBinding): Buffer;
  /**
   * Decrypts bytes sealed for the same binding; throws a `NoviError` as
   * `open` does.
   */
  openBytes(sealed: Uint8Array, binding: SecretBinding): Buffer;
  /**
   * A keyed digest of `text` for one purpose, as hex: the same on every
   * server with the same first key, and telling nothing of the text to
   * anyone without the key (a guessed statement cannot be checked against it).
   */
  digest(purpose: string, text: string): string;
}

const VERSION = "nv1";
/** The first byte of sealed bytes. */
const BYTES_VERSION = 1;
const KEY_ID_BYTES = 8;

/** A key's id: the first 8 bytes of a hash of it, as hex. It reveals nothing of the key. */
export function keyId(key: Buffer): string {
  return createHash("sha256").update("novi-secret-key-id:").update(key).digest("hex").slice(0, 16);
}

function associatedData(binding: SecretBinding): Buffer {
  return Buffer.from(JSON.stringify([VERSION, binding.entity, binding.id, binding.field]), "utf8");
}

/** A secret box over `keys`, 32 bytes each; the first encrypts. */
export function createSecretBox(keys: readonly Buffer[]): SecretBox {
  if (keys.length === 0) throw new Error("A secret box needs at least one key.");
  for (const key of keys) {
    if (key.length !== 32) throw new Error("Secret keys are 32 bytes.");
  }
  const byId = new Map(keys.map((key) => [keyId(key), key]));
  const current = keys[0]!;
  const currentId = keyId(current);
  const currentIdBytes = Buffer.from(currentId, "hex");
  const digestKeys = new Map<string, Buffer>();
  const digestKey = (purpose: string): Buffer => {
    let key = digestKeys.get(purpose);
    if (!key) {
      key = createHmac("sha256", current).update(`novi-digest:${purpose}`).digest();
      digestKeys.set(purpose, key);
    }
    return key;
  };

  return {
    seal(plaintext, binding) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", current, nonce);
      cipher.setAAD(associatedData(binding));
      const body = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      return [VERSION, currentId, nonce.toString("base64url"), body.toString("base64url")].join(
        ".",
      );
    },

    open(sealed, binding) {
      const parts = sealed.split(".");
      if (parts.length !== 4 || parts[0] !== VERSION) {
        throw new NoviError(
          "internal",
          "A stored secret is in a form this version of Novi does not read.",
        );
      }
      const [, id, nonceText, bodyText] = parts as [string, string, string, string];
      const key = byId.get(id);
      if (!key) {
        throw new NoviError(
          "internal",
          "A stored secret was encrypted with a secret key this server does not have. Set NOVI_SECRET_KEY to the key it was saved with (several keys can be listed, separated by commas, newest first), or enter the secret again.",
        );
      }
      const nonce = Buffer.from(nonceText, "base64url");
      const body = Buffer.from(bodyText, "base64url");
      if (nonce.length !== 12 || body.length < 16) {
        throw new NoviError("internal", "A stored secret is damaged. Enter it again.");
      }
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, nonce);
        decipher.setAAD(associatedData(binding));
        decipher.setAuthTag(body.subarray(body.length - 16));
        return Buffer.concat([
          decipher.update(body.subarray(0, body.length - 16)),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        throw new NoviError(
          "internal",
          "A stored secret could not be decrypted: it was changed, or copied from another record. Enter it again.",
        );
      }
    },

    canOpen(sealed, binding) {
      try {
        this.open(sealed, binding);
        return true;
      } catch {
        return false;
      }
    },

    hasKeyFor(sealed) {
      const [version, id] = sealed.split(".");
      return version === VERSION && id !== undefined && byId.has(id);
    },

    sealBytes(data, binding) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", current, nonce);
      cipher.setAAD(associatedData(binding));
      return Buffer.concat([
        Buffer.from([BYTES_VERSION]),
        currentIdBytes,
        nonce,
        cipher.update(data),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
    },

    openBytes(sealed, binding) {
      const head = 1 + KEY_ID_BYTES + 12;
      if (sealed.length < head + 16 || sealed[0] !== BYTES_VERSION) {
        throw new NoviError(
          "internal",
          "Stored data is in a form this version of Novi does not read.",
        );
      }
      const view = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
      const key = byId.get(view.subarray(1, 1 + KEY_ID_BYTES).toString("hex"));
      if (!key) {
        throw new NoviError(
          "internal",
          "Stored data was encrypted with a secret key this server does not have.",
        );
      }
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          key,
          view.subarray(1 + KEY_ID_BYTES, head),
        );
        decipher.setAAD(associatedData(binding));
        decipher.setAuthTag(view.subarray(view.length - 16));
        return Buffer.concat([
          decipher.update(view.subarray(head, view.length - 16)),
          decipher.final(),
        ]);
      } catch {
        throw new NoviError(
          "internal",
          "Stored data could not be decrypted: it was changed, or copied from another record.",
        );
      }
    },

    digest(purpose, text) {
      return createHmac("sha256", digestKey(purpose)).update(text, "utf8").digest("hex");
    },
  };
}
