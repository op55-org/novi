import { emailSchema, type Json } from "@novi/core";
import type { ExternalIdentity } from "../providers.ts";
import { untrusted } from "./problems.ts";
import type { Assertion } from "./response.ts";

/**
 * Who an assertion says signed in, in the terms every kind of provider
 * shares: a subject, an address, a name, and claims, which for SAML are the
 * assertion's attributes.
 */

/** Which attributes say what, where the usual names do not. */
export interface AttributeNames {
  /** The attribute that identifies a person; the name ID when null. */
  subject: string | null;
  email: string | null;
  name: string | null;
}

const FORMAT = "urn:oasis:names:tc:SAML:2.0:nameid-format:";
const EMAIL_FORMAT = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";
const CLAIMS = "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/";

/** The names common providers give each by default, compared without case: the first there is wins. */
const USUAL = {
  email: [
    "email",
    "mail",
    "emailaddress",
    `${CLAIMS}emailaddress`,
    "urn:oid:0.9.2342.19200300.100.1.3",
  ],
  name: [
    "displayname",
    "http://schemas.microsoft.com/identity/claims/displayname",
    "urn:oid:2.16.840.1.113730.3.1.241",
    "cn",
    "urn:oid:2.5.4.3",
  ],
  given: ["givenname", "firstname", "first_name", `${CLAIMS}givenname`, "urn:oid:2.5.4.42"],
  family: ["surname", "lastname", "last_name", "sn", `${CLAIMS}surname`, "urn:oid:2.5.4.4"],
} as const;

/** The claim the name ID is shown and mapped as, unless an attribute has the name. */
const NAME_ID = "NameID";

/** What the assertion says of the person. Throws a `SignInError` when it does not say who they are. */
export function identityOf(assertion: Assertion, names: AttributeNames): ExternalIdentity {
  const { attributes, nameId } = assertion;
  const named = (name: string) => first(attributes.get(name));
  const lower = new Map([...attributes].map(([name, values]) => [name.toLowerCase(), values]));
  const usual = (known: readonly string[]) => {
    for (const name of known) {
      const value = first(lower.get(name.toLowerCase()));
      if (value !== null) return value;
    }
    return null;
  };

  const given = names.email !== null ? named(names.email) : usual(USUAL.email);
  // Held to the schema an invitation's address is, and normalized as it is.
  const email = emailSchema.safeParse(
    given ?? (names.email === null && nameId?.format === EMAIL_FORMAT ? nameId.value : null),
  );
  const parts = [usual(USUAL.given), usual(USUAL.family)].filter((part) => part !== null);
  const full = parts.length > 0 ? parts.join(" ") : null;

  // No prototype: an attribute may have any name, `__proto__` among them.
  const claims: Record<string, Json> = Object.create(null);
  if (nameId) claims[NAME_ID] = nameId.value;
  for (const [name, values] of attributes) {
    claims[name] = values.length === 1 ? (values[0] ?? "") : values;
  }
  return {
    subject: subjectOf(assertion, names.subject),
    email: email.success ? email.data : null,
    // SAML has no word for it: the provider's rules may vouch for its addresses.
    emailVerified: null,
    name: names.name !== null ? named(names.name) : (usual(USUAL.name) ?? full),
    claims,
    once: { id: assertion.id, until: assertion.until },
    endsAt: assertion.sessionEndsAt,
  };
}

/** An attribute's one or first value with anything in it, without blanks at its ends. */
function first(values: readonly string[] | undefined): string | null {
  return values?.map((value) => value.trim()).find((value) => value !== "") ?? null;
}

/**
 * Who the person is at the provider, exactly as written: the attribute set
 * for it, or the name ID. Several values, or a name ID the provider makes
 * anew for each sign-in, identify no one.
 */
function subjectOf({ nameId, attributes }: Assertion, attribute: string | null): string {
  let subject: string | null;
  if (attribute !== null) {
    const values = attributes.get(attribute) ?? [];
    subject = values.length === 1 ? (values[0] ?? null) : null;
  } else {
    if (nameId?.format === `${FORMAT}transient`) throw untrusted("transient-subject");
    subject = nameId?.value ?? null;
  }
  if (subject === null || subject.trim() === "" || subject.length > 255) {
    throw untrusted("no-subject");
  }
  return subject;
}
