import { execFileSync } from "node:child_process";
import {
  constants,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign,
  X509Certificate,
} from "node:crypto";
import { inflateRawSync } from "node:zlib";

/**
 * SAML responses written and signed for tests, without the library Novi
 * verifies them with, so that a mistake of one is not repeated by the
 * other. Every element is written in the exclusive canonical form it
 * stands for (namespaces where they are first used, attributes in order,
 * nothing self-closed), so the text itself is what is digested and signed.
 *
 * `Said` is what a response says and `Signing` how it is signed; a test
 * changes any part of either, or the finished text.
 */

export const SAML = "urn:oasis:names:tc:SAML:2.0:assertion";
export const SAMLP = "urn:oasis:names:tc:SAML:2.0:protocol";
export const DSIG = "http://www.w3.org/2000/09/xmldsig#";
export const EXCLUSIVE = "http://www.w3.org/2001/10/xml-exc-c14n#";
export const ENVELOPED = `${DSIG}enveloped-signature`;
export const BEARER = "urn:oasis:names:tc:SAML:2.0:cm:bearer";
export const STATUS = "urn:oasis:names:tc:SAML:2.0:status:";
export const PERSISTENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent";
export const EMAIL_FORMAT = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";

/** A key and the certificate that names it. */
export interface SamlKey {
  privateKey: KeyObject;
  /** The certificate as a PEM block. */
  certificate: string;
  /** Its base64, as `KeyInfo` and metadata hold it. */
  base64: string;
}

/** Makes a key and a certificate for it, with the system's `openssl`. */
export function samlKey(kind: readonly string[] = ["rsa:2048"]): SamlKey {
  const [algorithm = "", ...options] = kind;
  const pem = execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", algorithm, ...options, "-nodes"],
      ...["-subj", "/CN=A provider of the tests", "-days", "30", "-keyout", "-", "-out", "-"],
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const certificate = new X509Certificate(pem.slice(pem.indexOf("-----BEGIN CERTIFICATE")));
  return {
    privateKey: createPrivateKey(pem),
    certificate: certificate.toString().trim(),
    base64: certificate.raw.toString("base64"),
  };
}

export const escapeText = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#xD;");
export const escapeAttribute = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;")
    .replaceAll("\t", "&#x9;")
    .replaceAll("\n", "&#xA;")
    .replaceAll("\r", "&#xD;");

/** Attributes in canonical order (none has a namespace); one that is null is left out. */
const attributes = (values: Record<string, string | null>): string =>
  Object.keys(values)
    .sort()
    .map((name) => {
      const value = values[name];
      return value == null ? "" : ` ${name}="${escapeAttribute(value)}"`;
    })
    .join("");

export const instant = (at: number): string => new Date(at).toISOString();

export interface Confirmation {
  method: string;
  recipient: string | null;
  inResponseTo: string | null;
  notBefore: number | null;
  notOnOrAfter: number | null;
}

/** What a response says. Times are milliseconds since 1970; what is null is left out. */
export interface Said {
  responseId: string;
  /** Its status codes, the outer first. */
  status: string[];
  destination: string | null;
  responseIssuer: string | null;
  responseInResponseTo: string | null;
  assertionId: string;
  version: string;
  issuer: string;
  /** Each audience restriction's audiences. */
  audiences: string[][];
  /** More conditions, as canonical XML. */
  conditions: string;
  notBefore: number | null;
  notOnOrAfter: number | null;
  confirmations: Confirmation[];
  /** The name ID's text as XML (escape it), or null for a subject without one. */
  nameId: string | null;
  nameIdFormat: string | null;
  /** Whether it says someone signed in, and when that session ends. */
  signedIn: boolean;
  sessionEnds: number | null;
  attributes: Record<string, string | readonly string[]>;
  /** Attribute values name their type, as Okta's do: `xsi:type="xs:string"`. */
  typedValues: boolean;
}

