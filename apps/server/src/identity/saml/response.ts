import { SignInError } from "../providers.ts";
import type { Certificate } from "./certificates.ts";
import type { XmlElement } from "./library.ts";
import { DSIG, SAML, SAMLP } from "./names.ts";
import { untrusted } from "./problems.ts";
import { signaturesOf, type VerifiedText, verifiedText } from "./signature.ts";
import {
  attributeOf,
  childrenOf,
  elementsIn,
  everyElement,
  isNamed,
  onlyChild,
  parseXml,
  textOf,
  XmlError,
} from "./xml.ts";

/**
 * Reading a SAML response: whether to believe it, and what it says of who
 * signed in.
 *
 * **Who a person is, is read only from the bytes the assertion's signature
 * covers.** So a response is read twice, for two purposes that are kept
 * apart. As it came, it is only ever a reason to refuse: an error, an
 * encrypted or a second assertion, a signature missing or out of place,
 * another destination. Then its signatures are verified, and the assertion
 * is read (`readAssertion`) from the text the verifier hands back as
 * signed, by the same parser with the same options, and from nothing else:
 * nothing moved, copied, or added around it is ever read as part of it. A
 * `VerifiedText` is the only thing that reading takes, and only the
 * verifier makes one.
 */

/** What the response must match. */
export interface Expected {
  /** The provider's entity ID. */
  issuer: string;
  /** Novi's entity ID: who the assertion must be for. */
  audience: string;
  /** Novi's callback: where it must have been sent. */
  callback: string;
  certificates: readonly Certificate[];
  /** The ID of the request it answers; null for one nobody here asked for. */
  requestId: string | null;
  /** When it came. */
  at: Date;
}

/** What a believed assertion says. */
export interface Assertion {
  id: string;
  /** Until when it would pass the time checks: its own end, and the allowance. */
  until: Date;
  nameId: { value: string; format: string | null } | null;
  /** Each attribute's values, by its `Name`. */
  attributes: Map<string, string[]>;
  /** When the provider's session ends, where it says so. */
  sessionEndsAt: Date | null;
}

/**
 * How far a provider's clock and the application database's, which judges
 * the times, may be apart.
 */
export const CLOCK_ALLOWANCE_MS = 60_000;

/** The longest response read, in characters. Its canonical text may be some longer than it. */
const MAX_LENGTH = 250_000;

const STATUS = "urn:oasis:names:tc:SAML:2.0:status:";
const BEARER = "urn:oasis:names:tc:SAML:2.0:cm:bearer";

/** Reads the `SAMLResponse` a browser posted. Throws a `SignInError` unless everything holds. */
export function readResponse(encoded: string, expected: Expected): Assertion {
  const xml = decode(encoded);
  const { response, assertion } = checkEnvelope(parsed(xml, MAX_LENGTH), expected);
  // Nothing is read from what the response's own signature covers: where there is one, it must hold.
  if (response.signature !== null) {
    verifiedText(xml, response.element, response.signature, expected.certificates);
  }
  return readAssertion(
    verifiedText(xml, assertion.element, assertion.signature, expected.certificates),
    attributeOf(assertion.element, "ID"),
    expected,
  );
}

function decode(encoded: string): string {
  const base64 = encoded.replace(/[ \t\r\n]+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw untrusted("malformed");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(base64, "base64"));
  } catch {
    throw untrusted("malformed");
  }
}

function parsed(xml: string, maxLength: number): XmlElement {
  try {
    return parseXml(xml, maxLength);
  } catch (error) {
    if (error instanceof XmlError) throw untrusted(error.problem);
    throw error;
  }
}

/** What there is to verify in a response as it came. */
interface Envelope {
  /** The response and its own signature, which a provider may leave out. */
  response: { element: XmlElement; signature: XmlElement | null };
  assertion: { element: XmlElement; signature: XmlElement };
}

/**
 * Refuses a response for what stands around its assertion, and returns what
 * is to be verified. Nothing here is believed yet.
 */
