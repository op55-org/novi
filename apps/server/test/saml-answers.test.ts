import { ADMIN_GROUP_ID, meRoutes } from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import type { SamlProblem } from "../src/identity/saml/problems.ts";
import { type SamlWorld, samlPerson, samlWorld } from "./support/saml.ts";
import type { SamlPerson } from "./support/saml-provider.ts";
import {
  type Asked,
  assertionXml,
  BEARER,
  certificateInfo,
  DSIG,
  ENVELOPED,
  EXCLUSIVE,
  idOf,
  referenceXml,
  responseXml,
  SAML,
  SAMLP,
  type Said,
  type SamlKey,
  type SignedPart,
  type Signing,
  STATUS,
  samlKey,
  signatureOf,
  signatureOver,
  signed,
  signingWith,
  withSignature,
  writeResponse,
} from "./support/saml-xml.ts";

/**
 * Which SAML answers are believed, and every way a forged, moved, edited,
 * or stale one is refused, each by the check that is there for it. Every
 * answer goes through the whole callback, in a browser that began the
 * sign-in it claims to answer, so nothing but what is wrong with it can
 * refuse it.
 */

let world: SamlWorld;
/** A key of whoever forges answers, with a certificate of its own. */
let forger: SamlKey;

beforeAll(async () => {
  world = await samlWorld({
    admission: { newPeople: "anyone" },
    groupMappings: [{ claim: "groups", value: "novi-admins", groupId: ADMIN_GROUP_ID }],
  });
  forger = samlKey();
});
afterAll(() => world.stop());

const victim: SamlPerson = samlPerson("victim", {
  email: "victim@example.com",
  displayName: "Vic Tim",
});

/** What an answer is made of, for one request. */
interface Kit {
  asked: Asked;
  /** What the provider would say of the victim, with changes. */
  said(changes?: Partial<Said>): Said;
  /** The provider's own signature. */
  signing(changes?: Partial<Signing>): Signing;
  /** A whole answer the provider signed. */
  genuine(changes?: Partial<Said>, what?: SignedPart, signing?: Partial<Signing>): string;
  /** Its answer with the assertion changed by `edit` before it signed it. */
  edited(edit: (assertion: string) => string, changes?: Partial<Said>): string;
  /** Its answer with the response signed too, by `signing` rather than as it does. */
  around(signing: Partial<Signing>, changes?: Partial<Said>): string;
}

function kitFor(asked: Asked): Kit {
  const kit: Kit = {
    asked,
    said: (changes = {}) => ({ ...world.idp.truth(victim, asked), ...changes }),
    signing: (changes = {}) => signingWith(world.idp.key, changes),
    genuine: (changes = {}, what = "assertion", signing = {}) =>
      writeResponse(kit.said(changes), what, kit.signing(signing)),
    edited: (edit, changes = {}) => {
      const said = kit.said(changes);
      return responseXml(said, signed(edit(assertionXml(said)), kit.signing()));
    },
    around: (signing, changes = {}) => {
      const said = kit.said(changes);
      const assertion = signed(assertionXml(said), kit.signing());
      return signed(responseXml(said, assertion), kit.signing(signing));
    },
  };
  return kit;
}

/** Starts a sign-in and answers it with what `forge` makes. */
async function answerWith(forge: (kit: Kit) => string) {
  const { browser, asked } = await world.start();
  return world.post(browser, forge(kitFor(asked)), asked.relayState);
}

/** What a sign-in leaves behind. */
async function left() {
  const result = await world.server.services.db.execute(sql`
    select (select count(*) from users)::int as users,
           (select count(*) from identities)::int as identities,
           (select count(*) from sessions)::int as sessions`);
  return rowsOf(result)[0];
}

const subjects = async (): Promise<string[]> =>
  rowsOf(await world.server.services.db.execute(sql`select subject from identities`)).map((row) =>
    String(row.subject),
  );

/** Where what Novi does not read would be, as canonical XML. */
const ENCRYPTED = '<e:EncryptedData xmlns:e="http://www.w3.org/2001/04/xmlenc#"></e:EncryptedData>';

/** An assertion about someone else, as only a forger would write it. */
const forgedSaid = (kit: Kit): Said => kit.said({ nameId: "administrator" });

const minutes = (count: number) => Date.now() + count * 60_000;
const seconds = (count: number) => Date.now() + count * 1000;

const confirmedBy = (kit: Kit, changes: Partial<Said["confirmations"][number]>) => ({
  confirmations: kit.said().confirmations.map((one) => ({ ...one, ...changes })),
});

type Case = [name: string, forge: (kit: Kit) => string];
type Refusal = [name: string, problem: SamlProblem, forge: (kit: Kit) => string];