export function assertionXml(said: Said): string {
  const conditions = [
    ...said.audiences.map(
      (audiences) =>
        `<saml:AudienceRestriction>${audiences.map((one) => `<saml:Audience>${escapeText(one)}</saml:Audience>`).join("")}</saml:AudienceRestriction>`,
    ),
    said.conditions,
  ].join("");
  const when = (at: number | null) => (at === null ? null : instant(at));
  const confirmations = said.confirmations.map(
    (one) =>
      `<saml:SubjectConfirmation${attributes({ Method: one.method })}><saml:SubjectConfirmationData${attributes(
        {
          InResponseTo: one.inResponseTo,
          NotBefore: when(one.notBefore),
          NotOnOrAfter: when(one.notOnOrAfter),
          Recipient: one.recipient,
        },
      )}></saml:SubjectConfirmationData></saml:SubjectConfirmation>`,
  );
  const type = said.typedValues
    ? ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string"'
    : "";
  const values = Object.entries(said.attributes).map(
    ([name, value]) =>
      `<saml:Attribute${attributes({ Name: name })}>${(typeof value === "string" ? [value] : value)
        .map((one) => `<saml:AttributeValue${type}>${escapeText(one)}</saml:AttributeValue>`)
        .join("")}</saml:Attribute>`,
  );
  return [
    `<saml:Assertion xmlns:saml="${SAML}"${said.typedValues ? ' xmlns:xs="http://www.w3.org/2001/XMLSchema"' : ""}${attributes({ ID: said.assertionId, IssueInstant: instant(Date.now()), Version: said.version })}>`,
    `<saml:Issuer>${escapeText(said.issuer)}</saml:Issuer>`,
    "<saml:Subject>",
    said.nameId === null
      ? ""
      : `<saml:NameID${attributes({ Format: said.nameIdFormat })}>${said.nameId}</saml:NameID>`,
    ...confirmations,
    "</saml:Subject>",
    `<saml:Conditions${attributes({ NotBefore: when(said.notBefore), NotOnOrAfter: when(said.notOnOrAfter) })}>${conditions}</saml:Conditions>`,
    said.signedIn
      ? `<saml:AuthnStatement${attributes({ AuthnInstant: instant(Date.now()), SessionNotOnOrAfter: when(said.sessionEnds) })}><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`
      : "",
    values.length === 0
      ? ""
      : `<saml:AttributeStatement>${values.join("")}</saml:AttributeStatement>`,
    "</saml:Assertion>",
  ].join("");
}

/** A response around `content`: its assertion, signed or not. */
export function responseXml(said: Said, content: string): string {
  const codes = said.status.reduceRight(
    (inner, code) => `<samlp:StatusCode${attributes({ Value: code })}>${inner}</samlp:StatusCode>`,
    "",
  );
  return [
    `<samlp:Response xmlns:samlp="${SAMLP}"${attributes({ Destination: said.destination, ID: said.responseId, InResponseTo: said.responseInResponseTo, IssueInstant: instant(Date.now()), Version: "2.0" })}>`,
    said.responseIssuer === null
      ? ""
      : `<saml:Issuer xmlns:saml="${SAML}">${escapeText(said.responseIssuer)}</saml:Issuer>`,
    `<samlp:Status>${codes}</samlp:Status>`,
    content,
    "</samlp:Response>",
  ].join("");
}

/** How something is signed. */
export interface Signing {
  key: SamlKey;
  signature: string;
  digest: string;
  canonicalization: string;
  transforms: string[];
  /** Prefixes the canonical form keeps wherever they are declared. */
  keptPrefixes: string | null;
  /** What `KeyInfo` holds, as canonical XML; null for none. */
  keyInfo: string | null;
  /** The reference's `URI`; the signed element's own ID when absent. */
  uri?: string;
}

const MORE = "http://www.w3.org/2001/04/xmldsig-more#";
export const RSA_SHA256 = `${MORE}rsa-sha256`;
export const SHA256 = "http://www.w3.org/2001/04/xmlenc#sha256";

const HASHES: Record<string, string> = {
  [`${DSIG}sha1`]: "sha1",
  [SHA256]: "sha256",
  "http://www.w3.org/2001/04/xmlenc#sha512": "sha512",
  [`${MORE}md5`]: "md5",
};

/** A certificate as `KeyInfo` names it. */
export const certificateInfo = (key: SamlKey): string =>
  `<ds:X509Data><ds:X509Certificate>${key.base64}</ds:X509Certificate></ds:X509Data>`;

export const signingWith = (key: SamlKey, changes: Partial<Signing> = {}): Signing => ({
  key,
  signature: RSA_SHA256,
  digest: SHA256,
  canonicalization: EXCLUSIVE,
  transforms: [ENVELOPED, EXCLUSIVE],
  keptPrefixes: null,
  keyInfo: certificateInfo(key),
  ...changes,
});

/** The signature over `text`, by the method named `algorithm`, whatever Novi thinks of it. */
function signatureValue(text: string, { key, signature }: Signing): Buffer {
  const data = Buffer.from(text);
  const { privateKey } = key;
  switch (signature) {
    case `${DSIG}rsa-sha1`:
      return sign("sha1", data, privateKey);
    case `${MORE}rsa-md5`:
      return sign("md5", data, privateKey);
    case RSA_SHA256:
      return sign("sha256", data, privateKey);
    case `${MORE}rsa-sha512`:
      return sign("sha512", data, privateKey);
    case "http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1":
      return sign("sha256", data, {
        key: privateKey,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
      });
    // Keyed with what anyone may know: the public key, as text.
    case `${DSIG}hmac-sha1`:
    case `${MORE}hmac-sha256`: {
      const known = createPublicKey(privateKey).export({ type: "spki", format: "pem" });
      return createHmac(signature.endsWith("sha1") ? "sha1" : "sha256", known)
        .update(data)
        .digest();
    }
    default:
      return Buffer.from("none");
  }
}