function checkEnvelope(response: XmlElement, expected: Expected): Envelope {
  if (!isNamed(response, SAMLP, "Response") || attributeOf(response, "Version") !== "2.0") {
    throw untrusted("malformed");
  }
  checkStatus(response);
  // It says it answers a request when it was not asked for: an answer to an attempt long gone.
  const answers = attributeOf(response, "InResponseTo");
  if (expected.requestId === null && answers !== null) throw new SignInError("expired", "request");
  if (answers !== null && answers !== expected.requestId) throw untrusted("request");
  const ofResponse = signaturesOf(response);
  const destination = attributeOf(response, "Destination");
  // A signed response must say where it was sent (SAML bindings, 3.5.5.2). An unsigned one's
  // assertion says so itself, as its recipient.
  if (destination === null ? ofResponse.length > 0 : destination !== expected.callback) {
    throw untrusted("recipient");
  }
  const [issuer, ...issuers] = childrenOf(response, SAML, "Issuer");
  if (issuers.length > 0 || (issuer && uriOf(issuer) !== expected.issuer)) {
    throw untrusted("issuer");
  }
  if (everyElement(response, SAML, "EncryptedAssertion").length > 0) throw untrusted("encrypted");
  // One assertion in the whole response, in its place: a second, wherever it hides, is an attack.
  const assertion = onlyChild(response, SAML, "Assertion");
  if (
    !assertion ||
    everyElement(response, SAML, "Assertion").length !== 1 ||
    everyElement(response, SAMLP, "Response").length !== 1
  ) {
    throw untrusted("assertions");
  }
  const ofAssertion = signaturesOf(assertion);
  const inPlace = ofResponse.length + ofAssertion.length;
  if (inPlace === 0) throw untrusted("unsigned");
  if (
    ofResponse.length > 1 ||
    ofAssertion.length > 1 ||
    everyElement(response, DSIG, "Signature").length !== inPlace
  ) {
    throw untrusted("signature-place");
  }
  const [signature] = ofAssertion;
  if (!signature) throw untrusted("unsigned-assertion");
  return {
    response: { element: response, signature: ofResponse[0] ?? null },
    assertion: { element: assertion, signature },
  };
}

/** Refuses a response that says the sign-in did not go through. */
function checkStatus(response: XmlElement): void {
  const status = onlyChild(response, SAMLP, "Status");
  const code = status ? onlyChild(status, SAMLP, "StatusCode") : null;
  const value = code ? attributeOf(code, "Value") : null;
  if (!code || value === null) throw untrusted("malformed");
  if (value === `${STATUS}Success`) return;
  // The second says more than who was at fault, where the provider gives one.
  const detail = onlyChild(code, SAMLP, "StatusCode");
  const said = [value, detail ? attributeOf(detail, "Value") : null];
  const denied = ["AuthnFailed", "RequestDenied", "UnknownPrincipal", "NoAuthnContext"];
  throw new SignInError(
    "refused",
    denied.some((name) => said.includes(`${STATUS}${name}`)) ? "denied" : "request-refused",
  );
}

/**
 * Reads the assertion that was signed, checks it against what is expected,
 * and returns what it says. `found` is the ID of the one whose signature was
 * verified: signed text of any other is refused.
 */
function readAssertion(signed: VerifiedText, found: string | null, expected: Expected): Assertion {
  const assertion = parsed(signed, 2 * MAX_LENGTH);
  const id = attributeOf(assertion, "ID");
  if (!isNamed(assertion, SAML, "Assertion") || id !== found) throw untrusted("signature-place");
  if (!id || id.length > 1024 || attributeOf(assertion, "Version") !== "2.0") {
    throw untrusted("malformed");
  }
  const issuer = onlyChild(assertion, SAML, "Issuer");
  if (!issuer || uriOf(issuer) !== expected.issuer) throw untrusted("issuer");
  const conditionsEnd = checkConditions(assertion, expected);
  const subject = onlyChild(assertion, SAML, "Subject");
  if (!subject) throw untrusted("no-subject");
  const confirmationEnd = checkConfirmation(subject, expected);
  const sessionEndsAt = readSignIn(assertion, expected.at);
  if (childrenOf(subject, SAML, "EncryptedID").length > 0) throw untrusted("encrypted-name-id");
  return {
    id,
    until: new Date(Math.min(conditionsEnd, confirmationEnd) + CLOCK_ALLOWANCE_MS),
    nameId: readNameId(subject),
    attributes: readAttributes(assertion),
    sessionEndsAt,
  };
}

const KNOWN_CONDITIONS = ["AudienceRestriction", "OneTimeUse", "ProxyRestriction"];

/**
 * Holds the assertion's conditions, and returns when the last of its time
 * is, in milliseconds. Every assertion is used once, so `OneTimeUse` adds
 * nothing; a condition Novi does not know leaves the assertion undecided,
 * which is a refusal (SAML core, 2.5.1.1).
 */