describe("believes", () => {
  const cases: Case[] = [
    ["a signed assertion", (kit) => kit.genuine()],
    ["a signed assertion in a signed response", (kit) => kit.genuine({}, "both")],
    ["a signature that names no certificate", (kit) => kit.genuine({}, "both", { keyInfo: null })],
    [
      "RSA with SHA-512, and its digest",
      (kit) =>
        kit.genuine({}, "both", {
          signature: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512",
          digest: "http://www.w3.org/2001/04/xmlenc#sha512",
        }),
    ],
    [
      "RSA-PSS with SHA-256",
      (kit) =>
        kit.genuine({}, "both", {
          signature: "http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1",
        }),
    ],
    [
      "attribute values that name their type, with the prefix it needs kept",
      (kit) => kit.genuine({ typedValues: true }, "both", { keptPrefixes: "xs" }),
    ],
    ["a response that names no issuer", (kit) => kit.genuine({ responseIssuer: null })],
    ["an unsigned response that names no address", (kit) => kit.genuine({ destination: null })],
    [
      "a document with a declaration, a comment, and blanks around it",
      (kit) => `<?xml version="1.0" encoding="UTF-8"?>\n<!-- sent -->\n${kit.genuine()}\n`,
    ],
    [
      "a second confirmation that holds after one that does not",
      (kit) => {
        const [own] = kit.said().confirmations;
        if (!own) throw new Error("No confirmation.");
        return kit.genuine({ confirmations: [{ ...own, method: "urn:other" }, own] });
      },
    ],
    [
      "times past by less than the allowance",
      (kit) =>
        kit.genuine({
          notOnOrAfter: seconds(-40),
          ...confirmedBy(kit, { notOnOrAfter: seconds(-40) }),
        }),
    ],
    [
      "times ahead by less than the allowance",
      (kit) =>
        kit.genuine({ notBefore: seconds(40), ...confirmedBy(kit, { notBefore: seconds(40) }) }),
    ],
  ];

  it.each(cases)("%s", async (_name, forge) => {
    const landing = await answerWith(forge);
    expect(landing).toMatchObject({ failed: null, problem: null, signedIn: true });
    expect(landing.url.pathname).toBe("/");
  });
});

/** Runs each of `cases`, expecting its refusal and nothing left behind. */
function refuses(cases: Refusal[], failure = "invalid-response"): void {
  it.each(cases)("%s (%s)", async (_name, problem, forge) => {
    const before = await left();
    const asked = world.idp.requests.length;
    const landing = await answerWith(forge);
    expect(landing).toMatchObject({ failed: failure, problem, signedIn: false });
    expect(landing.url.pathname).toBe("/auth/sign-in");
    expect(await left()).toEqual(before);
    // Nothing in an answer sends Novi anywhere.
    expect(world.idp.requests).toHaveLength(asked);
  });
}

