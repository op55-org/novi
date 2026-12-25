import { X509Certificate } from "node:crypto";

/**
 * The certificates an administrator gave for a provider: what its answers
 * are signed with, and all Novi trusts them by. Several stand side by side
 * while a provider moves from one to the next. A certificate's dates are
 * not judged: it is trusted because it was entered here, and stops being
 * trusted when it is taken out.
 */

export interface Certificate {
  /** As it is kept and shown: a PEM block. */
  pem: string;
  /** The certificate's bytes as base64 without line breaks, as a signature names it. */
  der: string;
  /** Its public key, as PEM: what verifies. */
  key: string;
}

/** Why a text holds no certificates Novi can use, in words for an administrator. */
export class CertificateError extends Error {}

/** The most certificates one provider has: each is tried against a signature that does not verify. */
const MAX_CERTIFICATES = 10;
/** The shortest RSA key a signature is believed from, in bits. */
const MIN_RSA_BITS = 2048;

const BLOCK = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;

/**
 * Reads PEM blocks and nothing beside them, or one certificate's bare
 * base64 as metadata holds it. A text that holds more than whole
 * certificates is refused, beside the blocks or within one, so none is left
 * out without a word. Throws a `CertificateError`.
 */
export function readCertificates(text: string): Certificate[] {
  if (/PRIVATE KEY/.test(text)) {
    throw new CertificateError(
      "This holds a private key. Enter the provider's certificate only; whoever runs the provider should replace that key.",
    );
  }
  const blocks = [...text.matchAll(BLOCK)].map((match) => match[1] ?? "");
  if (blocks.length === 0) return certificatesOf([text]);
  if (text.replace(BLOCK, "").trim() !== "") {
    throw new CertificateError(
      "This holds more than whole certificates: one may be cut short. Enter each from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----, and nothing else.",
    );
  }
  return certificatesOf(blocks);
}

/** Certificates from the base64 of each, which holds that one whole and nothing else. */
export function certificatesOf(encoded: readonly string[]): Certificate[] {
  const found = new Map<string, Certificate>();
  for (const one of encoded) {
    const certificate = certificateOf(one);
    found.set(certificate.der, certificate);
  }
  if (found.size > MAX_CERTIFICATES) {
    throw new CertificateError(
      `Enter at most ${MAX_CERTIFICATES} certificates: those the provider signs with now or next.`,
    );
  }
  return [...found.values()];
}

function certificateOf(encoded: string): Certificate {
  const base64 = encoded.replace(/\s+/g, "");
  const bytes = Buffer.from(base64, "base64");
  let parsed: X509Certificate;
  try {
    // Decoding passes over what is not base64, and over what is left of a character cut short.
    if (bytes.toString("base64") !== base64) throw new Error("Not base64.");
    parsed = new X509Certificate(bytes);
  } catch {
    throw new CertificateError(
      "This is not a certificate Novi can read. Enter it as the provider gives it, from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----.",
    );
  }
  // It is read from the front of the bytes and says nothing of what follows it.
  if (!parsed.raw.equals(bytes)) {
    throw new CertificateError(
      "One block here holds more than the one certificate Novi reads in it. Enter each certificate by itself, from its own -----BEGIN CERTIFICATE----- to its own -----END CERTIFICATE-----.",
    );
  }
  const key = parsed.publicKey;
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (key.asymmetricKeyType !== "rsa" || bits < MIN_RSA_BITS) {
    throw new CertificateError(
      `Novi checks signatures made with an RSA key of at least ${MIN_RSA_BITS} bits, which this certificate does not have. Have the provider sign with one.`,
    );
  }
  const der = parsed.raw.toString("base64");
  return {
    der,
    pem: `-----BEGIN CERTIFICATE-----\n${(der.match(/.{1,64}/g) ?? []).join("\n")}\n-----END CERTIFICATE-----`,
    key: key.export({ type: "spki", format: "pem" }).toString(),
  };
}
