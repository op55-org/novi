import { randomBytes } from "node:crypto";
import { canSendPassword, type Json } from "@novi/core";
import {
  AndFilter,
  type Client,
  type Entry,
  EqualityFilter,
  type Filter,
  FilterParser,
  OrFilter,
  PasswordPolicyControl,
  PasswordPolicyError,
  PresenceFilter,
} from "ldapts";
import type { GuessAnswer, PendingGuess } from "../guesses.ts";
import { SignInError } from "../providers.ts";
import { misconfigured, resultCode } from "./connection.ts";
import { isUsableDn, type LdapSettings } from "./settings.ts";

/**
 * What Novi asks a directory: who has a name, whether a password is
 * theirs, and the groups they are in.
 *
 * Text a person typed reaches the directory in two places only: a name as
 * the value of an equality filter, built as a value and never written into
 * a filter's text, so no character of it means anything there; and a
 * password as a bind's. No distinguished name is ever made of typed text:
 * the one a password is tried on is the entry's own, as the directory gave
 * it.
 *
 * A referral, to follow or in place of an answer, is never followed: it
 * would send Novi, and a password with it, wherever the directory said.
 */

/** Result codes of RFC 4511 (appendix A) that are told apart. */
const CODES = {
  sizeLimit: 4,
  strongerAuthentication: 8,
  referral: 10,
  confidentiality: 13,
  noSuchObject: 32,
  invalidCredentials: 49,
  insufficientAccess: 50,
  busy: 51,
  unavailable: 52,
} as const;

/** Entries asked for at a time. */
const PAGE = 500;

/** The most groups read for one person, those of nested groups among them. */
const MAX_GROUPS = 1000;

/** Groups asked about in one filter, or at the same time. */
const GROUPS_AT_ONCE = 25;

const tooManyGroups = () =>
  misconfigured(
    `The person is in more than ${MAX_GROUPS} groups, which is more than Novi reads. Read groups from a narrower search base, or without the groups they are in.`,
  );

/** The entries a search finds, or, past `most`, the first ones past it. */
async function found(
  client: Client,
  base: string,
  options: {
    filter?: Filter;
    scope?: "base" | "sub";
    attributes: string[];
    idAttribute?: string;
  },
  most: number,
): Promise<Entry[]> {
  const entries: Entry[] = [];
  const pages = client.searchPaginated(base, {
    scope: options.scope ?? "sub",
    ...(options.filter ? { filter: options.filter } : {}),
    attributes: options.attributes,
    ...(options.idAttribute ? { explicitBufferAttributes: [options.idAttribute] } : {}),
    paged: { pageSize: Math.min(most + 1, PAGE) },
  });
  for await (const page of pages) {
    entries.push(...page.searchEntries);
    if (entries.length > most) break;
  }
  return entries;
}

/** What a search that failed is told as, for a base an administrator entered. */
function searchProblem(error: unknown, base: string): unknown {
  const code = resultCode(error);
  if (code === null) return error;
  switch (code) {
    case CODES.noSuchObject:
      return misconfigured(`Novi found nothing at ${base}, or its account may not see it.`);
    case CODES.insufficientAccess:
      return misconfigured(`The directory does not let Novi search ${base}.`);
    case CODES.referral:
      return misconfigured(
        `The directory sends Novi to another server for ${base}, which Novi does not follow. Enter that server instead.`,
      );
    default:
      return notNow(code) ?? error;
  }
}

/** An attribute's values, by its name in any letter case, as the directory may write it. */
export function valuesOf(entry: Entry, name: string): (string | Buffer)[] {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(entry)) {
    if (key === "dn" || key.toLowerCase() !== wanted) continue;
    return Array.isArray(value) ? value : [value];
  }
  return [];
}

/** An attribute's values that are text. */
export const textsOf = (entry: Entry, name: string): string[] =>
  valuesOf(entry, name).filter((value) => typeof value === "string" && value !== "") as string[];

/** Bytes as text that holds them exactly: `0x` and their digits. */
const asDigits = (value: Buffer) => `0x${value.toString("hex")}`;

/** An attribute's values as a claim: the one value, or the list of them; undefined when it has none. */
export function claimOf(entry: Entry, name: string): Json | undefined {
  const values = valuesOf(entry, name).map((value) =>
    typeof value === "string" ? value : asDigits(value),
  );
  return values.length > 1 ? values : values[0];
}

/**
 * The entry's id: its one value of the id attribute, as itself where it is
 * plain text (`entryUUID`), else its bytes' digits (`objectGUID`), which
 * no plain id begins like. Null when it has none, or several.
 */
