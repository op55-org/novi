import type { ListChoices } from "@novi/connectors";
import {
  type FormSpec,
  type FormValue,
  type Json,
  normalizeEmail,
  type ProviderCheck,
  type SignInFailure,
  type TrialProblem,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { users } from "../db/schema.ts";
import type { Services } from "../services.ts";
import type { PendingGuess } from "./guesses.ts";
import type { OutboundFetch } from "./outbound.ts";

/**
 * Sign-in providers come in three shapes behind one registry, beside
 * Novi's own passwords:
 *
 * | Shape | Signs in by | Shared code |
 * | --- | --- | --- |
 * | `redirect` | Sending the browser to the provider and back | `redirect.ts` |
 * | `credentials` | A name and a password typed on Novi's page, checked elsewhere | `credentials.ts` |
 * | `per-request` | Reading each request, which says by itself who it is from | `arrival.ts` |
 *
 * The registry holds kinds: implementations. A kind's configured instances
 * (its settings, admission rules, mappings) are rows of
 * `sign_in_providers`; the implementation is chosen by the row's `type`.
 * Who gets in, and what they are given, is the same for every shape
 * (`admission.ts`, `through.ts`).
 */

/** Checks the password a person has here, in Novi. */
export interface PasswordProvider {
  shape: "password";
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

/** What a provider said of the person at the end of a sign-in. */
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
}

/** A configured provider, as its implementation receives it. */
export interface ProviderConfig {
  id: string;
  slug: string;
  /** Raised by each saved change: what an implementation caches is good for one revision. */
  revision: number;
  /** Its kind's form's value, without the secret ones. */
  settings: FormValue;
  /** Its secret settings by key, decrypted. */
  secrets: Record<string, string>;
  /**
   * The claims its rules read (the required claim, the mapped ones), for a
   * kind that asks for what it needs by name.
   */
  claims: readonly string[];
}

/** A configured redirect provider, as its implementation receives it. */
export type RedirectProviderConfig = ProviderConfig;

/**
 * A sign-in through a provider that did not sign anyone in, in Novi's terms
 * (`SIGN_IN_FAILURES`). Its message is Novi's own words for the server's
 * log; nothing the provider sent is in it. `problem` says more of what was
 * wrong, for the administrator who runs a trial.
 */
export class SignInError extends Error {
  readonly failure: SignInFailure;
  readonly problem: TrialProblem | null;
  /**
   * What was wrong in the kind's own words, for the administrator who runs
   * a trial or a check, where no shared problem says it. The kind writes
   * it: nothing the provider sent, nor anything the person typed, is in it.
   */
  readonly said: string | null;
  constructor(
    failure: SignInFailure,
    problem: TrialProblem | null = null,
    said: string | null = null,
  ) {
    super(`A sign-in through a provider failed: ${failure}${problem ? ` (${problem})` : ""}.`);
    this.name = "SignInError";
    this.failure = failure;
    this.problem = problem;
    this.said = said;
  }
}

/**
 * What every kind an administrator sets up has, whatever its shape: its
 * form, and the rules of its settings.
 *
 * An implementation makes every request to the provider through
 * `createOutbound` (`outbound.ts`) or `connectors`' `outboundSocket`, so it
 * is held to the operator's host rules, and never puts anything the
 * provider sent in an error's message, a log, or storage.
 */
export interface ProviderKind {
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
   * The keys of `form` that say where its secrets are sent. A change to
   * any of them asks for the stored secrets again, so that saving or
   * checking other settings cannot send one somewhere it was not entered
   * for.
   */
  resetOn?: readonly string[];
  /**
   * Why a provider with these settings cannot be used on this server, in
   * words that say what to do; null when it can. Asked as one is turned
   * on, at every sign-in, and wherever who can sign in is counted
   * (`ways-in.ts`), so it reads what it is given and nothing slower.
   */
  cannotUse?(services: Pick<Services, "config">, settings: FormValue): string | null;
  /**
   * The form's value as it is kept: checked and tidied. Throws a
   * `NoviError` (`invalid-request`, with `details.field`) naming what is
   * wrong. `secrets` holds the secret settings it will have once saved; one
   * its settings have no use for any more may be deleted from it.
   */
  normalize(
    services: Services,
    value: FormValue,
    secrets: Record<string, string>,
  ): Promise<FormValue>;
  /**
   * Asks the provider about itself and says what is wrong, for an
   * administrator. `secrets` holds the secret settings typed, and the
   * stored ones left alone.
   */
  check(
    services: Services,
    settings: FormValue,
    secrets: Record<string, string>,
  ): Promise<ProviderCheck>;
}

/**
 * Sends the browser to a provider and checks what comes back. The server
 * keeps each attempt as a single-use sign-in transaction bound to the
 * browser, and decides who gets in; the implementation supplies the
 * protocol and its settings.
 */
export interface RedirectProvider extends ProviderKind {
  shape: "redirect";
  /**
   * Where to send the browser, given the attempt's random `state` and
   * `nonce`, its PKCE `verifier`, and the callback address it must come
   * back to. Throws `SignInError` (`unreachable`) when the provider cannot
   * be reached.
   */
  begin(
    services: Services,
    provider: RedirectProviderConfig,
    attempt: { state: string; nonce: string; verifier: string; redirectUri: string },
  ): Promise<{ redirectUrl: string }>;
  /**
   * Checks the callback (`callbackUrl`, with what the provider sent in its
   * query) against the attempt, exchanges what it carries, and returns who
   * signed in. Throws `SignInError` for every way it can fail.
   */
  complete(
    services: Services,
    provider: RedirectProviderConfig,
    attempt: { callbackUrl: URL; state: string; nonce: string; verifier: string },
  ): Promise<ExternalIdentity>;
}

/** Guesses at people's passwords, counted by the shared code before each is sent on (`guesses.ts`). */
export interface Guess {
  /**
   * The guess at the password of `person` (their stable id at the
   * provider, however their name was typed), counted; the kind sends it on
   * and says how it was `answered` before it asks the provider anything
   * else. Null when it may not be tried: at most `most` wrong ones in a
   * row are, then none for half an hour after the last. The kind then
   * answers as it does to a wrong password, having sent none.
   */
  at(person: string, most: number): Promise<PendingGuess | null>;
}

/**
 * Checks a name and a password typed on Novi's page somewhere else. The
 * shared code draws the form, refuses an empty password before anything is
 * asked, counts attempts, makes refusals take one time, and decides who
 * gets in; the implementation asks the provider.
 *
 * The password is held for the request alone, and is in no error, log, or
 * trace.
 */
export interface CredentialsProvider extends ProviderKind {
  shape: "credentials";
  /** What the sign-in page calls the name: "User name". */
  nameLabel: string;
  /**
   * A refused name or password is answered after a whole number of these,
   * in milliseconds, so that one that had less to do does not answer
   * sooner. Longer than a refusal usually takes.
   */
  refusalTakesMs: number;
  /**
   * Who the name and password belong to. Throws `SignInError`: `refused`
   * for no such person, more than one, and a wrong password alike;
   * `change-password` when the provider wants theirs changed first;
   * `unreachable` when the provider does not answer; `invalid-response`
   * when it is not set up so that anyone can be signed in.
   */
  authenticate(
    services: Services,
    provider: ProviderConfig,
    typed: { name: string; password: string },
    guess: Guess,
  ): Promise<ExternalIdentity>;
}

/** What a kind that reads each request is given of one. */
export interface Arrival {
  /** Whether it came straight from an address in `NOVI_SIGN_IN_PROXIES`. */
  fromSignInProxy: boolean;
  /** A header's values, one for each time it was sent; none when it was not. */
  header(name: string): readonly string[];
}

/**
 * Reads who each request is from. The shared code begins Novi's own
 * session with it, and asks again at every request of that session; it
 * never stands in for a session, nor for a token.
 */
export interface PerRequestProvider extends ProviderKind {
  shape: "per-request";
  /**
   * Who the request says it is from; null when it says nothing the kind
   * may believe. Throws `SignInError` for one that says it in a way that
   * cannot be believed. Reads the request and nothing else: it is asked
   * at every one.
   */
  read(settings: FormValue, arrival: Arrival): ExternalIdentity | null;
}

/** A kind of provider administrators set up. */
export type ConfiguredProvider = RedirectProvider | CredentialsProvider | PerRequestProvider;

export type SignInProvider = PasswordProvider | ConfiguredProvider;

export interface SignInRegistry {
  register(provider: SignInProvider): void;
  /** Novi's own passwords; undefined where this server has none. */
  password(): PasswordProvider | undefined;
  /** The kind of a configured provider's `type`, whatever its shape. */
  kind(type: string): ConfiguredProvider | undefined;
  /** Every kind administrators can set up, in the order registered. */
  kinds(): ConfiguredProvider[];
  /** The kind of that `type`, if it has that shape. */
  redirect(type: string): RedirectProvider | undefined;
  credentials(type: string): CredentialsProvider | undefined;
  perRequest(type: string): PerRequestProvider | undefined;
}

export function createSignInRegistry(): SignInRegistry {
  let password: PasswordProvider | undefined;
  const kinds = new Map<string, ConfiguredProvider>();
  const shaped = <S extends ConfiguredProvider["shape"]>(type: string, shape: S) => {
    const kind = kinds.get(type);
    return kind?.shape === shape ? (kind as Extract<ConfiguredProvider, { shape: S }>) : undefined;
  };
  return {
    register(provider) {
      if (provider.shape === "password") {
        if (password) throw new Error("Passwords are already registered.");
        password = provider;
        return;
      }
      if (kinds.has(provider.type))
        throw new Error(`A sign-in provider "${provider.type}" is already registered.`);
      kinds.set(provider.type, provider);
    },
    password: () => password,
    kind: (type) => kinds.get(type),
    kinds: () => [...kinds.values()],
    redirect: (type) => shaped(type, "redirect"),
    credentials: (type) => shaped(type, "credentials"),
    perRequest: (type) => shaped(type, "per-request"),
  };
}

/** Email and password, checked against the scrypt hash stored with the person. */
export const passwordProvider: PasswordProvider = {
  shape: "password",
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
