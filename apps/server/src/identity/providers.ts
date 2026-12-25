import type { ListChoices } from "@novi/connectors";
import {
  type FormSpec,
  type FormValue,
  type Json,
  normalizeEmail,
  type ProviderCheck,
  type Registration,
  type SignInFailure,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { users } from "../db/schema.ts";
import type { Services } from "../services.ts";
import type { OutboundFetch } from "./outbound.ts";
import type { Subject } from "./subject.ts";

/**
 * Sign-in providers come in three shapes behind one registry:
 *
 * | Shape | Signs in by | Examples |
 * | --- | --- | --- |
 * | `credentials` | A form the sign-in page posts | Passwords; later LDAP |
 * | `redirect` | Sending the browser to the provider and back | Single sign-on (`identity/oidc/`, `identity/saml/`) |
 * | `per-request` | Reading each request | Later: API keys, a trusted proxy header |
 *
 * The registry holds implementations. A redirect provider's configured
 * instances (issuer, client, admission rules) are rows of
 * `sign_in_providers`; the implementation is chosen by the row's `type`.
 */

/** Checks credentials a person typed. */
export interface CredentialsProvider {
  shape: "credentials";
  /** Its id in `SignInMethod` and in sessions' `method`: `password`. */
  id: string;
  displayName: string;
  /**
   * The account the credentials belong to, or null. Must take about as long
   * for an unknown account as for a wrong secret.
   */
  authenticate(
    services: Services,
    input: { identifier: string; secret: string },
  ): Promise<CredentialsCheck | null>;
}

/** Credentials that were right when they were checked. */
export interface CredentialsCheck {
  userId: string;
  /**
   * Whether they still are, asked inside the transaction that starts the
   * session: it locks the person's row and rereads it, so a password
   * changed or an account deactivated since the check refuses the sign-in.
   * It may write in that transaction (a rehash of the password).
   */
  confirm(tx: Executor): Promise<boolean>;
}

/** What a redirect provider learned about the person at the end of a sign-in. */
export interface ExternalIdentity {
  /** The provider's stable id for the person; with the provider, it identifies them. */
  subject: string;
  /**
   * Their address as the provider gives it, held to the schema invitations
   * use (`core`'s `emailSchema`) and normalized as it does; null when it
   * gives none or gives one that schema refuses.
   */
  email: string | null;
  /** Whether the provider says `email` is verified: yes, no, or null when it says nothing. */
  emailVerified: boolean | null;
  name: string | null;
  /** Every claim, for admission rules and group and attribute mappings. */
  claims: Record<string, Json>;
  /**
   * For a protocol whose answer proves itself, with nothing exchanged at
   * the provider that would refuse it a second time: what names this
   * answer among the provider's, and until when it would pass the checks.
   * The server records it with the session, while that time runs, and
   * refuses it again on every server.
   */
  once?: { id: string; until: Date };
  /** When the provider says the person must sign in again, where it does: the session never lasts longer. */
  endsAt?: Date | null;
  /**
   * What an administrator should know of the answer although it is good:
   * names of its kind's `problems`. A trial says them in words; a sign-in
   * goes on.
   */
  warnings?: readonly string[];
}

/** A provider's addresses on this site. */
export interface ProviderAddresses {
  /** Where the provider sends the browser back: `/auth/<slug>/callback`. */
  callback: string;
  /** Where the kind's `metadata` is served, for a kind that has it: `/auth/<slug>/metadata`. */
  metadata: string;
}

/** A configured redirect provider, as its implementation receives it. */
export interface RedirectProviderConfig {
  id: string;
  slug: string;
  addresses: ProviderAddresses;
  /** Raised by each saved change: what an implementation caches is good for one revision. */
  revision: number;
  /** Its kind's form's value, without the secret ones. */
  settings: FormValue;
  /** Its secret settings by key, decrypted. */
  secrets: Record<string, string>;
}

/**
 * A sign-in through a provider that did not sign anyone in, in Novi's terms
 * (`SIGN_IN_FAILURES`). Its message is Novi's own words for the server's
 * log; nothing the provider sent is in it. `problem` says more of what was
 * wrong, for the log and the administrator who runs a trial: one of the
 * names its kind says in words (`RedirectProvider.problems`).
 */
export class SignInError extends Error {
  readonly failure: SignInFailure;
  readonly problem: string | null;
  constructor(failure: SignInFailure, problem: string | null = null) {
    super(`A sign-in through a provider failed: ${failure}${problem ? ` (${problem})` : ""}.`);
    this.name = "SignInError";
    this.failure = failure;
    this.problem = problem;
  }
}

/** The random values of an attempt, kept in its transaction until its answer comes. */
export interface SignInAttempt {
  /** Names the attempt: the provider sends it back beside its answer. */
  state: string;
  /** Ties the answer itself to the attempt, where the protocol has the provider repeat one. */
  nonce: string;
  /** Proves to the provider that who exchanges the answer began the attempt (PKCE). */
  verifier: string;
}

/** What came back to the callback. */
export interface ProviderAnswer {
  /** The callback's address, with what the provider put in its query. */
  url: URL;
  /** The fields the browser posted, of a kind whose answer is a form; empty for any other. */
  form: ReadonlyMap<string, string>;
  /** When it came, on the database's clock, which every server shares: what it is judged at. */
  at: Date;
}

/**
 * How a kind's answer reaches the callback:
 *
 * - `query`: the provider redirects the browser there, with the attempt's
 *   state as `state` in the query.
 * - `form`: a page of the provider's has the browser post a form there,
 *   with the attempt's state in the field `state` names. Over HTTPS the
 *   cookie that binds the attempt to the browser is then one a browser
 *   sends with a post from another site (`SameSite=None`).
 */
export type AnswersBy = { by: "query" } | { by: "form"; state: string };

/**
 * Sends the browser to a provider and checks what comes back. The server
 * keeps each attempt as a single-use sign-in transaction bound to the
 * browser, and decides who gets in; the implementation supplies the
 * protocol and its settings.
 *
 * An implementation makes every request to the provider through
 * `outboundFor` (`outbound.ts`), so it is held to the operator's host
 * rules, and never puts anything the provider sent in an error's message,
 * a log, or storage.
 */
export interface RedirectProvider {
  shape: "redirect";
  /** The `type` of `sign_in_providers` rows it serves. */
  type: string;
  /** The kind's name, as the admin screens list it. */
  displayName: string;
  /** The settings an administrator enters, drawn by the admin screen as a data source's form is. */
  form: FormSpec;
  /** Names offered by this form through the provider's checked outbound requests. */
  listChoices?: ListChoices<OutboundFetch>;
  /**
   * The keys of `form` whose values say whose subjects a provider's
   * identities are (for OpenID Connect, the issuer, and the client ID,
   * which pairwise subjects depend on). While anyone has an identity at a
   * provider, a change to any of them is refused: a subject means a person
   * only at the settings it was given at.
   */
  identifies: readonly string[];
  /**
   * The form's value as it is kept: checked and tidied. Throws a
   * `NoviError` (`invalid-request`, with `details.field`) naming what is
   * wrong. `secrets` holds the secret settings it will have once saved.
   */
  normalize(
    services: Services,
    value: FormValue,
    secrets: Record<string, string>,
  ): Promise<FormValue>;
  /**
   * Whether an answer of this kind can say that an address is verified
   * (`ExternalIdentity.emailVerified`). Where none can, an address counts
   * only by the provider's rules, for a sign-in and for who is said to be
   * able to sign in alike.
   */
  verifiesAddresses: boolean;
  /**
   * Reads what the provider publishes about itself and says what is wrong,
   * for an administrator: also what the settings may be saved with and
   * people could still not sign in by.
   */
  check(services: Services, settings: FormValue): Promise<ProviderCheck>;
  /** What an administrator registers at the provider, in the order the form shows it. */
  registration(addresses: ProviderAddresses): Registration;
  /**
   * What Novi publishes about itself to a provider of this kind, served to
   * anyone at `addresses.metadata`: nothing in it is a secret or a
   * setting. Absent for a protocol without such a document.
   */
  metadata?(addresses: ProviderAddresses): { contentType: string; body: string };
  /** How the provider's answer reaches the callback. */
  answers: AnswersBy;
  /**
   * Whether these settings let people start at the provider, whose answer
   * then comes to a browser that asked for none. Absent for a protocol, or
   * an implementation, without such answers.
   */
  startsThere?(settings: FormValue): boolean;
  /**
   * The names of what a trial can find wrong with an answer, each said in
   * words for the administrator: what it is, and what to do.
   */
  problems: Readonly<Record<string, string>>;
  /**
   * Where to send the browser for `attempt`, to come back to
   * `provider.addresses.callback`. Throws `SignInError` (`unreachable`)
   * when the provider cannot be reached.
   */
  begin(
    services: Services,
    provider: RedirectProviderConfig,
    attempt: SignInAttempt,
  ): Promise<{ redirectUrl: string }>;
  /**
   * Checks `answer` against the attempt it answers, exchanges what it
   * carries, and returns who signed in. `attempt` is null for an answer
   * nobody here asked for, which comes only where `startsThere` allows it
   * and must say what makes it good for one use (`ExternalIdentity.once`).
   * Throws `SignInError` for every way it can fail.
   */
  complete(
    services: Services,
    provider: RedirectProviderConfig,
    answer: ProviderAnswer,
    attempt: SignInAttempt | null,
  ): Promise<ExternalIdentity>;
}

/** Recognizes a caller from each request, without a session. */
export interface PerRequestProvider {
  shape: "per-request";
  id: string;
  /** The subject the request authenticates as, or null to leave it to sessions. */
  authenticate(services: Services, request: Request): Promise<Subject | null>;
}

export type SignInProvider = CredentialsProvider | RedirectProvider | PerRequestProvider;

export interface SignInRegistry {
  register(provider: SignInProvider): void;
  credentials(id: string): CredentialsProvider | undefined;
  redirect(type: string): RedirectProvider | undefined;
  perRequest(): PerRequestProvider[];
  list(): SignInProvider[];
}

export function createSignInRegistry(): SignInRegistry {
  const credentials = new Map<string, CredentialsProvider>();
  const redirect = new Map<string, RedirectProvider>();
  const perRequest = new Map<string, PerRequestProvider>();
  return {
    register(provider) {
      const [map, key] =
        provider.shape === "credentials"
          ? [credentials as Map<string, SignInProvider>, provider.id]
          : provider.shape === "redirect"
            ? [redirect as Map<string, SignInProvider>, provider.type]
            : [perRequest as Map<string, SignInProvider>, provider.id];
      if (map.has(key))
        throw new Error(`A ${provider.shape} sign-in provider "${key}" is already registered.`);
      map.set(key, provider);
    },
    credentials: (id) => credentials.get(id),
    redirect: (type) => redirect.get(type),
    perRequest: () => [...perRequest.values()],
    list: () => [...credentials.values(), ...redirect.values(), ...perRequest.values()],
  };
}

/** Email and password, checked against the scrypt hash stored with the person. */
export const passwordProvider: CredentialsProvider = {
  shape: "credentials",
  id: "password",
  displayName: "Email and password",
  async authenticate(services, { identifier, secret }) {
    const email = normalizeEmail(identifier.trim());
    // The account whose address it is: verified, as only one account's is.
    const [user] = await services.db
      .select({ id: users.id, passwordHash: users.passwordHash, active: users.active })
      .from(users)
      .where(and(eq(users.email, email), eq(users.emailVerified, true)));
    if (!user?.active || user.passwordHash === null) {
      await services.passwords.burn(secret);
      return null;
    }
    const verified = user.passwordHash;
    const result = await services.passwords.verify(secret, verified);
    if (!result.ok) return null;
    // Hashed here, outside the transaction; written there only over the hash that was verified.
    const rehash = result.needsRehash ? await services.passwords.hash(secret) : null;
    return {
      userId: user.id,
      async confirm(tx) {
        const [current] = await tx
          .select({ passwordHash: users.passwordHash, active: users.active })
          .from(users)
          .where(eq(users.id, user.id))
          .for("update");
        if (!current?.active || current.passwordHash !== verified) return false;
        if (rehash !== null) {
          await tx
            .update(users)
            .set({ passwordHash: rehash, updatedAt: services.clock.now() })
            .where(and(eq(users.id, user.id), eq(users.passwordHash, verified)));
        }
        return true;
      },
    };
  },
};