/** One reference to `text`, which is in canonical form, named `uri`. */
export function referenceXml(text: string, uri: string, signing: Signing): string {
  const digest = createHash(HASHES[signing.digest] ?? "sha256")
    .update(text)
    .digest("base64");
  const transforms = signing.transforms.map((algorithm) => {
    const kept =
      signing.keptPrefixes !== null && algorithm === EXCLUSIVE
        ? `<ec:InclusiveNamespaces xmlns:ec="${EXCLUSIVE}"${attributes({ PrefixList: signing.keptPrefixes })}></ec:InclusiveNamespaces>`
        : "";
    return `<ds:Transform${attributes({ Algorithm: algorithm })}>${kept}</ds:Transform>`;
  });
  return `<ds:Reference${attributes({ URI: uri })}><ds:Transforms>${transforms.join("")}</ds:Transforms><ds:DigestMethod${attributes({ Algorithm: signing.digest })}></ds:DigestMethod><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference>`;
}

/** A signature over `references`, whatever they name. */
export function signatureOver(references: string, signing: Signing): string {
  const info = `<ds:CanonicalizationMethod${attributes({ Algorithm: signing.canonicalization })}></ds:CanonicalizationMethod><ds:SignatureMethod${attributes({ Algorithm: signing.signature })}></ds:SignatureMethod>${references}`;
  // By itself, as it is signed, the element declares the prefix it uses.
  const value = signatureValue(
    `<ds:SignedInfo xmlns:ds="${DSIG}">${info}</ds:SignedInfo>`,
    signing,
  );
  const keyInfo = signing.keyInfo === null ? "" : `<ds:KeyInfo>${signing.keyInfo}</ds:KeyInfo>`;
  return `<ds:Signature xmlns:ds="${DSIG}"><ds:SignedInfo>${info}</ds:SignedInfo><ds:SignatureValue>${value.toString("base64")}</ds:SignatureValue>${keyInfo}</ds:Signature>`;
}

/** The signature of `element`, which is in canonical form, over all of it. */
export const signatureOf = (element: string, signing: Signing): string =>
  signatureOver(referenceXml(element, signing.uri ?? `#${idOf(element)}`, signing), signing);

/** The `ID` of the outermost element of `xml`. */
export function idOf(xml: string): string {
  const id = /^<[^>]*? ID="([^"]*)"/.exec(xml)?.[1];
  if (id === undefined) throw new Error("The element has no ID.");
  return id;
}

/** Puts `signature` where SAML wants one: after the element's issuer, or first where it has none. */
export function withSignature(element: string, signature: string): string {
  const own = /^<[^>]*>(?:<saml:Issuer[^>]*>[^<]*<\/saml:Issuer>)?/.exec(element)?.[0];
  if (own === undefined) throw new Error("Not an element.");
  return `${own}${signature}${element.slice(own.length)}`;
}

export const signed = (element: string, signing: Signing): string =>
  withSignature(element, signatureOf(element, signing));

/** What is signed of a response. */
export type SignedPart = "assertion" | "response" | "both" | "none";

/** A whole response, signed as asked. */
export function writeResponse(said: Said, what: SignedPart, signing: Signing): string {
  const plain = assertionXml(said);
  const assertion = what === "assertion" || what === "both" ? signed(plain, signing) : plain;
  const response = responseXml(said, assertion);
  return what === "response" || what === "both" ? signed(response, signing) : response;
}

/** What Novi asked, read from the address it sent the browser to. */
export interface Asked {
  id: string;
  issuer: string;
  callback: string;
  destination: string;
  relayState: string;
  xml: string;
}

/** Text as it was before Novi escaped it for a document or a page. */
export const asText = (escaped: string): string =>
  escaped.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));

export function readAsked(address: string): Asked {
  const { searchParams } = new URL(address);
  const xml = inflateRawSync(Buffer.from(searchParams.get("SAMLRequest") ?? "", "base64")).toString(
    "utf8",
  );
  const attribute = (name: string) => asText(new RegExp(` ${name}="([^"]*)"`).exec(xml)?.[1] ?? "");
  return {
    id: attribute("ID"),
    issuer: asText(/<saml:Issuer>([^<]*)</.exec(xml)?.[1] ?? ""),
    callback: attribute("AssertionConsumerServiceURL"),
    destination: attribute("Destination"),
    relayState: searchParams.get("RelayState") ?? "",
    xml,
  };
}

/** A response as the browser posts it. */
export const encodeResponse = (xml: string): string => Buffer.from(xml, "utf8").toString("base64");