export function idOf(entry: Entry, attribute: string): string | null {
  const [value, ...more] = valuesOf(entry, attribute);
  if (value === undefined || more.length > 0) return null;
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  if (bytes.length === 0 || bytes.length > 120) return null;
  const text = bytes.toString("latin1");
  return /^[\x21-\x7e]+$/.test(text) && !text.startsWith("0x") ? text : asDigits(bytes);
}

/** The account Novi finds people as. */
interface Account {
  dn: string;
  password: string;
}

/**
 * The account the settings and its stored password make, or null for no
 * one; asked before anything is connected to. A password that could be
 * taken for none is refused, since the bind would be one by no one,
 * answered as success.
 */
export function accountOf(
  { bindDn }: Pick<LdapSettings, "bindDn">,
  password: string | undefined,
): Account | null {
  if (bindDn === null) return null;
  if (password === undefined || !canSendPassword(password)) {
    throw misconfigured("Novi's own account has no password it could use. Enter it again.");
  }
  return { dn: bindDn, password };
}

/** How a directory answered a bind. */
interface Bound {
  /** The result's code; 0 when it took the name and password. */
  code: number;
  /** Whether it marked the password as one that must be changed before anything else. */
  mustChange: boolean;
  /** Whether it marked the account as locked, which it says whatever the password. */
  locked: boolean;
}

/**
 * Binds, asking what the directory's password policy says of the password
 * (draft-behera-ldap-password-policy, 6). A directory that has no such
 * answer passes over the question, which is not marked critical (RFC 4511,
 * 4.1.11). One that has it says of a password set by someone else, or past
 * its time, that it must be changed: often with success, for a session
 * that may do nothing but change it; and of an account it locked, that it
 * did. Warnings of a password still good are not read.
 */
async function bind(client: Client, dn: string, password: string): Promise<Bound> {
  const policy = new PasswordPolicyControl();
  let code = 0;
  try {
    await client.bind(dn, password, policy);
  } catch (error) {
    const refused = resultCode(error);
    if (refused === null) throw error;
    code = refused;
  }
  const { error: marked, graceAuthNsRemaining: grace } = policy.value ?? {};
  return {
    code,
    mustChange:
      marked === PasswordPolicyError.ChangeAfterReset ||
      marked === PasswordPolicyError.PasswordExpired ||
      // Let in this time with a password that has expired, one of a few times it will be.
      grace !== undefined,
    locked: marked === PasswordPolicyError.AccountLocked,
  };
}

/** Becomes the account Novi finds people as, or no one. */
export async function bindAccount(client: Client, account: Account | null): Promise<void> {
  const { code, mustChange } = await bind(client, account?.dn ?? "", account?.password ?? "");
  if (mustChange) {
    throw misconfigured(
      "The directory wants the password of Novi's own account changed. Give it a new one there, and enter that here.",
    );
  }
  if (code === 0) return;
  throw (
    notNow(code) ??
    misconfigured(
      account === null
        ? "The directory lets no one search without an account. Enter one."
        : "The directory does not take the account and password Novi finds people with. Check both.",
    )
  );
}

/** A result that says something of the directory, whoever asks and whatever for. */
function notNow(code: number): SignInError | null {
  switch (code) {
    case CODES.busy:
    case CODES.unavailable:
      return new SignInError("unreachable", null, "The directory says it is busy. Try again.");
    case CODES.strongerAuthentication:
    case CODES.confidentiality:
      return misconfigured(
        "The directory takes passwords over an encrypted connection only. Change the connection security.",
      );
    default:
      return null;
  }
}

/**
 * What a guess at a person's password came to, by how the directory
 * answered. One result alone says that a password is wrong. Any other is of
 * something else (a locked account, a rule, a failure, another server), and
 * so is that one where the directory marks the account as locked. Marked as
 * expired, the password was looked at and is likely right, but a directory
 * might say so before it looks. Where it says nothing beside that result,
 * a locked account and a wrong password are the same answer, and count.
 */
function judged({ code, mustChange, locked }: Bound): GuessAnswer {
  if (locked) return "not-judged";
  if (code === 0) return "right";
  return code === CODES.invalidCredentials && !mustChange ? "wrong" : "not-judged";
}

/**
 * Tries a password as an entry's, and says what the directory made of it:
 * only `right` signs anyone in. Throws where it takes no one's now, or
 * wants this one changed. What became of it is said to `guess` at once,
 * before anything else is asked: a guess the connection broke under is
 * left as one that may have been counted.
 */