describe("refuses an answer whose signature does not cover what it says:", () => {
  /** The signature of a signed element, and the element without it. */
  const apart = (element: string): { signature: string; bare: string } => {
    const signature = /<ds:Signature [\s\S]*?<\/ds:Signature>/.exec(element)?.[0];
    if (signature === undefined) throw new Error("Not signed.");
    return { signature, bare: element.replace(signature, "") };
  };
  const assertionIn = (response: string): string => {
    const found = /<saml:Assertion [\s\S]*<\/saml:Assertion>/.exec(response)?.[0];
    if (found === undefined) throw new Error("No assertion.");
    return found;
  };
  /** Puts `content` last in `element`. */
  const inside = (element: string, content: string): string => {
    const end = element.lastIndexOf("</");
    return `${element.slice(0, end)}${content}${element.slice(end)}`;
  };

  /** An answer with a notice beside its assertion, and one signature that refers to both. */
  const withNotice = (
    kit: Kit,
    order: (notice: string, assertion: string) => [string, string],
  ): string => {
    const said = kit.said();
    const assertion = assertionXml(said);
    const notice = `<x:Notice xmlns:x="urn:notice" ID="_notice">Down on Sunday</x:Notice>`;
    const references = order(
      referenceXml(notice, "#_notice", kit.signing()),
      referenceXml(assertion, `#${idOf(assertion)}`, kit.signing()),
    ).join("");
    return responseXml(
      said,
      withSignature(assertion, signatureOver(references, kit.signing())),
    ).replace("<samlp:Status>", `<samlp:Extensions>${notice}</samlp:Extensions><samlp:Status>`);
  };

  refuses([
    ["no signature at all", "unsigned", (kit) => kit.genuine({}, "none")],
    [
      "its response signed and its assertion not",
      "unsigned-assertion",
      (kit) => kit.genuine({}, "response"),
    ],
    [
      "its name ID edited after it was signed",
      "signature",
      (kit) => kit.genuine().replace(">victim<", ">administrator<"),
    ],
    [
      "its assertion edited where the response is signed",
      "signature",
      (kit) => kit.genuine({}, "both").replace(">victim<", ">administrator<"),
    ],
    [
      "a response edited around an assertion whose own signature holds",
      "signature",
      (kit) =>
        kit
          .genuine({}, "both")
          .replace("<samlp:Status>", "<samlp:Extensions></samlp:Extensions><samlp:Status>"),
    ],
    [
      "a response signed by a forger around an assertion the provider signed",
      "unknown-certificate",
      (kit) => kit.around({ ...signingWith(forger) }),
    ],
    [
      "an assertion signed by a forger in a response the provider signed",
      "unknown-certificate",
      (kit) => {
        const said = forgedSaid(kit);
        const assertion = signed(assertionXml(said), signingWith(forger));
        return signed(responseXml(said, assertion), kit.signing());
      },
    ],
    [
      "wrapping 1: a forged response, with the signed one inside its signature",
      "assertions",
      (kit) => {
        const { signature, bare } = apart(kit.genuine({}, "both"));
        return withSignature(
          writeResponse(forgedSaid(kit), "none", kit.signing()),
          inside(signature, bare),
        );
      },
    ],
    [
      "wrapping 2: a forged response, with the signed one before its signature",
      "assertions",
      (kit) => {
        const { signature, bare } = apart(kit.genuine({}, "both"));
        return withSignature(
          writeResponse(forgedSaid(kit), "none", kit.signing()),
          `${bare}${signature}`,
        );
      },
    ],
    [
      "wrapping 3: a forged assertion before the signed one",
      "assertions",
      (kit) => {
        const genuine = kit.genuine();
        const own = assertionIn(genuine);
        return genuine.replace(own, `${assertionXml(forgedSaid(kit))}${own}`);
      },
    ],
    [
      "wrapping 4: a forged assertion around the signed one",
      "assertions",
      (kit) => {
        const genuine = kit.genuine();
        const own = assertionIn(genuine);
        return genuine.replace(own, inside(assertionXml(forgedSaid(kit)), own));
      },
    ],
    [
      "wrapping 5: a forged assertion under the signature, the signed one after it",
      "assertions",
      (kit) => {
        const genuine = kit.genuine();
        const { signature, bare } = apart(assertionIn(genuine));
        const forged = withSignature(assertionXml(forgedSaid(kit)), signature);
        return genuine.replace(assertionIn(genuine), `${forged}${bare}`);
      },
    ],
    [
      "wrapping 6: a forged assertion under the signature, the signed one inside that",
      "assertions",
      (kit) => {
        const genuine = kit.genuine();
        const { signature, bare } = apart(assertionIn(genuine));
        const forged = withSignature(assertionXml(forgedSaid(kit)), inside(signature, bare));
        return genuine.replace(assertionIn(genuine), forged);
      },
    ],
    [
      "wrapping 7: a forged assertion among the response's extensions",
      "assertions",
      (kit) =>
        kit
          .genuine()
          .replace(
            "<samlp:Status>",
            `<samlp:Extensions>${assertionXml(forgedSaid(kit))}</samlp:Extensions><samlp:Status>`,
          ),
    ],
    [
      "wrapping 8: a forged assertion under the signature, the signed one in an object of it",
      "assertions",
      (kit) => {
        const genuine = kit.genuine();
        const { signature, bare } = apart(assertionIn(genuine));
        const object = `<ds:Object>${bare}</ds:Object>`;
        const forged = withSignature(assertionXml(forgedSaid(kit)), inside(signature, object));
        return genuine.replace(assertionIn(genuine), forged);
      },
    ],
    [
      "a forged assertion in place of the signed one, which moved to an extension",
      "assertions",
      (kit) => {
        const genuine = kit.genuine();
        const own = assertionIn(genuine);
        return genuine
          .replace(own, assertionXml(forgedSaid(kit)))
          .replace("<samlp:Status>", `<samlp:Extensions>${own}</samlp:Extensions><samlp:Status>`);
      },
    ],
    [
      "a second response within it, which holds no assertion",
      "assertions",
      (kit) =>
        kit
          .genuine()
          .replace(
            "<samlp:Status>",
            `<samlp:Extensions>${responseXml(forgedSaid(kit), "")}</samlp:Extensions><samlp:Status>`,
          ),
    ],
    [
      "two assertions, both signed by the provider",
      "assertions",
      (kit) => {
        const genuine = kit.genuine();
        const own = assertionIn(genuine);
        return genuine.replace(own, `${own}${assertionIn(kit.genuine())}`);
      },
    ],
    [
      "a signature over something else the provider signed",
      "signature-place",
      (kit) => {
        const other = `<x:Notice xmlns:x="urn:notice" ID="_notice">Down on Sunday</x:Notice>`;
        const said = forgedSaid(kit);
        const assertion = withSignature(assertionXml(said), signatureOf(other, kit.signing()));
        return responseXml(said, assertion).replace(
          "<samlp:Status>",
          `<samlp:Extensions>${other}</samlp:Extensions><samlp:Status>`,
        );
      },
    ],
    [
      "a reference to something else beside the one to the assertion",
      "signature-place",
      (kit) => withNotice(kit, (notice, assertion) => [notice, assertion]),
    ],
    [
      "a reference to the assertion with one to something else after it",
      "signature-place",
      (kit) => withNotice(kit, (notice, assertion) => [assertion, notice]),
    ],
    [
      "a reference to the whole document",
      "signature-place",
      (kit) => kit.genuine({}, "assertion", { uri: "" }),
    ],
    [
      "a reference to the whole document in the response's signature",
      "signature-place",
      (kit) => kit.around({ uri: "" }),
    ],
    [
      "a reference by a path",
      "signature-place",
      (kit) => kit.genuine({}, "assertion", { uri: "#xpointer(/)" }),
    ],
    [
      "a reference to an address",
      "signature-place",
      (kit) => kit.genuine({}, "assertion", { uri: world.idp.metadataUrl }),
    ],
    [
      "its ID on the response too",
      "repeated-id",
      (kit) => {
        const said = kit.said();
        return writeResponse({ ...said, responseId: said.assertionId }, "assertion", kit.signing());
      },
    ],
    [
      "its ID on another element, in small letters",
      "repeated-id",
      (kit) => {
        const said = kit.said();
        return writeResponse(said, "assertion", kit.signing()).replace(
          "<samlp:Status>",
          `<samlp:Extensions><x:Other xmlns:x="urn:x" id="${said.assertionId}"></x:Other></samlp:Extensions><samlp:Status>`,
        );
      },
    ],
    [
      "a signature that stands in an attribute's value",
      "unsigned",
      (kit) => {
        const said = kit.said();
        const assertion = assertionXml(said);
        return responseXml(
          said,
          assertion.replace(
            "victim@example.com</saml:AttributeValue>",
            `${signatureOf(assertion, kit.signing())}</saml:AttributeValue>`,
          ),
        );
      },
    ],
    [
      "a second signature elsewhere in it",
      "signature-place",
      (kit) => {
        const { signature } = apart(kit.genuine());
        return kit
          .genuine()
          .replace(
            "<samlp:Status>",
            `<samlp:Extensions>${signature}</samlp:Extensions><samlp:Status>`,
          );
      },
    ],
    [
      "two signatures of the assertion",
      "signature-place",
      (kit) => {
        const genuine = kit.genuine();
        const { signature } = apart(genuine);
        return genuine.replace(signature, `${signature}${signature}`);
      },
    ],
    [
      "an object in the signature",
      "signature-place",
      (kit) =>
        kit.genuine().replace("</ds:Signature>", "<ds:Object>more</ds:Object></ds:Signature>"),
    ],
    [
      "a second signed information in the signature",
      "signature-place",
      (kit) => {
        const genuine = kit.genuine();
        const info = /<ds:SignedInfo>[\s\S]*?<\/ds:SignedInfo>/.exec(genuine)?.[0] ?? "";
        return genuine.replace(info, `${info}${info}`);
      },
    ],
    [
      "a comment in the digest",
      "signature-place",
      (kit) => {
        const forged = kit.genuine().replace(">victim<", ">administrator<");
        return forged.replace("<ds:DigestValue>", "<ds:DigestValue><!--AAAA-->");
      },
    ],
  ]);
});

