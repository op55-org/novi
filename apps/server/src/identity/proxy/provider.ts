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
 * the operator listed in `NOVI_TRUSTED_PROXIES`. From anywhere else the
 * request is read as naming no one. What Novi cannot see is whether that
 * proxy takes the same header away from the requests it is sent: where it
 * does not, anyone may name themselves anyone, which is why the form says
 * so and why there is no header by default, not even one proxies often use.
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
          help: "Novi believes it from the addresses in NOVI_TRUSTED_PROXIES. The proxy must remove it from every request it receives, or anyone can sign in as anyone.",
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
 * A header's one value as text, null when it was not sent or is empty.
 * Node reads a header's bytes one character each; a name outside ASCII is
 * UTF-8, and bytes that are not are no name.
 */
function valueOf(arrival: Arrival, header: string | null): string | null {
  if (header === null) return null;
  const values = arrival.header(header);
  if (values.length > 1) {
    throw unbelievable(
      `The request carries ${header} ${values.length} times. The proxy must remove the header from what it receives and set it once.`,
    );
  }
  const raw = (values[0] ?? "").trim();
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
  const value = valueOf(arrival, groupsHeader);
  if (value === null) return [];
  const groups = value
    .split(SEPARATORS[settings.groupsSeparator])
    .map((group) => group.trim())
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

/**
 * Networks wider than this many bits are no list of proxies: half of all
 * addresses, or all of them. (The private ranges are 7 bits and more.)
 */
const NARROWEST_PREFIX = 7;

/** Why this server believes no proxy, or too many, in words for the administrator. */
function trustProblem({ config }: Pick<Services, "config">): string | null {
  if (config.trustedProxies.length === 0) {
    return "This server trusts no proxy, so it believes no header. Its operator lists the proxy's address in NOVI_TRUSTED_PROXIES.";
  }
  const wide = config.trustedProxies.find((entry) => {
    const [, prefix] = entry.split("/");
    return prefix !== undefined && Number(prefix) < NARROWEST_PREFIX;
  });
  return wide === undefined
    ? null
    : `NOVI_TRUSTED_PROXIES trusts ${wide}, which is nearly everyone, so anyone could say who they are. Its operator lists only the proxy's own address.`;
}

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

    async normalize(_services, value) {
      const settings = readSettings(value);
      const kept: FormValue = { groupsSeparator: settings.groupsSeparator };
      for (const field of HEADERS) {
        const name = settings[field];
        if (name !== null) kept[field] = name;
      }
      return kept;
    },

    async check(services) {
      const problem = trustProblem(services);
      return problem === null ? { ok: true } : { ok: false, problem };
    },

    read(value, arrival): ExternalIdentity | null {
      if (!arrival.fromTrustedProxy) return null;
      const settings = readSettings(value);
      const user = valueOf(arrival, settings.userHeader);
      if (user === null) return null;
      if (!ONE_NAME.test(user)) {
        throw unbelievable(`What ${settings.userHeader} holds is not one name or address.`);
      }
      // An address is the same one in any letter case; a name is exactly as it is written.
      const address = addressIn(user);
      const subject = address ?? user;
      const email =
        settings.emailHeader === null
          ? address
          : addressIn(valueOf(arrival, settings.emailHeader));
      const name = valueOf(arrival, settings.nameHeader);
      const claims: Record<string, Json> = { user: subject };
      if (email !== null) claims.email = email;
      if (name !== null) claims.name = name;
      if (settings.groupsHeader !== null) claims.groups = groupsIn(arrival, settings);
      return { subject, email, emailVerified: null, name, claims };
    },
  };
}
