import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Certificate, readCertificates } from "../src/identity/saml/certificates.ts";
import { identityOf } from "../src/identity/saml/identity.ts";
import type { SamlProblem } from "../src/identity/saml/problems.ts";
import { type Expected, readResponse } from "../src/identity/saml/response.ts";
import type { VerifiedText } from "../src/identity/saml/signature.ts";
import {
  assertionXml,
  BEARER,
  encodeResponse,
  PERSISTENT,
  responseXml,
  type Said,
  type SamlKey,
  STATUS,
  samlKey,
  signingWith,
  writeResponse,
} from "./support/saml-xml.ts";

/**
 * Who a person is, is read only from the bytes the assertion's signature
 * covers. No answer that Novi's checks let through can say one thing in the
 * document and another in its signed part, so here the two are made to
 * disagree: the verifier verifies as it does, and then hands back other
 * text as what was signed. Whatever is read of the assertion must be that
 * text's, for good and for ill.
 */

/** What the verifier hands back as signed, in place of what is. */
let signedInstead: string | null = null;

vi.mock("../src/identity/saml/signature.ts", async (load) => {
  const real = await load<typeof import("../src/identity/saml/signature.ts")>();
  const verifiedText: typeof real.verifiedText = (...given) => {
    const text = real.verifiedText(...given);
    return signedInstead === null ? text : (signedInstead as VerifiedText);
  };
  return { ...real, verifiedText };
});

let key: SamlKey;
let certificates: Certificate[];
beforeAll(() => {
  key = samlKey();
  certificates = readCertificates(key.certificate);
});
afterEach(() => {
  signedInstead = null;
});

const NOVI = "https://bi.example.test/auth/saml/metadata";
const CALLBACK = "https://bi.example.test/auth/saml/callback";
const at = new Date();
const minutes = (count: number) => at.getTime() + count * 60_000;

const said = (changes: Partial<Said> = {}): Said => ({
  responseId: "_response",
  status: [`${STATUS}Success`],
  destination: CALLBACK,
  responseIssuer: "https://idp.example.test",
  responseInResponseTo: "_request",
  assertionId: "_assertion",
  version: "2.0",
  issuer: "https://idp.example.test",
  audiences: [[NOVI]],
  conditions: "",
  notBefore: minutes(-5),
  notOnOrAfter: minutes(5),
  confirmations: [confirmation()],
  nameId: "in-the-document",
  nameIdFormat: PERSISTENT,
  signedIn: true,
  sessionEnds: minutes(60),
  attributes: { email: "document@example.com", displayName: "Do Cument", groups: "everyone" },
  typedValues: false,
  ...changes,
});
function confirmation(changes: Partial<Said["confirmations"][number]> = {}) {
  return {
    method: BEARER,
    recipient: CALLBACK,
    inResponseTo: "_request",
    notBefore: null,
    notOnOrAfter: minutes(5),
    ...changes,
  };
}

/** What the signed part says where nothing is wrong with it. */
const inTheSigned = (changes: Partial<Said> = {}): Said =>
  said({
    nameId: "in-the-signed",
    notOnOrAfter: minutes(3),
    confirmations: [confirmation({ notOnOrAfter: minutes(4) })],
    sessionEnds: minutes(30),
    attributes: { email: "signed@example.com", displayName: "Si Gned", team: ["a", "b"] },
    ...changes,
  });

const expected = (): Expected => ({
  issuer: "https://idp.example.test",
  audience: NOVI,
  callback: CALLBACK,
  certificates,
  requestId: "_request",
  at,
});

/** Reads a response whose document says `document`, signed on both, and whose signed part is `signed`. */
function read(document: Said, signed: string) {
  signedInstead = signed;
  return readResponse(
    encodeResponse(writeResponse(document, "both", signingWith(key))),
    expected(),
  );
}