describe("refuses an algorithm that is not on its list:", () => {
  const more = "http://www.w3.org/2001/04/xmldsig-more#";
  const inclusive = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";
  const withSigning = (changes: Partial<Signing>) => (kit: Kit) =>
    kit.genuine({}, "assertion", changes);
  refuses([
    ["RSA with SHA-1", "algorithm", withSigning({ signature: `${DSIG}rsa-sha1` })],
    ["RSA with MD5", "algorithm", withSigning({ signature: `${more}rsa-md5` })],
    ["a SHA-1 digest", "algorithm", withSigning({ digest: `${DSIG}sha1` })],
    ["an MD5 digest", "algorithm", withSigning({ digest: `${more}md5` })],
    [
      "a SHA-1 digest over the response",
      "algorithm",
      (kit) => kit.around({ digest: `${DSIG}sha1` }),
    ],
    ["HMAC keyed with the public key", "algorithm", withSigning({ signature: `${DSIG}hmac-sha1` })],
    [
      "HMAC with SHA-256 keyed with the public key",
      "algorithm",
      withSigning({ signature: `${more}hmac-sha256` }),
    ],
    ["none", "algorithm", withSigning({ signature: "none" })],
    ["one named after what every object has", "algorithm", withSigning({ signature: "toString" })],
    ["another canonical form", "algorithm", withSigning({ canonicalization: inclusive })],
    [
      "a canonical form that keeps comments",
      "algorithm",
      withSigning({ transforms: [ENVELOPED, `${EXCLUSIVE}WithComments`] }),
    ],
    ["no transform but its own removal", "algorithm", withSigning({ transforms: [ENVELOPED] })],
    ["no removal of itself", "algorithm", withSigning({ transforms: [EXCLUSIVE] })],
    [
      "a transform that picks what is read",
      "algorithm",
      withSigning({
        transforms: [ENVELOPED, "http://www.w3.org/TR/1999/REC-xpath-19991116", EXCLUSIVE],
      }),
    ],
    [
      "a transform given more than the prefixes it keeps",
      "algorithm",
      (kit) =>
        kit
          .genuine()
          .replace("</ds:Transform></ds:Transforms>", "<a></a></ds:Transform></ds:Transforms>"),
    ],
    [
      "a transform that runs a program",
      "algorithm",
      withSigning({
        transforms: [ENVELOPED, "http://www.w3.org/TR/1999/REC-xslt-19991116", EXCLUSIVE],
      }),
    ],
  ]);
});

