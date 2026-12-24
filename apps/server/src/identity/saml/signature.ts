import { SignedXml } from "xml-crypto";
import type { Certificate } from "./certificates.ts";
import { type SamlProblem, untrusted } from "./problems.ts";
import {
  attributeOf,
  childrenOf,
  DSIG,
  elementsIn,
  everyElement,
  holdsComment,
  isNamed,
  onlyChild,
  textOf,
} from "./xml.ts";

/**
 * Verifying the signature of an assertion or a response. `xml-crypto` does
 * all of it: the canonical form, the digest, and the signature's value.
 * What is here is what is asked of it, and what is taken from it:
 *
 * - **What a signature may look like** is decided before the library sees
 *   it: over the element it stands in and nothing else (one reference, by
 *   that element's ID), by the two transforms SAML names, and with the
 *   algorithms below. The library is left with no other.
 * - **The key is one an administrator gave.** What the document says of its
 *   own certificate (`KeyInfo`) is never a key; it only tells which words
 *   to refuse with.
 * - **What is read is what was verified**: the canonical text whose digest
 *   the signature covers, as the library returns it. No element of the
 *   document it came in is read after.
 */

const EXCLUSIVE = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

/** RSA with SHA-2, as PKCS #1 v1.5 or PSS. */
export const SIGNATURE_ALGORITHMS: readonly string[] = [
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512",
  "http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1",
];
export const DIGEST_ALGORITHMS: readonly string[] = [
  "http://www.w3.org/2001/04/xmlenc#sha256",
  "http://www.w3.org/2001/04/xmlenc#sha512",
];

/**
 * The canonical text of `element`, once `signature`, which stands in it, is
 * shown to be over all of it and made with the key of one of
 * `certificates`. `xml` is the text both were read from. Throws a
 * `SignInError` for anything else.
 */
export function verifiedText(
  xml: string,
  element: Element,
  signature: Element,
  certificates: readonly Certificate[],
): string {
  checkForm(signature, element);
  for (const { key } of certificates) {
    // One verifier for each: it keeps what earlier checks returned.
    const verifier = new SignedXml({ publicCert: key, getCertFromKeyInfo: () => null });
    verifier.SignatureAlgorithms = only(verifier.SignatureAlgorithms, SIGNATURE_ALGORITHMS);
    verifier.HashAlgorithms = only(verifier.HashAlgorithms, DIGEST_ALGORITHMS);
    verifier.CanonicalizationAlgorithms = only(verifier.CanonicalizationAlgorithms, [
      EXCLUSIVE,
      ENVELOPED,
    ]);
    try {
      verifier.loadSignature(signature);
      if (!verifier.checkSignature(xml)) break; // The digest is another: no key would verify it.
      const [text, ...others] = verifier.getSignedReferences();
      if (text !== undefined && others.length === 0) return text;
      break;
    } catch {
      // Not this key's, most often. The library's message holds the signature, so it goes nowhere.
    }
  }
  throw untrusted(namesOther(signature, certificates) ? "unknown-certificate" : "signature");
}

/** `algorithms` with none but `allowed`, and no name an object has of itself. */
function only<T>(algorithms: Record<string, T>, allowed: readonly string[]): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  for (const name of allowed) {
    const algorithm = algorithms[name];
    if (algorithm !== undefined) out[name] = algorithm;
  }
  return out;
}

/** Holds a signature to the one form Novi verifies, over `element`. */
function checkForm(signature: Element, element: Element): void {
  const wrong = (problem: SamlProblem = "signature-place") => untrusted(problem);
  // A comment cuts text short for whoever reads only a part of it: a digest, an algorithm's name.
  if (holdsComment(signature)) throw wrong();
  const [info, value, keyInfo, ...rest] = elementsIn(signature);
  if (
    !info ||
    !value ||
    rest.length > 0 ||
    !isNamed(info, DSIG, "SignedInfo") ||
    !isNamed(value, DSIG, "SignatureValue") ||
    (keyInfo && !isNamed(keyInfo, DSIG, "KeyInfo"))
  ) {
    throw wrong();
  }
  const [canonicalization, method, reference, ...others] = elementsIn(info);
  if (
    !canonicalization ||
    !method ||
    !reference ||
    others.length > 0 ||
    !isNamed(canonicalization, DSIG, "CanonicalizationMethod") ||
    !isNamed(method, DSIG, "SignatureMethod") ||
    !isNamed(reference, DSIG, "Reference")
  ) {
    throw wrong();
  }
  const id = attributeOf(element, "ID");
  if (!id || attributeOf(reference, "URI") !== `#${id}`) throw wrong();
  const [transforms, digest, digestValue, ...more] = elementsIn(reference);
  if (
    !transforms ||
    !digest ||
    !digestValue ||
    more.length > 0 ||
    !isNamed(transforms, DSIG, "Transforms") ||
    !isNamed(digest, DSIG, "DigestMethod") ||
    !isNamed(digestValue, DSIG, "DigestValue")
  ) {
    throw wrong();
  }
  const steps = elementsIn(transforms);
  if (
    steps.length !== 2 ||
    !steps.every((step) => isNamed(step, DSIG, "Transform")) ||
    attributeOf(steps[0] as Element, "Algorithm") !== ENVELOPED ||
    attributeOf(steps[1] as Element, "Algorithm") !== EXCLUSIVE ||
    attributeOf(canonicalization, "Algorithm") !== EXCLUSIVE ||
    !SIGNATURE_ALGORITHMS.includes(attributeOf(method, "Algorithm") ?? "") ||
    !DIGEST_ALGORITHMS.includes(attributeOf(digest, "Algorithm") ?? "")
  ) {
    throw wrong("algorithm");
  }
}

/**
 * Whether the signature names a certificate that is not among those given:
 * an administrator is told the provider has a new one. Only for the words.
 */
function namesOther(signature: Element, certificates: readonly Certificate[]): boolean {
  const known = new Set(certificates.map((certificate) => certificate.der));
  const keyInfo = onlyChild(signature, DSIG, "KeyInfo");
  const named = keyInfo ? everyElement(keyInfo, DSIG, "X509Certificate") : [];
  return named.some((one) => !known.has((textOf(one) ?? "").replace(/\s+/g, "")));
}

/** The signatures directly in `element`. */
export const signaturesOf = (element: Element): Element[] => childrenOf(element, DSIG, "Signature");
