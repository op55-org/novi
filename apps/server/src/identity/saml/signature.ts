import type { Certificate } from "./certificates.ts";
import { SignedXml, type Verifier, type XmlElement } from "./library.ts";
import { DSIG } from "./names.ts";
import { type SamlProblem, untrusted } from "./problems.ts";
import {
  attributeOf,
  childrenOf,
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
 * - **The key is one an administrator gave**, found by the library's check
 *   of the signature's value before it reads the whole. What the document
 *   says of its own certificate (`KeyInfo`) is never a key; it only tells
 *   which words to refuse with.
 * - **What is read is what was verified**: the canonical text whose digest
 *   the signature covers, as the library returns it. No element of the
 *   document it came in is read after.
 */

const EXCLUSIVE = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

declare const VERIFIED: unique symbol;

/** Text a verified signature covers, as the library hands it back. Only `verifiedText` makes one. */
export type VerifiedText = string & { readonly [VERIFIED]: true };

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
  element: XmlElement,
  signature: XmlElement,
  certificates: readonly Certificate[],
): VerifiedText {
  const made = checkForm(signature, element);
  for (const { key } of certificates) {
    if (!isMadeWith(key, made)) continue;
    // One verifier for each: it keeps what earlier checks returned.
    const verifier = verifierWith(key);
    try {
      verifier.loadSignature(signature);
      const [text, ...others] = verifier.checkSignature(xml) ? verifier.getSignedReferences() : [];
      if (text !== undefined && others.length === 0) return text as VerifiedText;
    } catch {
      // The library's message holds the signature, so it goes nowhere.
    }
  }
  throw untrusted(namesOther(signature, certificates) ? "unknown-certificate" : "signature");
}

/** The library, left with the algorithms Novi allows, and with no key but `key`. */
function verifierWith(key: string): Verifier {
  const verifier = new SignedXml({ publicCert: key, getCertFromKeyInfo: () => null });
  verifier.SignatureAlgorithms = only(verifier.SignatureAlgorithms, SIGNATURE_ALGORITHMS);
  verifier.HashAlgorithms = only(verifier.HashAlgorithms, DIGEST_ALGORITHMS);
  verifier.CanonicalizationAlgorithms = only(verifier.CanonicalizationAlgorithms, [
    EXCLUSIVE,
    ENVELOPED,
  ]);
  return verifier;
}

/** What a signature's value was made of, once its form is checked. */
interface Made {
  info: XmlElement;
  algorithm: string;
  value: string;
}

/**
 * Whether the signature's value was made with `key`, by the library's own
 * check of that alone. It finds which certificate to verify with, and
 * believes nothing: whether the element is the one that was signed is the
 * whole check's to say. A response anyone could make costs so much less
 * than verifying all of it with one certificate after another.
 */
function isMadeWith(key: string, { info, algorithm, value }: Made): boolean {
  const verifier = verifierWith(key);
  const Algorithm = verifier.SignatureAlgorithms[algorithm];
  if (!Algorithm) return false;
  try {
    const text = verifier.getCanonXml([EXCLUSIVE], info);
    return new Algorithm().verifySignature(text, key, value) === true;
  } catch {
    return false;
  }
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
function checkForm(signature: XmlElement, element: XmlElement): Made {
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
  const [enveloped, exclusive, ...steps] = elementsIn(transforms);
  if (
    !enveloped ||
    !exclusive ||
    steps.length > 0 ||
    !isNamed(enveloped, DSIG, "Transform") ||
    !isNamed(exclusive, DSIG, "Transform")
  ) {
    throw wrong("algorithm");
  }
  const algorithm = attributeOf(method, "Algorithm") ?? "";
  if (
    attributeOf(enveloped, "Algorithm") !== ENVELOPED ||
    attributeOf(exclusive, "Algorithm") !== EXCLUSIVE ||
    attributeOf(canonicalization, "Algorithm") !== EXCLUSIVE ||
    !SIGNATURE_ALGORITHMS.includes(algorithm) ||
    !DIGEST_ALGORITHMS.includes(attributeOf(digest, "Algorithm") ?? "") ||
    [enveloped, method, digest].some((step) => elementsIn(step).length > 0) ||
    ![exclusive, canonicalization].every(keepsPrefixesAtMost)
  ) {
    throw wrong("algorithm");
  }
  return { info, algorithm, value: textOf(value) ?? "" };
}

/** Whether a canonical form is given nothing but the prefixes it keeps. */
function keepsPrefixesAtMost(step: XmlElement): boolean {
  const [prefixes, ...others] = elementsIn(step);
  return (
    others.length === 0 &&
    (!prefixes ||
      (isNamed(prefixes, EXCLUSIVE, "InclusiveNamespaces") && elementsIn(prefixes).length === 0))
  );
}

/**
 * Whether the signature names a certificate that is not among those given:
 * an administrator is told the provider has a new one. Only for the words.
 */
function namesOther(signature: XmlElement, certificates: readonly Certificate[]): boolean {
  const known = new Set(certificates.map((certificate) => certificate.der));
  const keyInfo = onlyChild(signature, DSIG, "KeyInfo");
  const named = keyInfo ? everyElement(keyInfo, DSIG, "X509Certificate") : [];
  return named.some((one) => !known.has((textOf(one) ?? "").replace(/\s+/g, "")));
}

/** The signatures directly in `element`. */
export const signaturesOf = (element: XmlElement): XmlElement[] =>
  childrenOf(element, DSIG, "Signature");