describe("refuses a certificate the administrator did not give:", () => {
  refuses([
    [
      "the forger's, carried in the answer",
      "unknown-certificate",
      (kit) => writeResponse(forgedSaid(kit), "both", signingWith(forger)),
    ],
    [
      "the forger's, not named",
      "signature",
      (kit) => writeResponse(forgedSaid(kit), "both", signingWith(forger, { keyInfo: null })),
    ],
    [
      "the forger's, naming the provider's",
      "signature",
      (kit) =>
        writeResponse(
          forgedSaid(kit),
          "both",
          signingWith(forger, { keyInfo: certificateInfo(world.idp.key) }),
        ),
    ],
    [
      "the forger's, given as a bare key",
      "signature",
      (kit) => {
        const jwk = forger.privateKey.export({ format: "jwk" });
        const part = (value: string | undefined) =>
          Buffer.from(value ?? "", "base64url").toString("base64");
        const keyInfo = `<ds:KeyValue><ds:RSAKeyValue><ds:Modulus>${part(jwk.n)}</ds:Modulus><ds:Exponent>${part(jwk.e)}</ds:Exponent></ds:RSAKeyValue></ds:KeyValue>`;
        return writeResponse(forgedSaid(kit), "both", signingWith(forger, { keyInfo }));
      },
    ],
    [
      "one to be fetched from an address",
      "signature",
      (kit) =>
        writeResponse(
          forgedSaid(kit),
          "both",
          signingWith(forger, {
            keyInfo: `<ds:RetrievalMethod URI="${world.idp.metadataUrl}"></ds:RetrievalMethod>`,
          }),
        ),
    ],
  ]);
});

