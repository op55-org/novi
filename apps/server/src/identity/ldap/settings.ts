import { X509Certificate } from "node:crypto";
import { isIPv6 } from "node:net";
import {
  canSendPassword,
  type FormControl,
  type FormSpec,
  type FormValue,
  hasControlCharacters,
  type Json,
  NoviError,
} from "@novi/core";

/**
 * What a directory is configured with: its form, and the form's value
 * read, checked, and tidied. Everything here is an administrator's; what a
 * person types on the sign-in page never reaches this file.
 */

export const SECURITIES = ["tls", "starttls", "plain"] as const;
export type Security = (typeof SECURITIES)[number];

/** The port a directory listens on when the administrator names none. */
const PORTS: Record<Security, number> = { tls: 636, starttls: 389, plain: 389 };

/**
 * Attributes a directory gives each entry once, never changes, and never
 * gives another: what may stand for a person. A name (`uid`,
 * `sAMAccountName`) may be changed or given to someone else later, who
 * would then sign in to the first one's account, so none is offered.
 */
const ID_ATTRIBUTES = [
  { value: "entryUUID", label: "entryUUID (OpenLDAP and most others)" },
  { value: "objectGUID", label: "objectGUID (Active Directory)" },
  { value: "ipaUniqueID", label: "ipaUniqueID (FreeIPA)" },
  { value: "nsUniqueId", label: "nsUniqueId (389 Directory Server)" },
];

/** Wrong passwords in a row for one person before Novi sends no more for half an hour. */
const WRONG_PASSWORDS = 4;

const encrypted = { key: "security", in: ["tls", "starttls"] };
const withAccount = { key: "bindAs", in: ["account"] };
const fromAttribute = { key: "groups", in: ["attribute"] };
const fromSearch = { key: "groups", in: ["search"] };

const connection: FormControl[] = [
  {
    kind: "text",
    key: "host",
    label: "Server",
    placeholder: "ldap.example.com",
    required: true,
  },
  {
    kind: "choice",
    key: "security",
    label: "Connection security",
    default: "tls",
    options: [
      { value: "tls", label: "TLS from the start" },
      { value: "starttls", label: "Require STARTTLS" },
      {
        value: "plain",
        label: "Not encrypted",
        help: "Anyone on the network between Novi and the directory can read everyone's password.",
      },
    ],
  },
  {
    kind: "number",
    key: "port",
    label: "Port",
    integer: true,
    min: 1,
    max: 65_535,
    placeholder: "636 with TLS from the start, 389 otherwise",
    advanced: true,
  },
  {
    kind: "text",
    key: "caCertificate",
    label: "CA certificate (PEM)",
    multiline: true,
    help: "For a directory whose certificate your own authority signed.",
    visibleWhen: encrypted,
    advanced: true,
  },
  {
    kind: "choice",
    key: "bindAs",
    label: "Find people as",
    default: "account",
    options: [
      { value: "account", label: "An account in the directory" },
      { value: "anonymous", label: "No one (anonymous)" },
    ],
  },
  {
    kind: "text",
    key: "bindDn",
    label: "Account",
    placeholder: "cn=novi,ou=services,dc=example,dc=com",
    required: true,
    visibleWhen: withAccount,
  },
  {
    kind: "secret",
    key: "bindPassword",
    label: "Account password",
    required: true,
    visibleWhen: withAccount,
  },
];

const people: FormControl[] = [
  {
    kind: "text",
    key: "base",
    label: "Search base",
    placeholder: "ou=people,dc=example,dc=com",
    required: true,
  },
  {
    kind: "text",
    key: "loginAttributes",
    label: "People sign in with",
    default: "uid",
    help: "Attributes, separated by commas. In Active Directory: sAMAccountName, userPrincipalName.",
  },
  {
    kind: "choice",
    key: "idAttribute",
    label: "Identified by",
    default: "entryUUID",
    options: ID_ATTRIBUTES,
  },
  {
    kind: "text",
    key: "personFilter",
    label: "Only entries matching",
    placeholder: "(objectClass=person)",
    advanced: true,
  },
  { kind: "text", key: "nameAttribute", label: "Name attribute", default: "cn", advanced: true },
  {
    kind: "text",
    key: "emailAttribute",
    label: "Email attribute",
    default: "mail",
    advanced: true,
  },
  {
    kind: "number",
    key: "wrongPasswords",
    label: "Wrong passwords in a row",
    help: "Novi then sends none of theirs on for 30 minutes. Keep it below what locks an account in the directory.",
    integer: true,
    min: 1,
    max: 100,
    default: WRONG_PASSWORDS,
    advanced: true,
  },
];

