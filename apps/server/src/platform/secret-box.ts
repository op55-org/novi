import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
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
}

const VERSION = "nv1";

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
  };
}