describe("refuses a document it does not read:", () => {
  const withType = (kit: Kit, type: string, name = "victim") =>
    `<?xml version="1.0"?>${type}${kit.genuine().replace(">victim<", `>${name}<`)}`;
  const deep = (levels: number) =>
    `${'<x:a xmlns:x="urn:x">'}${"<x:a>".repeat(levels)}${"</x:a>".repeat(levels)}</x:a>`;
  const extended = (kit: Kit, content: string) =>
    kit
      .genuine()
      .replace("<samlp:Status>", `<samlp:Extensions>${content}</samlp:Extensions><samlp:Status>`);

  refuses([
    ["one with a document type", "doctype", (kit) => withType(kit, "<!DOCTYPE Response>")],
    [
      "one with an entity of its own",
      "doctype",
      (kit) => withType(kit, '<!DOCTYPE r [<!ENTITY who "administrator">]>', "&who;"),
    ],
    [
      "one with an entity at an address",
      "doctype",
      (kit) =>
        withType(kit, `<!DOCTYPE r [<!ENTITY who SYSTEM "${world.idp.metadataUrl}">]>`, "&who;"),
    ],
    [
      "one with an entity in a file",
      "doctype",
      (kit) => withType(kit, '<!DOCTYPE r [<!ENTITY who SYSTEM "file:///etc/hosts">]>', "&who;"),
    ],
    [
      "one whose type is at an address",
      "doctype",
      (kit) => withType(kit, `<!DOCTYPE r SYSTEM "${world.idp.metadataUrl}">`),
    ],
    [
      "one whose entities multiply",
      "doctype",
      (kit) =>
        withType(
          kit,
          `<!DOCTYPE r [<!ENTITY a "ha">${Array.from({ length: 20 }, (_, n) => `<!ENTITY a${n} "${`&a${n === 0 ? "" : n - 1};`.repeat(10)}">`).join("")}]>`,
          "&a19;",
        ),
    ],
    [
      "one with an entity nobody declared",
      "malformed",
      (kit) => kit.genuine().replace(">victim<", ">&who;<"),
    ],
    ["one with a processing instruction in it", "doctype", (kit) => extended(kit, "<?run this?>")],
    ["one too long", "too-large", (kit) => extended(kit, "x".repeat(260_000))],
    ["one too deep", "too-large", (kit) => extended(kit, deep(2_000))],
    ["one of too many tags", "too-large", (kit) => extended(kit, "<a/>".repeat(21_000))],
    [
      "one of too many attributes",
      "too-large",
      (kit) =>
        extended(kit, `<a ${Array.from({ length: 21_000 }, (_, n) => `a${n}=""`).join(" ")}/>`),
    ],
    [
      "one of too many different names",
      "too-large",
      (kit) => extended(kit, Array.from({ length: 201 }, (_, n) => `<a${n}></a${n}>`).join("")),
    ],
    ["one with an end that fits nothing", "malformed", (kit) => extended(kit, "<a></b></a>")],
    [
      "one with a character XML does not allow",
      "malformed",
      (kit) => kit.genuine().replace(">victim<", ">victim&#0;<"),
    ],
    ["one that is no XML", "malformed", () => "SAMLResponse"],
    ["one cut short", "malformed", (kit) => kit.genuine().slice(0, -20)],
    [
      "one that never ends its first element",
      "malformed",
      (kit) => kit.genuine().replace("</samlp:Response>", ""),
    ],
    ["one with more after its end", "malformed", (kit) => `${kit.genuine()}<more></more>`],
    ["one that is no response", "malformed", (kit) => assertionXml(kit.said())],
    ["one of another version of SAML", "malformed", (kit) => kit.genuine({ version: "1.1" })],
  ]);

  it("one that is not text, or not base64", async () => {
    for (const encoded of [
      Buffer.from([0xff, 0xfe, 0x3c, 0x00]).toString("base64"),
      "not base64!",
      "",
    ]) {
      const { browser, asked } = await world.start();
      const visit = await browser.post(asked.callback, {
        SAMLResponse: encoded,
        RelayState: asked.relayState,
      });
      expect(visit.location).toMatch(/failed=invalid-response/);
      expect(browser.cookies("__Host-novi_session")).toEqual([]);
    }
  });
});

