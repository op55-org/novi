import {
  emailSchema,
  type FormSpec,
  type FormValue,
  hasControlCharacters,
  type Json,
  NoviError,
} from "@novi/core";
import type { Services } from "../../services.ts";
import {
  type Arrival,
  type ExternalIdentity,
  type PerRequestProvider,
  SignInError,
} from "../providers.ts";

/**
 * A proxy in front of Novi that has signed people in already and names
 * each one in a header.
 *
 * A header is only text anyone can send, so it is believed on one
 * condition, checked at every request: the connection came from an address
 * the operator listed for it in `NOVI_SIGN_IN_PROXIES`. From anywhere else
 * the request is read as naming no one. `NOVI_TRUSTED_PROXIES` counts for
 * nothing here: it lists load balancers, which pass on every header a
 * visitor sends. What Novi cannot see is whether the proxy takes the same
 * header away from the requests it is sent: where it does not, anyone may
 * name themselves anyone, which is why the form says so and why there is
 * no header by default, not even one proxies often use.
 *
 * The person's header must be sent once and hold one name or address. Two
 * of them, or a list, is what a proxy that adds its header beside a
 * visitor's own makes, and which one is the proxy's cannot be told.
 */

/** This kind's `type`. */
export const PROXY_TYPE = "proxy";

const SEPARATORS = { comma: ",", semicolon: ";", bar: "|" } as const;
type Separator = keyof typeof SEPARATORS;

const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          kind: "text",
          key: "userHeader",
          label: "Header with the person's name or address",
          help: "Novi believes it from the addresses in NOVI_SIGN_IN_PROXIES alone. The proxy must remove it from every request it receives, or anyone can sign in as anyone.",
          required: true,
        },
        { kind: "text", key: "emailHeader", label: "Header with their email" },
        { kind: "text", key: "nameHeader", label: "Header with their full name" },
        { kind: "text", key: "groupsHeader", label: "Header with their groups" },
        {
          kind: "choice",
          key: "groupsSeparator",
          label: "Groups are separated by",
          default: "comma",
          options: [
            { value: "comma", label: "Commas" },
            { value: "semicolon", label: "Semicolons" },
            { value: "bar", label: "Vertical bars" },
          ],
          advanced: true,
        },
      ],
    },
  ],
};

interface ProxySettings {
  userHeader: string;
  emailHeader: string | null;
  nameHeader: string | null;
  groupsHeader: string | null;
  groupsSeparator: Separator;
}

/** The settings that name a header. */
const HEADERS = ["userHeader", "emailHeader", "nameHeader", "groupsHeader"] as const;

/**
 * Headers that browsers, other programs, and proxies send of their own
 * accord, or that Novi reads for something else: none can say who a proxy
 * signed in.
 */
const TAKEN =
  /^(?:accept|authorization|cache-control|connection|cookie|date|dnt|expect|forwarded|from|host|if|keep-alive|origin|pragma|proxy|range|referer|te|trailer|transfer-encoding|upgrade|user-agent|via|x-novi|x-real-ip|x-request-id)(?:$|-)|^(?:content|sec)-|^x-forwarded-(?:for|host|port|proto|server)$/;

const invalid = (field: string, message: string) =>
  new NoviError("invalid-request", message, { details: { field } });

function headerOf(value: FormValue, field: (typeof HEADERS)[number]): string | null {
  const given = value[field];
  const name = typeof given === "string" ? given.trim() : "";
  if (name === "") return null;
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(name)) {
    throw invalid(field, "A header's name is letters, digits, and hyphens.");
  }
  if (TAKEN.test(name.toLowerCase())) {
    throw invalid(
      field,
      `${name} is a header requests carry for other reasons. Have the proxy use one of its own.`,
    );
  }
  return name;
}

function readSettings(value: FormValue): ProxySettings {
  const userHeader = headerOf(value, "userHeader");
  if (userHeader === null) {
    throw invalid("userHeader", "Name the header the proxy puts the person's name or address in.");
  }
  const settings = {
    userHeader,
    emailHeader: headerOf(value, "emailHeader"),
    nameHeader: headerOf(value, "nameHeader"),
    groupsHeader: headerOf(value, "groupsHeader"),
  };
  const met = new Set<string>();
  for (const field of HEADERS) {
    const name = settings[field]?.toLowerCase();
    if (name === undefined) continue;
    if (met.has(name)) throw invalid(field, "Each of these is a header of its own.");
    met.add(name);
  }
  const separator = value.groupsSeparator;
  return {
    ...settings,
    groupsSeparator: separator === "semicolon" || separator === "bar" ? separator : "comma",
  };
}

