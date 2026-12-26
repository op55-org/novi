import type { HostLookup } from "@novi/connectors";
import { emailSchema, type Json } from "@novi/core";
import { type CredentialsProvider, type ExternalIdentity, SignInError } from "../providers.ts";
import { type ConnectionLimits, withDirectory } from "./connection.ts";
import {
  accountOf,
  asksForGroups,
  authenticate,
  bindAccount,
  claimOf,
  groupsOf,
  type Person,
  peopleProblem,
  textsOf,
} from "./directory.ts";
import {
  assertAccountPassword,
  FORM,
  isAttributeName,
  type LdapSettings,
  readSettings,
  writeSettings,
} from "./settings.ts";

/**
 * A directory (LDAP), through `ldapts`: people sign in on Novi's own page
 * with the name and password they have there.
 *
 * Novi finds the one entry a name belongs to with an account of its own
 * and then binds as that entry with the password typed: the directory says
 * whether it is right, and Novi never reads or keeps one. Each sign-in is
 * one connection, closed when it ends (`connection.ts`); what is asked on
 * it is in `directory.ts`.
 *
 * What it tells the rules of who gets in: the entry's id as the subject;
 * its name and address; and as claims, `dn`, `groups` (each group's
 * distinguished name), the attributes people sign in with, and any
 * attribute a rule or a mapping names. A directory does not say whether an
 * address is verified, so it does not count as one unless the
 * administrator vouches for it.
 */

/** This kind's `type`. */
export const LDAP_TYPE = "ldap";

export interface LdapOptions {
  /** The longest one sign-in's exchange with the directory may take, in milliseconds. */
  timeoutMs?: number;
  /** The most bytes the directory may send in it. */
  maxBytes?: number;
  /** Refused sign-ins are answered after a whole number of these, in milliseconds. */
  refusalTakesMs?: number;
  /** Name resolution, for tests; the system's when absent. */
  lookup?: HostLookup;
}

/** Claims Novi makes itself, whatever attributes the directory has by those names. */
const OWN_CLAIMS = ["dn", "groups"];

/** The claims that are attributes: those that say who someone is, and those the rules name. */
const claimed = (settings: LdapSettings, wanted: readonly string[]): string[] => [
  ...settings.loginAttributes,
  settings.nameAttribute,
  settings.emailAttribute,
  ...wanted.filter((name) => isAttributeName(name) && !OWN_CLAIMS.includes(name.toLowerCase())),
];

/** The attributes asked for of a person's entry, each once: a directory's names have no letter case. */
function attributesOf(settings: LdapSettings, wanted: readonly string[]): string[] {
  const { groups } = settings;
  const names = new Map<string, string>();
  for (const name of [
    settings.idAttribute,
    ...claimed(settings, wanted),
    ...(groups.from === "attribute" ? [groups.attribute] : []),
    // How groups of the older kind list their members.
    ...(groups.from === "search" ? ["uid"] : []),
  ]) {
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  return [...names.values()];
}

/** What the directory said of a person, for the rules of who gets in. */
function identityOf(
  settings: LdapSettings,
  person: Person,
  groups: readonly string[] | null,
  wanted: readonly string[],
): ExternalIdentity {
  const { entry, id, dn } = person;
  const claims: Record<string, Json> = {};
  // By the names the settings and the rules spell, whatever the directory's letter case.
  for (const name of claimed(settings, wanted)) {
    const value = claimOf(entry, name);
    if (value !== undefined) claims[name] = value;
  }
  claims[settings.idAttribute] = id;
  claims.dn = dn;
  if (groups !== null) claims.groups = [...groups];
  let email: string | null = null;
  for (const address of textsOf(entry, settings.emailAttribute)) {
    const parsed = emailSchema.safeParse(address);
    if (parsed.success) {
      email = parsed.data;
      break;
    }
  }
  const [name] = textsOf(entry, settings.nameAttribute);
  return { subject: id, email, emailVerified: null, name: name ?? null, claims };
}

/** A directory, with its limits. */
export function createLdapProvider(options: LdapOptions = {}): CredentialsProvider {
  const limits: ConnectionLimits = {
    timeoutMs: options.timeoutMs ?? 10_000,
    maxBytes: options.maxBytes ?? 4 * 1024 * 1024,
    lookup: options.lookup,
  };

  return {
    shape: "credentials",
    type: LDAP_TYPE,
    displayName: "LDAP",
    nameLabel: "User name",
    refusalTakesMs: options.refusalTakesMs ?? 1000,
    form: FORM,
    // The ids offered are unique everywhere, so a directory that moves to another address, or
    // another copy of it, gives the same people the same ones.
    identifies: ["idAttribute"],
    // Where Novi's own password goes, and how safely it gets there.
    resetOn: ["host", "port", "security", "caCertificate"],
    // A directory says what an address is, not whether it is verified.
    verifiesAddresses: false,

    async normalize(_services, value, secrets) {
      const settings = readSettings(value);
      if (settings.bindDn === null) delete secrets.bindPassword;
      else assertAccountPassword(secrets.bindPassword);
      return { settings: writeSettings(settings) };
    },

    async check(services, value, secrets) {
      try {
        const settings = readSettings(value);
        const account = accountOf(settings, secrets.bindPassword);
        const problem = await withDirectory(
          services.config.allowedHosts,
          settings,
          limits,
          async (client) => {
            await bindAccount(client, account);
            return peopleProblem(client, settings);
          },
        );
        return problem === null ? { ok: true } : { ok: false, problem };
      } catch (error) {
        if (!(error instanceof SignInError)) throw error;
        return {
          ok: false,
          problem: error.said ?? "The directory cannot be used as it is set up.",
        };
      }
    },

    async authenticate(services, provider, typed, guess) {
      const settings = readSettings(provider.settings);
      const account = accountOf(settings, provider.secrets.bindPassword);
      return withDirectory(services.config.allowedHosts, settings, limits, async (client) => {
        await bindAccount(client, account);
        const person = await authenticate(
          client,
          settings,
          typed,
          attributesOf(settings, provider.claims),
          (id) => guess.at(id, settings.wrongPasswords),
        );
        // The connection is the person's now; what is read of the groups is read as Novi's account.
        if (asksForGroups(settings)) await bindAccount(client, account);
        const groups = await groupsOf(client, settings, person);
        return identityOf(settings, person, groups, provider.claims);
      });
    },
  };
}
