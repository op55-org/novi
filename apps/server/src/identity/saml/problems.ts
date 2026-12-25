import { SignInError } from "../providers.ts";

/**
 * What a trial can find wrong with a SAML provider's answer, in words for
 * the administrator who ran it. Whoever signs in is told only that the
 * answer could not be trusted; the name goes to the log.
 */
export const SAML_PROBLEMS = {
  malformed: "What the provider sent is not a SAML response Novi can read.",
  doctype:
    "The response declares a document type or holds processing instructions, which Novi does not read.",
  "too-large":
    "The response is larger than Novi reads. Have the provider send only the groups and attributes Novi needs.",
  "repeated-id": "Two parts of the response have the same ID, so Novi cannot tell which is signed.",
  assertions: "The response does not hold exactly one assertion in its place.",
  encrypted:
    "The assertion is encrypted, which Novi does not read. Turn assertion encryption off for Novi at the provider.",
  "encrypted-name-id":
    "The name ID is encrypted, which Novi does not read. Turn encryption of name IDs off for Novi at the provider.",
  "encrypted-attribute":
    "An attribute is encrypted, which Novi does not read. Turn encryption of attributes off for Novi at the provider.",
  unsigned:
    "Neither the response nor its assertion is signed. Have the provider sign the assertion.",
  "unsigned-assertion":
    "The response is signed, but the assertion in it is not. Have the provider sign the assertion itself.",
  "signature-place": "A signature is not over the assertion or the response it stands in.",
  algorithm:
    "The response is signed with an algorithm Novi does not accept. Have the provider sign with RSA and SHA-256.",
  "unknown-certificate":
    "The response is signed with a certificate that is not set here. The provider may have a new one: read its metadata again.",
  signature: "The signature does not verify with the certificates set here.",
  issuer: "The response is from another issuer than the one set here.",
  audience:
    "The assertion is for another application. Check that the entity ID is registered at the provider exactly as shown.",
  recipient:
    "The assertion was sent to another address. Check that the assertion consumer service address is registered at the provider exactly as shown.",
  request: "The assertion does not answer this sign-in's request.",
  time: "The assertion has expired or is not valid yet. Check the server's clock and the provider's.",
  condition:
    "The assertion holds a condition Novi does not know, so it cannot tell whether it holds.",
  "no-sign-in": "The assertion does not say that anyone signed in.",
  "no-subject":
    "The assertion does not say who signed in: it has no name ID, or lacks the identifier attribute set here.",
  "transient-subject":
    "The provider sends another name ID at each sign-in. Have it send one that stays the same, or set the attribute that does as the identifier.",
  "several-addresses":
    "The provider sent more than one email address, and Novi takes the first. Have it send one, or name another attribute for the address.",
  denied: "The provider would not sign the person in. Check that they may use Novi there.",
  "request-refused":
    "The provider did not accept Novi's request. Check that what is shown here is registered there exactly, and that it does not require signed requests.",
} as const;

export type SamlProblem = keyof typeof SAML_PROBLEMS;

/** An answer that did not pass Novi's checks. */
export const untrusted = (problem: SamlProblem): SignInError =>
  new SignInError("invalid-response", problem);