const groups: FormControl[] = [
  {
    kind: "choice",
    key: "groups",
    label: "Read groups from",
    default: "attribute",
    options: [
      { value: "attribute", label: "The person's entry" },
      { value: "search", label: "Groups that list the person" },
      { value: "none", label: "Nowhere" },
    ],
  },
  {
    kind: "text",
    key: "groupAttribute",
    label: "Group attribute",
    default: "memberOf",
    visibleWhen: fromAttribute,
  },
  {
    kind: "text",
    key: "groupBase",
    label: "Group search base",
    placeholder: "ou=groups,dc=example,dc=com",
    required: true,
    visibleWhen: fromSearch,
  },
  {
    kind: "text",
    key: "memberAttribute",
    label: "Member attribute",
    default: "member",
    visibleWhen: fromSearch,
  },
  {
    kind: "toggle",
    key: "nested",
    label: "Include the groups those groups are in",
    default: false,
    visibleWhen: { key: "groups", in: ["attribute", "search"] },
  },
];

export const FORM: FormSpec = {
  sections: [{ controls: connection }, { controls: people }, { controls: groups }],
};

/** What a directory is configured with, once read. */
export interface LdapSettings {
  host: string;
  security: Security;
  /** As entered; null for the usual one. */
  port: number | null;
  /** The authorities its certificate may be signed by; null for the system's. */
  caCertificate: string | null;
  /** The account Novi finds people as; null for none. */
  bindDn: string | null;
  base: string;
  /** Attributes a typed name is compared with, any of them. */
  loginAttributes: string[];
  idAttribute: string;
  personFilter: string | null;
  nameAttribute: string;
  emailAttribute: string;
  wrongPasswords: number;
  groups:
    | { from: "none" }
    | { from: "attribute"; attribute: string; nested: boolean }
    | { from: "search"; base: string; attribute: string; nested: boolean };
}

export const portOf = (settings: Pick<LdapSettings, "port" | "security">): number =>
  settings.port ?? PORTS[settings.security];

const invalid = (field: string, message: string) =>
  new NoviError("invalid-request", message, { details: { field } });

const text = (value: Json | undefined): string => (typeof value === "string" ? value.trim() : "");

/** The most characters of a distinguished name, a filter, or a host. */
const MAX_TEXT = 2048;

/** The name of an attribute (RFC 4512, 2.5): a short name or a dotted number, without options. */
const ATTRIBUTE = /^(?:[A-Za-z][A-Za-z0-9-]{0,127}|\d+(?:\.\d+)+)$/;
export const isAttributeName = (name: string): boolean =>
  name.length <= 128 && ATTRIBUTE.test(name);

function attribute(value: FormValue, field: string, fallback: string): string {
  const name = text(value[field]) || fallback;
  if (!isAttributeName(name)) {
    throw invalid(field, "An attribute's name is letters, digits, and hyphens, such as uid.");
  }
  return name;
}

/**
 * Whether text can be a distinguished name that says something: one that is
 * empty names no one, and a directory answers a bind to it as success.
 */
export function isUsableDn(dn: unknown): dn is string {
  return (
    typeof dn === "string" &&
    dn.length <= 8192 &&
    dn.trim() !== "" &&
    dn.includes("=") &&
    !hasControlCharacters(dn) &&
    // What text that was not UTF-8 is read as: another name than the directory's.
    !dn.includes("\uFFFD")
  );
}

/** A blank at either end that belongs to no value: at the end, one that belongs is escaped (RFC 4514, 2.4). */
const strayBlank = (name: string): boolean =>
  name.startsWith(" ") || (name.endsWith(" ") && !/(?:^|[^\\])(?:\\\\)*\\ $/.test(name));

/**
 * A distinguished name exactly as entered: every character of it may be
 * part of the name, so it is checked and never tidied.
 */
function dn(value: FormValue, field: string, what: string): string {
  const name = value[field];
  if (!isUsableDn(name) || name.length > MAX_TEXT) {
    throw invalid(field, `Enter ${what} as a distinguished name, such as dc=example,dc=com.`);
  }
  if (strayBlank(name)) {
    throw invalid(
      field,
      "This distinguished name begins or ends with a space. Take it out, or, where it is part of the name, write a backslash before it.",
    );
  }
  return name;
}