describe("reads what was signed, whole:", () => {
  // Whoever has an account named `victim.forger` at the provider adds a comment, which the
  // canonical form leaves out: the signature holds, and half the text would name the victim.
  const cut: [string, (text: string) => string][] = [
    ["a comment", (text) => text.replace("victim.", "victim<!-- -->.")],
    ["a CDATA section", (text) => text.replace("victim.", "<![CDATA[victim]]>.")],
    ["a character written as its number", (text) => text.replace("victim.", "vict&#105;m.")],
  ];

  it.each(cut)("%s in a name ID leaves it as the provider wrote it", async (name, edit) => {
    const own = name.replaceAll(" ", "-");
    const nameId = `victim.${own}.forger`;
    const attributes = { email: `${own}@forger.test` };
    const landing = await answerWith((kit) => edit(kit.genuine({ nameId, attributes })));
    expect(landing).toMatchObject({ failed: null, signedIn: true });
    expect(await subjects()).toContain(nameId);
    expect(landing.browser.cookies("__Host-novi_session")).toHaveLength(1);
  });

  it("a comment in an address leaves the address whole", async () => {
    const landing = await answerWith((kit) =>
      kit
        .genuine({
          nameId: "commented-address",
          attributes: { email: "admin@example.com.forger.test" },
        })
        .replace("admin@example.com.", "admin@example.com<!-- -->."),
    );
    expect(landing).toMatchObject({ failed: null, signedIn: true });
    const rows = rowsOf(
      await world.server.services.db.execute(
        sql`select u.email from users u join identities i on i.user_id = u.id where i.subject = 'commented-address'`,
      ),
    );
    expect(rows).toEqual([{ email: "admin@example.com.forger.test" }]);
  });

  it("a value made of elements says nothing", async () => {
    const landing = await answerWith((kit) =>
      kit.edited(
        (assertion) =>
          assertion.replace(
            ">victim@example.com<",
            '><x:a xmlns:x="urn:x">victim@example.com</x:a><',
          ),
        { nameId: "nested-value" },
      ),
    );
    // It has no address then, which Novi's rules ask of a new person.
    expect(landing).toMatchObject({ signedIn: false, problem: null });
    expect(await subjects()).not.toContain("nested-value");
  });

  // What stands in the document and under no signature: the assertion is the provider's own, and
  // the rest says more of the person than it does.
  const statement = (of: string) =>
    `<saml:AttributeStatement xmlns:saml="${SAML}">${of}</saml:AttributeStatement>`;
  const administrators =
    '<saml:Attribute Name="groups"><saml:AttributeValue>novi-admins</saml:AttributeValue></saml:Attribute>';
  const someoneElse = `<saml:Subject xmlns:saml="${SAML}"><saml:NameID>administrator</saml:NameID></saml:Subject>`;
  const unsigned: [string, (xml: string) => string][] = [
    [
      "beside the assertion",
      (xml) =>
        xml.replace(
          "<saml:Assertion ",
          `${someoneElse}${statement(administrators)}<saml:Assertion `,
        ),
    ],
    [
      "after the assertion",
      (xml) =>
        xml.replace(
          "</saml:Assertion>",
          `</saml:Assertion>${someoneElse}${statement(administrators)}`,
        ),
    ],
    [
      "among the response's extensions",
      (xml) =>
        xml.replace(
          "<samlp:Status>",
          `<samlp:Extensions>${someoneElse}${statement(administrators)}</samlp:Extensions><samlp:Status>`,
        ),
    ],
    // Within the assertion, and in the one part of its signature that no signature covers.
    [
      "in what its signature says of the key",
      (xml) =>
        xml.replace("</ds:KeyInfo>", `${someoneElse}${statement(administrators)}</ds:KeyInfo>`),
    ],
    [
      "in a group's name, cut short by a comment",
      (xml) => xml.replace("novi-admins.former", "novi-admins<!-- -->.former"),
    ],
  ];

  it.each(unsigned)("what stands %s gives nobody anything", async (name, add) => {
    const own = `unsigned-${name.replaceAll(/[^a-z]+/g, "-")}`;
    const landing = await answerWith((kit) => {
      const genuine = kit.genuine({
        nameId: own,
        attributes: {
          email: `${own}@example.com`,
          groups: ["novi-admins.former"],
        },
      });
      const more = add(genuine);
      expect(more).not.toBe(genuine);
      return more;
    });
    expect(landing).toMatchObject({ failed: null, signedIn: true });
    const me = await landing.browser.ok(meRoutes.get, {});
    expect(me).toMatchObject({ user: { email: `${own}@example.com` }, isAdmin: false });
    expect(await subjects()).toContain(own);
    expect(await subjects()).not.toContain("administrator");
  });

  it("and what the provider signs does give it", async () => {
    const landing = await answerWith((kit) =>
      kit.genuine({
        nameId: "signed-administrator",
        attributes: { email: "signed-admin@example.com", groups: ["novi-admins"] },
      }),
    );
    expect(await landing.browser.ok(meRoutes.get, {})).toMatchObject({ isAdmin: true });
  });
});

