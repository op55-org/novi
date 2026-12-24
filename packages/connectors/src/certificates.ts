import { X509Certificate } from "node:crypto";

/** One certificate as PEM writes it. */
const CERTIFICATE = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g;

const HOW =
  "Paste only the authority's certificate: the text from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----.";

/**
 * Why `text`, given for the control labelled `label`, is not certificates
 * in PEM and nothing else, in words for whoever pasted it; null where it
 * is. A private key pasted beside a certificate, or for one, is so refused
 * before anything keeps it. The words hold nothing of the text.
 */
export function certificatesProblem(text: string, label: string): string | null {
  if (/PRIVATE[ -](?:KEY|LINES)/i.test(text)) {
    return `${label} holds a private key, which Novi does not need. ${HOW}`;
  }
  const certificates = text.match(CERTIFICATE) ?? [];
  if (certificates.length === 0 || text.replace(CERTIFICATE, "").trim() !== "") {
    return `${label} must be certificates in PEM format and nothing else. ${HOW}`;
  }
  for (const certificate of certificates) {
    try {
      new X509Certificate(certificate);
    } catch {
      return `${label} holds a certificate Novi cannot read: it may have been cut short. ${HOW}`;
    }
  }
  return null;
}