function checkConditions(assertion: XmlElement, expected: Expected): number {
  const conditions = onlyChild(assertion, SAML, "Conditions");
  if (!conditions) throw untrusted("audience");
  for (const condition of elementsIn(conditions)) {
    if (condition.namespaceURI !== SAML || !KNOWN_CONDITIONS.includes(condition.localName)) {
      throw untrusted("condition");
    }
  }
  const restrictions = childrenOf(conditions, SAML, "AudienceRestriction");
  const forNovi = (restriction: XmlElement) =>
    childrenOf(restriction, SAML, "Audience").some((one) => uriOf(one) === expected.audience);
  if (restrictions.length === 0 || !restrictions.every(forNovi)) throw untrusted("audience");
  if (!isWithin(conditions, expected.at)) throw untrusted("time");
  return timeOf(conditions, "NotOnOrAfter") ?? Number.POSITIVE_INFINITY;
}

/**
 * Finds a bearer confirmation that holds: sent to this callback, for this
 * request, and in time. Returns when the last one sent here ends, in
 * milliseconds: one of several could hold after the first has ended, and
 * the assertion must be remembered until none would.
 */
function checkConfirmation(subject: XmlElement, expected: Expected): number {
  let refusal = untrusted("recipient");
  let holds = false;
  let end = 0;
  for (const confirmation of childrenOf(subject, SAML, "SubjectConfirmation")) {
    if (attributeOf(confirmation, "Method") !== BEARER) continue;
    const data = onlyChild(confirmation, SAML, "SubjectConfirmationData");
    if (!data || attributeOf(data, "Recipient") !== expected.callback) continue;
    // A bearer's confirmation must end (SAML profiles, 4.1.4.2).
    const ends = timeOf(data, "NotOnOrAfter");
    if (ends === null) {
      refusal = untrusted("time");
      continue;
    }
    end = Math.max(end, ends);
    if (attributeOf(data, "InResponseTo") !== expected.requestId) {
      refusal = untrusted("request");
      continue;
    }
    if (isWithin(data, expected.at)) holds = true;
    else refusal = untrusted("time");
  }
  if (!holds) throw refusal;
  return end;
}

/** Whether `at` is within an element's `NotBefore` and `NotOnOrAfter`, give or take the allowance. */
function isWithin(element: XmlElement, at: Date): boolean {
  const from = timeOf(element, "NotBefore");
  const to = timeOf(element, "NotOnOrAfter");
  return (
    (from === null || at.getTime() >= from - CLOCK_ALLOWANCE_MS) &&
    (to === null || at.getTime() < to + CLOCK_ALLOWANCE_MS)
  );
}

/** That someone signed in, and when the provider's session ends, where it says so. */
function readSignIn(assertion: XmlElement, at: Date): Date | null {
  const statements = childrenOf(assertion, SAML, "AuthnStatement");
  if (statements.length === 0) throw untrusted("no-sign-in");
  const ends = statements
    .map((statement) => timeOf(statement, "SessionNotOnOrAfter"))
    .filter((end) => end !== null);
  if (ends.length === 0) return null;
  const end = Math.min(...ends);
  if (at.getTime() >= end) throw untrusted("time");
  return new Date(end);
}

function readNameId(subject: XmlElement): Assertion["nameId"] {
  const element = onlyChild(subject, SAML, "NameID");
  const value = element ? textOf(element) : null;
  if (!element || value === null || value.trim() === "") return null;
  return { value, format: attributeOf(element, "Format") };
}

/** Every attribute's values as text. A value made of elements is no text, and is left out. */
function readAttributes(assertion: XmlElement): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const statement of childrenOf(assertion, SAML, "AttributeStatement")) {
    if (childrenOf(statement, SAML, "EncryptedAttribute").length > 0) {
      throw untrusted("encrypted-attribute");
    }
    for (const attribute of childrenOf(statement, SAML, "Attribute")) {
      const name = attributeOf(attribute, "Name");
      if (!name) continue;
      const values = childrenOf(attribute, SAML, "AttributeValue")
        .map(textOf)
        .filter((value) => value !== null);
      out.set(name, [...(out.get(name) ?? []), ...values]);
    }
  }
  return out;
}

/** A name that is a URI, whose blanks at the ends are the document's layout. */
const uriOf = (element: XmlElement): string | null => textOf(element)?.trim() ?? null;

const INSTANT = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3})\d*)?(Z|[+-]\d\d:\d\d)?$/;

/** An instant in milliseconds, or null when the attribute is absent. One without a zone is in UTC. */
function timeOf(element: XmlElement, name: string): number | null {
  const text = attributeOf(element, name);
  if (text === null) return null;
  const match = INSTANT.exec(text.trim());
  if (!match) throw untrusted("time");
  const [, seconds, fraction, zone] = match;
  const at = Date.parse(`${seconds}.${(fraction ?? "").padEnd(3, "0")}${zone ?? "Z"}`);
  if (Number.isNaN(at)) throw untrusted("time");
  return at;
}