describe("refuses an answer that is not for this sign-in:", () => {
  const elsewhere = "https://other.example.test/auth/saml/callback";
  refuses([
    ["from another issuer", "issuer", (kit) => kit.genuine({ issuer: "https://other.test" })],
    [
      "in a response from another issuer",
      "issuer",
      (kit) => kit.genuine({ responseIssuer: "https://other.test" }),
    ],
    [
      "for another application",
      "audience",
      (kit) => kit.genuine({ audiences: [["https://other.example.test"]] }),
    ],
    ["for anyone", "audience", (kit) => kit.genuine({ audiences: [] })],
    [
      "for Novi by one restriction and another by the next",
      "audience",
      (kit) => kit.genuine({ audiences: [[kit.asked.issuer], ["https://other.example.test"]] }),
    ],
    [
      "sent to another address by its assertion",
      "recipient",
      (kit) => kit.genuine(confirmedBy(kit, { recipient: elsewhere })),
    ],
    [
      "sent nowhere by its assertion",
      "recipient",
      (kit) => kit.genuine(confirmedBy(kit, { recipient: null })),
    ],
    [
      "sent to another address by its response",
      "recipient",
      (kit) => kit.genuine({ destination: elsewhere }),
    ],
    [
      "signed as a response that names no address",
      "recipient",
      (kit) => kit.genuine({ destination: null }, "both"),
    ],
    [
      "confirmed otherwise than by who bears it",
      "recipient",
      (kit) =>
        kit.genuine(confirmedBy(kit, { method: BEARER.replace("bearer", "sender-vouches") })),
    ],
    ["confirmed by nothing", "recipient", (kit) => kit.genuine({ confirmations: [] })],
    [
      "to another request, by its assertion",
      "request",
      (kit) => kit.genuine(confirmedBy(kit, { inResponseTo: "_another" })),
    ],
    [
      "to no request, by its assertion",
      "request",
      (kit) => kit.genuine(confirmedBy(kit, { inResponseTo: null })),
    ],
    [
      "to another request, by its response",
      "request",
      (kit) => kit.genuine({ responseInResponseTo: "_another" }),
    ],
    ["expired", "time", (kit) => kit.genuine({ notOnOrAfter: minutes(-2) })],
    ["not valid yet", "time", (kit) => kit.genuine({ notBefore: minutes(2) })],
    [
      "whose confirmation has expired",
      "time",
      (kit) => kit.genuine(confirmedBy(kit, { notOnOrAfter: minutes(-2) })),
    ],
    [
      "whose confirmation is not valid yet",
      "time",
      (kit) => kit.genuine(confirmedBy(kit, { notBefore: minutes(2) })),
    ],
    [
      "whose confirmation never ends",
      "time",
      (kit) => kit.genuine(confirmedBy(kit, { notOnOrAfter: null })),
    ],
    [
      "whose time is no time",
      "time",
      (kit) =>
        kit.edited((assertion) => assertion.replace(/ NotBefore="[^"]*"/, ' NotBefore="soon"')),
    ],
    [
      "from a session at the provider that is over",
      "time",
      (kit) => kit.genuine({ sessionEnds: minutes(-1) }),
    ],
    [
      "with a condition Novi does not know",
      "condition",
      (kit) => kit.genuine({ conditions: '<x:Only xmlns:x="urn:x"></x:Only>' }),
    ],
    ["that says no one signed in", "no-sign-in", (kit) => kit.genuine({ signedIn: false })],
    ["that names no one", "no-subject", (kit) => kit.genuine({ nameId: null })],
    ["that names no one, blankly", "no-subject", (kit) => kit.genuine({ nameId: " " })],
    [
      "whose name ID is another each time",
      "transient-subject",
      (kit) => kit.genuine({ nameIdFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:transient" }),
    ],
    [
      "that is encrypted",
      "encrypted",
      (kit) =>
        responseXml(
          kit.said(),
          `<saml:EncryptedAssertion xmlns:saml="${SAML}">${ENCRYPTED}</saml:EncryptedAssertion>`,
        ),
    ],
    [
      "whose name ID is encrypted",
      "encrypted-name-id",
      (kit) =>
        kit.edited((assertion) =>
          assertion.replace(
            /<saml:NameID .*<\/saml:NameID>/,
            `<saml:EncryptedID>${ENCRYPTED}</saml:EncryptedID>`,
          ),
        ),
    ],
    [
      "one of whose attributes is encrypted",
      "encrypted-attribute",
      (kit) =>
        kit.edited((assertion) =>
          assertion.replace(
            "</saml:AttributeStatement>",
            `<saml:EncryptedAttribute>${ENCRYPTED}</saml:EncryptedAttribute></saml:AttributeStatement>`,
          ),
        ),
    ],
    [
      "that says nothing of how it went",
      "malformed",
      (kit) => kit.genuine().replace(/<samlp:Status>.*?<\/samlp:Status>/, ""),
    ],
    [
      "that is a request",
      "malformed",
      () =>
        `<samlp:AuthnRequest xmlns:samlp="${SAMLP}" ID="_a" Version="2.0"></samlp:AuthnRequest>`,
    ],
  ]);
});

describe("says a sign-in was refused where the provider says so:", () => {
  refuses(
    [
      [
        "whom it did not sign in",
        "denied",
        (kit) => kit.genuine({ status: [`${STATUS}Responder`, `${STATUS}AuthnFailed`] }, "none"),
      ],
      [
        "whose request it did not take",
        "request-refused",
        (kit) => kit.genuine({ status: [`${STATUS}Requester`] }, "none"),
      ],
      [
        "and does not read an assertion that comes with it",
        "denied",
        (kit) => kit.genuine({ status: [`${STATUS}Requester`, `${STATUS}RequestDenied`] }),
      ],
    ],
    "refused",
  );
});