describe("where the signed part and the document disagree", () => {
  it("everything of the person is the signed part's", () => {
    const assertion = read(said(), assertionXml(inTheSigned()));
    expect(assertion).toEqual({
      id: "_assertion",
      // Its own end, and the clocks' allowance.
      until: new Date(minutes(4)),
      nameId: { value: "in-the-signed", format: PERSISTENT },
      attributes: new Map([
        ["email", ["signed@example.com"]],
        ["displayName", ["Si Gned"]],
        ["team", ["a", "b"]],
      ]),
      sessionEndsAt: new Date(minutes(30)),
    });
    expect(identityOf(assertion, { subject: null, email: null, name: null })).toMatchObject({
      subject: "in-the-signed",
      email: "signed@example.com",
      name: "Si Gned",
      claims: { NameID: "in-the-signed", team: ["a", "b"] },
      once: { id: "_assertion", until: new Date(minutes(4)) },
    });
  });

  const wrong: [name: string, changes: Partial<Said>, problem: SamlProblem][] = [
    ["its issuer", { issuer: "https://other.example.test" }, "issuer"],
    ["its version", { version: "1.1" }, "malformed"],
    ["whom it is for", { audiences: [["https://other.example.test"]] }, "audience"],
    ["a condition", { conditions: '<x:Only xmlns:x="urn:x"></x:Only>' }, "condition"],
    ["its time", { notOnOrAfter: minutes(-5) }, "time"],
    ["where it was sent", { confirmations: [confirmation({ recipient: NOVI })] }, "recipient"],
    ["what it answers", { confirmations: [confirmation({ inResponseTo: "_other" })] }, "request"],
    ["that someone signed in", { signedIn: false }, "no-sign-in"],
    ["when the session ends", { sessionEnds: minutes(-1) }, "time"],
  ];

  it.each(wrong)(
    "%s is judged by the signed part, however right the document is",
    (_name, changes, problem) => {
      expect(() => read(said(), assertionXml(inTheSigned(changes)))).toThrow(
        expect.objectContaining({ problem }),
      );
    },
  );

  it.each(wrong)(
    "%s is not judged by the document, however wrong it is there",
    (_name, changes) => {
      expect(read(said(changes), assertionXml(inTheSigned())).nameId?.value).toBe("in-the-signed");
    },
  );
});

describe("the signed part is read as the document is", () => {
  const good = () => assertionXml(inTheSigned());
  const refused: [name: string, text: () => string, problem: SamlProblem][] = [
    ["one that is no assertion", () => responseXml(inTheSigned(), good()), "signature-place"],
    [
      "one that is another element with the assertion's ID",
      () => good().replaceAll("saml:Assertion", "saml:Advice"),
      "signature-place",
    ],
    [
      "one that is another assertion than the one found",
      () => assertionXml(inTheSigned({ assertionId: "_another" })),
      "signature-place",
    ],
    ["one with a document type", () => `<!DOCTYPE a>${good()}`, "doctype"],
    [
      "one with a processing instruction",
      () => good().replace("<saml:Subject>", "<?run this?><saml:Subject>"),
      "doctype",
    ],
    [
      "one with an ID twice",
      () => good().replace("<saml:Subject>", '<saml:Subject id="_assertion">'),
      "repeated-id",
    ],
    ["one cut short", () => good().slice(0, -5), "malformed"],
    [
      "one too deep",
      () =>
        good().replace("<saml:Subject>", `<saml:Subject>${"<a>".repeat(50)}${"</a>".repeat(50)}`),
      "too-large",
    ],
  ];

  it.each(refused)("%s is refused", (_name, text, problem) => {
    expect(() => read(said(), text())).toThrow(expect.objectContaining({ problem }));
  });

  it("a comment in it cuts nothing short", () => {
    const text = good().replace(">in-the-signed<", ">in-the<!-- -->-signed<");
    expect(read(said(), text).nameId?.value).toBe("in-the-signed");
  });
});

it("without a disagreement reads what the provider signed", () => {
  const xml = writeResponse(said(), "both", signingWith(key));
  expect(readResponse(encodeResponse(xml), expected())).toMatchObject({
    id: "_assertion",
    nameId: { value: "in-the-document" },
  });
});
