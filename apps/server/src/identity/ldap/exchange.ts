import { emailSchema, type Json } from "@novi/core";
import type { ExternalIdentity, Guess, ProviderConfig } from "../providers.ts";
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
import { isAttributeName, type LdapSettings } from "./settings.ts";

/**
 * The two exchanges Novi has with a directory, each on one connection: a
 * check of its settings, and a sign-in.
 */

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

/** What keeps the directory from being used as it is set up, in words; null for nothing. */
export function check(
  allowedHosts: readonly string[],
  settings: LdapSettings,
  password: string | undefined,
  limits: ConnectionLimits,
): Promise<string | null> {
  const account = accountOf(settings, password);
  return withDirectory(allowedHosts, settings, limits, async (client) => {
    await bindAccount(client, account);
    return peopleProblem(client, settings);
  });
}

/** Who `typed` signs in as; throws a `SignInError` for anyone else. */
export function signIn(
  allowedHosts: readonly string[],
  settings: LdapSettings,
  provider: ProviderConfig,
  limits: ConnectionLimits,
  typed: { name: string; password: string },
  guess: Guess,
): Promise<ExternalIdentity> {
  const account = accountOf(settings, provider.secrets.bindPassword);
  return withDirectory(allowedHosts, settings, limits, async (client) => {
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
}