function hostOf(value: FormValue): string {
  const host = text(value.host).replace(/^\[(.*)\]$/, "$1");
  const named = /^[^\s:/@?#\\[\]]{1,253}$/.test(host) && !hasControlCharacters(host);
  if (!named && !isIPv6(host)) {
    throw invalid(
      "host",
      "Enter the server's name alone, such as ldap.example.com. Its port and its encryption are set apart.",
    );
  }
  return host;
}

/** PEM certificates, each one readable. */
function certificates(value: Json | undefined): string | null {
  const pem = text(value);
  if (pem === "") return null;
  const problem = (message: string) => invalid("caCertificate", message);
  if (/PRIVATE KEY/.test(pem)) {
    throw problem("This holds a private key. Paste only the authority's certificate.");
  }
  const found = pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? [];
  try {
    for (const each of found) new X509Certificate(each);
  } catch {
    found.length = 0;
  }
  if (found.length === 0) {
    throw problem("Paste the certificate as text that begins with -----BEGIN CERTIFICATE-----.");
  }
  return `${found.join("\n")}\n`;
}

async function filterOf(value: Json | undefined): Promise<string | null> {
  const filter = text(value);
  if (filter === "") return null;
  const { FilterParser } = await import("ldapts");
  try {
    if (filter.length > MAX_TEXT || !filter.startsWith("(")) throw new Error("Not a filter.");
    FilterParser.parseString(filter);
  } catch {
    throw invalid(
      "personFilter",
      "This is not a filter Novi can read. Write one such as (objectClass=person).",
    );
  }
  return filter;
}

const oneOf = <T extends string>(value: Json | undefined, allowed: readonly T[], fallback: T): T =>
  allowed.find((each) => each === value) ?? fallback;

function groupsOf(value: FormValue): LdapSettings["groups"] {
  const nested = value.nested === true;
  switch (oneOf(value.groups, ["attribute", "search", "none"], "attribute")) {
    case "none":
      return { from: "none" };
    case "attribute":
      return {
        from: "attribute",
        attribute: attribute(value, "groupAttribute", "memberOf"),
        nested,
      };
    case "search":
      return {
        from: "search",
        base: dn(value, "groupBase", "where the groups are"),
        attribute: attribute(value, "memberAttribute", "member"),
        nested,
      };
  }
}

/** Reads the form's value; throws the `invalid-request` that names what is wrong. */
export async function readSettings(value: FormValue): Promise<LdapSettings> {
  const security = oneOf(value.security, SECURITIES, "tls");
  const anonymous = value.bindAs === "anonymous";
  const loginAttributes = [
    ...new Set(
      (text(value.loginAttributes) || "uid")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== ""),
    ),
  ];
  if (
    loginAttributes.length === 0 ||
    loginAttributes.length > 5 ||
    !loginAttributes.every(isAttributeName)
  ) {
    throw invalid(
      "loginAttributes",
      "Name one to five attributes, separated by commas, such as uid, mail.",
    );
  }
  const idAttribute = text(value.idAttribute) || "entryUUID";
  if (!ID_ATTRIBUTES.some((each) => each.value === idAttribute)) {
    throw invalid("idAttribute", "Choose one of the listed attributes.");
  }
  return {
    host: hostOf(value),
    security,
    port: typeof value.port === "number" ? value.port : null,
    caCertificate: security === "plain" ? null : certificates(value.caCertificate),
    bindDn: anonymous ? null : dn(value, "bindDn", "the account"),
    base: dn(value, "base", "where people are"),
    loginAttributes,
    idAttribute,
    personFilter: await filterOf(value.personFilter),
    nameAttribute: attribute(value, "nameAttribute", "cn"),
    emailAttribute: attribute(value, "emailAttribute", "mail"),
    wrongPasswords:
      typeof value.wrongPasswords === "number" ? value.wrongPasswords : WRONG_PASSWORDS,
    groups: groupsOf(value),
  };
}

/**
 * Refuses, for its field, a password of Novi's own account that a person's
 * could not be either (`canSendPassword`): a directory would answer it as
 * no one, with success. Finding people as no one is chosen, never left out.
 */
export function assertAccountPassword(password: string | undefined): void {
  if (password !== undefined && canSendPassword(password)) return;
  throw invalid(
    "bindPassword",
    "Enter the account's password. One that is blank, or shows nothing, a directory takes for no one. To find people without an account, choose No one (anonymous).",
  );
}

/** The settings as the form's value, which is how they are kept. */
export function writeSettings(settings: LdapSettings): FormValue {
  const { groups: from } = settings;
  return {
    host: settings.host,
    security: settings.security,
    ...(settings.port === null ? {} : { port: settings.port }),
    ...(settings.caCertificate === null ? {} : { caCertificate: settings.caCertificate }),
    ...(settings.bindDn === null
      ? { bindAs: "anonymous" }
      : { bindAs: "account", bindDn: settings.bindDn }),
    base: settings.base,
    loginAttributes: settings.loginAttributes.join(", "),
    idAttribute: settings.idAttribute,
    ...(settings.personFilter === null ? {} : { personFilter: settings.personFilter }),
    nameAttribute: settings.nameAttribute,
    emailAttribute: settings.emailAttribute,
    wrongPasswords: settings.wrongPasswords,
    groups: from.from,
    ...(from.from === "attribute" ? { groupAttribute: from.attribute } : {}),
    ...(from.from === "search" ? { groupBase: from.base, memberAttribute: from.attribute } : {}),
    ...(from.from === "none" ? {} : { nested: from.nested }),
  };
}