async function tryPassword(
  client: Client,
  dn: string,
  password: string,
  guess: PendingGuess | null,
): Promise<GuessAnswer> {
  const bound = await bind(client, dn, password);
  const answer = judged(bound);
  await guess?.answered(answer);
  if (bound.mustChange) {
    throw new SignInError(
      "change-password",
      null,
      "The directory wants this password changed before it is used. It is changed there, not in Novi.",
    );
  }
  const problem = notNow(bound.code);
  if (problem) throw problem;
  return answer;
}

/** Whether text a person typed can be a name: every character is one, and none ends it early. */
const canBeName = (name: string) => !/[\p{Cc}\p{Surrogate}\uFFFD]/u.test(name);

const random = () => randomBytes(18).toString("base64url");

/** `filter`, among the entries the administrator's own filter leaves. */
function amongPeople({ personFilter }: LdapSettings, filter: Filter): Filter {
  return personFilter === null
    ? filter
    : new AndFilter({ filters: [FilterParser.parseString(personFilter), filter] });
}

/** The entries whose sign-in attributes hold `name`, two at most. */
async function named(
  client: Client,
  settings: LdapSettings,
  name: string,
  attributes: string[],
): Promise<Entry[]> {
  // A name that cannot be one is searched for as a name nobody has, so that it takes as long.
  const value = canBeName(name) ? name : random();
  const anyOf = new OrFilter({
    filters: settings.loginAttributes.map((attribute) => new EqualityFilter({ attribute, value })),
  });
  const filter = amongPeople(settings, anyOf);
  const { base, idAttribute } = settings;
  try {
    return await found(client, base, { filter, attributes, idAttribute }, 1);
  } catch (error) {
    // More than the directory gives at once is more than one.
    if (resultCode(error) === CODES.sizeLimit) return [];
    throw searchProblem(error, base);
  }
}

/** Someone the directory said the name and password belong to. */
export interface Person {
  /** Their entry's distinguished name, as the directory gave it. */
  dn: string;
  id: string;
  entry: Entry;
}

/**
 * Finds the one entry a name belongs to and tries the password on it, once
 * `guessAt` has counted it for the person found, and unless it says it may
 * not be tried.
 *
 * A password the directory wants changed first is `change-password`: right
 * or not far from it, and signing no one in. Nobody, more than one, an
 * entry whose password may not be tried, one the directory refuses whatever
 * its password, and a wrong password are all `refused`, and all ask the
 * directory the same: one search and one bind. Where there is no one to
 * try the password on, the bind is to a random name nobody has, with a
 * random password, so no one's failures are counted for it. `said` tells
 * them apart for an administrator's trial alone.
 */
export async function authenticate(
  client: Client,
  settings: LdapSettings,
  typed: { name: string; password: string },
  attributes: string[],
  guessAt: (person: string) => Promise<PendingGuess | null>,
): Promise<Person> {
  const refused = (said: string) => new SignInError("refused", null, said);
  const entries = await named(client, settings, typed.name, attributes);
  const [entry] = entries.length === 1 ? entries : [];
  const person =
    entry && isUsableDn(entry.dn)
      ? { entry, dn: entry.dn, id: idOf(entry, settings.idAttribute) }
      : null;
  const guess = person && (await guessAt(person.id ?? person.dn));
  if (person === null || guess === null) {
    await tryPassword(client, `cn=${random()},${settings.base}`, random(), null);
    throw refused(
      person
        ? "Too many wrong passwords in a row for this person. Wait half an hour."
        : entries.length > 0
          ? "More than one entry has that name, so Novi signs none of them in."
          : "One entry must have that name, and none does, or the directory gives too many.",
    );
  }
  const answer = await tryPassword(client, person.dn, typed.password, guess);
  if (answer !== "right") {
    throw refused(
      answer === "wrong"
        ? "The directory did not take the password."
        : "The directory refused them without judging the password. Their account may be locked there, or kept out by one of its rules.",
    );
  }
  const { dn, id } = person;
  if (id === null) {
    throw misconfigured(
      `Their entry has no single ${settings.idAttribute} that Novi's account can read. Choose another attribute they are identified by, or let the account read it.`,
    );
  }
  return { dn, id, entry: person.entry };
}

/** The distinguished names a groups attribute lists. */
function groupNames(entry: Entry, attribute: string): string[] {
  // Active Directory gives a long list in parts, each named for its range: past any number read here.
  const part = `${attribute.toLowerCase()};range=`;
  if (Object.keys(entry).some((key) => key.toLowerCase().startsWith(part))) throw tooManyGroups();
  return textsOf(entry, attribute).filter(isUsableDn);
}