const unbelievable = (said: string) => new SignInError("invalid-response", null, said);

/**
 * `value` without the spaces and tabs at its ends, which are HTTP's to add
 * (RFC 9110, 5.5) and no part of it. Nothing else is taken off: before it
 * is decoded, the second byte of a letter such as `à` reads as a blank.
 */
function unpadded(value: string): string {
  const pads = (index: number) => value[index] === " " || value[index] === "\t";
  let start = 0;
  let end = value.length;
  while (start < end && pads(start)) start++;
  while (end > start && pads(end - 1)) end--;
  return value.slice(start, end);
}

/**
 * A header's one value as text, null when it was not sent or is empty.
 * Node reads a header's bytes one character each; a name outside ASCII is
 * UTF-8, and bytes that are not are no name.
 */
function textOf(arrival: Arrival, header: string | null): string | null {
  if (header === null) return null;
  const values = arrival.header(header);
  if (values.length > 1) {
    throw unbelievable(
      `The request carries ${header} ${values.length} times. The proxy must remove the header from what it receives and set it once.`,
    );
  }
  const raw = unpadded(values[0] ?? "");
  if (raw === "") return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.from(raw, "latin1"),
    );
  } catch {
    throw unbelievable(`What ${header} holds is not text in UTF-8.`);
  }
}

/** One name or address: no blanks, nothing unseen, and nothing a list or a comment is written with. */
const ONE_NAME = /^[^\s\p{C},;"<>()]{1,255}$/u;

/** The most groups read for one person. */
const MAX_GROUPS = 1000;

function groupsIn(arrival: Arrival, settings: ProxySettings): string[] {
  const { groupsHeader } = settings;
  const value = textOf(arrival, groupsHeader);
  if (value === null) return [];
  const groups = value
    .split(SEPARATORS[settings.groupsSeparator])
    .map(unpadded)
    .filter((group) => group !== "");
  if (groups.length > MAX_GROUPS || groups.some(hasControlCharacters)) {
    throw unbelievable(`What ${groupsHeader} holds is not a list of up to ${MAX_GROUPS} groups.`);
  }
  return [...new Set(groups)];
}

/** An email address, or null for text that is not one. */
function addressIn(text: string | null): string | null {
  const parsed = emailSchema.safeParse(text);
  return parsed.success ? parsed.data : null;
}

/** Why this server believes no proxy, in words for the administrator. */
const trustProblem = ({ config }: Pick<Services, "config">): string | null =>
  config.signInProxies.length > 0
    ? null
    : "This server takes no proxy's word for who someone is. Its operator lists the addresses of a proxy that signs people in, and of nothing else, in NOVI_SIGN_IN_PROXIES.";

/** The provider that believes a proxy's header. */
export function createProxyProvider(): PerRequestProvider {
  return {
    shape: "per-request",
    type: PROXY_TYPE,
    displayName: "Proxy header",
    form: FORM,
    // Another header may name the same people otherwise, or others the same.
    identifies: ["userHeader"],

    cannotUse: trustProblem,
    // A header holds an address and no word on whether it is verified.
    verifiesAddresses: false,

    async normalize(_services, value) {
      const settings = readSettings(value);
      const kept: FormValue = { groupsSeparator: settings.groupsSeparator };
      for (const field of HEADERS) {
        const name = settings[field];
        if (name !== null) kept[field] = name;
      }
      return { settings: kept };
    },

    // What could be asked of a proxy is whether this server believes one, which `cannotUse` says.
    check: async () => ({ ok: true }),

    read(value, arrival): ExternalIdentity | null {
      if (!arrival.fromSignInProxy) return null;
      const settings = readSettings(value);
      const user = textOf(arrival, settings.userHeader);
      if (user === null) return null;
      if (!ONE_NAME.test(user)) {
        throw unbelievable(`What ${settings.userHeader} holds is not one name or address.`);
      }
      // An address is the same one in any letter case; a name is exactly as it is written.
      const address = addressIn(user);
      const subject = address ?? user;
      const email =
        settings.emailHeader === null ? address : addressIn(textOf(arrival, settings.emailHeader));
      const name = textOf(arrival, settings.nameHeader);
      const claims: Record<string, Json> = { user: subject };
      if (email !== null) claims.email = email;
      if (name !== null) claims.name = name;
      if (settings.groupsHeader !== null) claims.groups = groupsIn(arrival, settings);
      return { subject, email, emailVerified: null, name, claims };
    },
  };
}