/** Runs `ask` for each of `items`, some at a time. */
async function eachOf<T, R>(items: readonly T[], ask: (item: T) => Promise<R>): Promise<R[]> {
  const answers: R[] = [];
  for (let from = 0; from < items.length; from += GROUPS_AT_ONCE) {
    answers.push(...(await Promise.all(items.slice(from, from + GROUPS_AT_ONCE).map(ask))));
  }
  return answers;
}

/** The groups a group's own entry says it is in. */
async function groupsOfGroup(client: Client, dn: string, attribute: string): Promise<string[]> {
  try {
    const [entry] = await found(client, dn, { scope: "base", attributes: [attribute] }, 0);
    return entry ? groupNames(entry, attribute) : [];
  } catch (error) {
    // One on another server, or that Novi's account may not read, counts itself and leads nowhere.
    const code = resultCode(error);
    if (
      code === CODES.noSuchObject ||
      code === CODES.insufficientAccess ||
      code === CODES.referral
    ) {
      return [];
    }
    throw error;
  }
}

/** The groups under the search base that list any of `members`. */
async function groupsListing(
  client: Client,
  base: string,
  attribute: string,
  members: readonly string[],
): Promise<string[]> {
  const filter = new OrFilter({
    filters: members.map((value) => new EqualityFilter({ attribute, value })),
  });
  try {
    const entries = await found(client, base, { filter, attributes: ["1.1"] }, MAX_GROUPS);
    return entries.map((entry) => entry.dn).filter(isUsableDn);
  } catch (error) {
    if (resultCode(error) === CODES.sizeLimit) throw tooManyGroups();
    throw searchProblem(error, base);
  }
}

/** Whether the groups of a person take more searches, which their own account may not be allowed. */
export const asksForGroups = ({ groups }: Pick<LdapSettings, "groups">): boolean =>
  groups.from === "search" || (groups.from === "attribute" && groups.nested);

/**
 * The groups a person is in, by distinguished name: those their entry
 * lists, or those that list them; with `nested`, the groups those are in
 * too, each read once, however they contain each other. More than Novi
 * reads refuses the sign-in: leaving some out would take access away, or
 * keep it, without a word.
 */
export async function groupsOf(
  client: Client,
  { groups }: Pick<LdapSettings, "groups">,
  person: Person,
): Promise<string[] | null> {
  if (groups.from === "none") return null;
  const { attribute, nested } = groups;
  // The older kind of group (RFC 2307) lists its members' user names, and holds no groups.
  const byName = groups.from === "search" && attribute.toLowerCase() === "memberuid";
  const among = async (members: readonly string[]): Promise<string[]> => {
    if (groups.from === "attribute") {
      return (await eachOf(members, (dn) => groupsOfGroup(client, dn, attribute))).flat();
    }
    const batches: string[][] = [];
    for (let from = 0; from < members.length; from += GROUPS_AT_ONCE) {
      batches.push(members.slice(from, from + GROUPS_AT_ONCE));
    }
    const answers: string[][] = [];
    for (const batch of batches) {
      answers.push(await groupsListing(client, groups.base, attribute, batch));
    }
    return answers.flat();
  };

  const all = new Map<string, string>();
  /** Adds the groups not met yet, and returns them. */
  const add = (names: readonly string[]): string[] => {
    const fresh: string[] = [];
    for (const name of names) {
      const key = name.toLowerCase();
      if (all.has(key)) continue;
      all.set(key, name);
      fresh.push(name);
    }
    if (all.size > MAX_GROUPS) throw tooManyGroups();
    return fresh;
  };

  let next = add(
    groups.from === "attribute"
      ? groupNames(person.entry, attribute)
      : await among(byName ? textsOf(person.entry, "uid") : [person.dn]),
  );
  while (nested && !byName && next.length > 0) next = add(await among(next));
  return [...all.values()];
}

/** What is wrong with where people are searched for, in words; null when someone there can sign in. */
export async function peopleProblem(
  client: Client,
  settings: LdapSettings,
): Promise<string | null> {
  const { base, idAttribute, loginAttributes } = settings;
  const filter = amongPeople(
    settings,
    new OrFilter({
      filters: loginAttributes.map((attribute) => new PresenceFilter({ attribute })),
    }),
  );
  let entry: Entry | undefined;
  try {
    [entry] = await found(client, base, { filter, attributes: [idAttribute], idAttribute }, 0);
  } catch (error) {
    if (resultCode(error) === CODES.sizeLimit) return null;
    throw searchProblem(error, base);
  }
  if (!entry) {
    return `Novi found no one under ${base} with ${loginAttributes.join(" or ")}. Check the search base and what people sign in with.`;
  }
  return idOf(entry, idAttribute) === null
    ? `The people under ${base} have no ${idAttribute} that Novi's account can read. Choose another attribute they are identified by.`
    : null;
}
