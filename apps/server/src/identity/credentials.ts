import { setTimeout as wait } from "node:timers/promises";
import { NoviError, type TrialAnswer } from "@novi/core";
import { and, eq } from "drizzle-orm";
import { identities } from "../db/schema.ts";
import { audit } from "../services/audit.ts";
import type { Actor, RequestInfo, Services } from "../services.ts";
import { noteSignInsPaused, type SignedIn } from "./accounts.ts";
import { type CredentialsProvider, type ExternalIdentity, SignInError } from "./providers.ts";
import {
  addressKey,
  forgetAttempts,
  providerPasswordLimit,
  type RateLimit,
  SIGN_IN_PER_ACCOUNT,
  SIGN_IN_PER_ACCOUNT_ADDRESS,
  SIGN_IN_PER_ADDRESS,
  takeAttempt,
  takeAttempts,
} from "./rate-limit.ts";
import { configOf, findProvider, type ProviderRow } from "./sign-in-providers.ts";
import {
  describeTrial,
  notOffered,
  notReached,
  notSetUp,
  refusedSignIn,
  signInThrough,
} from "./through.ts";
import { isWayIn } from "./ways-in.ts";

/**
 * Signing in with a name and a password typed on Novi's page and checked
 * by a provider, for every kind of provider that does so. In order:
 *
 * 1. A password that is empty, or that a provider could take for empty, is
 *    refused before anything is counted or asked: a directory answers an
 *    empty password as success, for anyone.
 * 2. The attempt is counted as one with Novi's own passwords is: for the
 *    name from this address, for the name from anywhere, and for the
 *    address, whose count is the same one, so a provider adds no guesses.
 * 3. The kind finds the person and, once the shared code has counted the
 *    guess against them (`Guess`), sends their password on.
 * 4. The provider's rules decide who gets in (`through.ts`).
 *
 * No such person, a name of more than one, a wrong password, and a person
 * whose guesses are used up have one answer, given only at each whole
 * `refusalTakesMs` of the kind's: not every one has the same work to do,
 * and how long it took would tell them apart. What the password was is
 * held by this request alone: it is in no log, error, or row.
 */

/**
 * Characters that show nothing, which the preparation of names and
 * passwords drops (RFC 4518, 2.2; RFC 4013, 2.1): control and format
 * characters, those Unicode says to ignore, the Mongolian soft hyphen, and
 * the object replacement character.
 */
const UNSEEN = String.raw`\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u1806\uFFFC`;
const SHOWS = new RegExp(`[^\\s${UNSEEN}]`, "u");
const UNSEEN_RUNS = new RegExp(`[${UNSEEN}]+`, "gu");

/**
 * Whether a password can be sent on: it holds a character that shows, and
 * nothing a provider would stop at. RFC 4513 calls a bind with an empty
 * password unauthenticated, and directories answer it as success; one that
 * prepares a password drops the characters that show nothing, which can
 * leave none; and one written in C may end it at a NUL. One of blanks
 * alone is not empty by either document, but is no one's password, and
 * refusing it costs nobody anything. A lone half of a surrogate pair has
 * no octets of its own to send.
 */
export function canSendPassword(password: string): boolean {
  return !/[\p{Surrogate}\0]/u.test(password) && SHOWS.test(password);
}

/**
 * A name as its attempts are counted: letter case, blanks, look-alike
 * forms, and characters that show nothing make no other name, as they make
 * none to a directory.
 */
export function countedName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .replace(UNSEEN_RUNS, "")
    .trim();
}

/** Someone a provider signed in, and what their attempt counted. */
interface Checked {
  identity: ExternalIdentity;
  /** Gives back what the attempt counted: the password was right. */
  giveBack(): Promise<void>;
}

/**
 * Has the provider check a name and a password, within the limits every
 * password is held to. Throws a `rate-limited` `NoviError` past them, and
 * the kind's `SignInError` for anything else that signs no one in.
 */
async function check(
  services: Services,
  row: ProviderRow,
  kind: CredentialsProvider,
  typed: { name: string; password: string },
  request: RequestInfo,
): Promise<Checked> {
  if (!canSendPassword(typed.password)) {
    throw new NoviError("invalid-request", "Enter your password.", {
      details: { issues: [{ path: "body.password", message: "Enter your password." }] },
    });
  }
  const started = performance.now();
  const name = JSON.stringify([row.id, countedName(typed.name)]);
  const address = addressKey(request.ipAddress);
  const counted = await takeAttempts(
    services,
    [
      [SIGN_IN_PER_ACCOUNT_ADDRESS, JSON.stringify([name, address])],
      [SIGN_IN_PER_ACCOUNT, name],
      [SIGN_IN_PER_ADDRESS, address],
    ],
    async (limit) => {
      if (limit !== SIGN_IN_PER_ACCOUNT) return;
      // A name typed is not yet a person: only the log hears of it.
      await noteSignInsPaused(
        services,
        { limit, account: name, userId: async () => null },
        request,
      );
    },
  );
  const giveBack = async () => {
    for (const attempt of counted) await attempt.giveBack();
  };
  const guesses: { limit: RateLimit; key: string }[] = [];
  const guess = {
    async at(person: string, most: number) {
      const limit = providerPasswordLimit(most);
      const key = JSON.stringify([row.id, person]);
      try {
        await takeAttempt(services, limit, key);
      } catch (error) {
        if (!(error instanceof NoviError) || error.code !== "rate-limited") throw error;
        await noteSignInsPaused(
          services,
          { limit, account: key, userId: () => personAt(services, row.id, person) },
          request,
        );
        return false;
      }
      guesses.push({ limit, key });
      return true;
    },
  };
  try {
    const identity = await kind.authenticate(services, configOf(services, row), typed, guess);
    for (const { limit, key } of guesses) await forgetAttempts(services, limit, key);
    return { identity, giveBack };
  } catch (error) {
    if (error instanceof SignInError && error.failure === "refused") {
      const took = performance.now() - started;
      const rounds = Math.max(1, Math.ceil(took / kind.refusalTakesMs));
      await wait(rounds * kind.refusalTakesMs - took);
    } else {
      // Nothing was learned of the password, so nothing was guessed. What was counted against the
      // person stays: it may have been sent before the connection broke.
      await giveBack();
    }
    throw error;
  }
}

/** The account of a provider's person, if they have one here. */
async function personAt(
  services: Services,
  providerId: string,
  subject: string,
): Promise<string | null> {
  const [found] = await services.db
    .select({ userId: identities.userId })
    .from(identities)
    .where(and(eq(identities.providerId, providerId), eq(identities.subject, subject)));
  return found?.userId ?? null;
}

/**
 * Signs in with a name and password at a provider. Refused with
 * `unauthenticated` when they are not someone's there, saying nothing of
 * which part was wrong.
 */
export async function signInWithCredentials(
  services: Services,
  providerId: string,
  typed: { name: string; password: string },
  request: RequestInfo,
): Promise<SignedIn> {
  const row = await findProvider(services.db, providerId);
  const kind = row ? services.signIn.credentials(row.type) : undefined;
  if (!row || !kind || !isWayIn(services, row)) throw notOffered();
  let checked: Checked;
  try {
    checked = await check(services, row, kind, typed, request);
  } catch (error) {
    if (!(error instanceof SignInError)) throw error;
    services.logger.info("A sign-in through a provider did not sign anyone in.", {
      requestId: request.requestId,
      providerId: row.id,
      failure: error.failure,
      problem: error.problem,
      // What is wrong with the provider, for its operator; which part of a person's was, for no one.
      ...(error.failure === "refused" ? {} : { said: error.said }),
    });
    if (error.failure === "refused") {
      throw new NoviError(
        "unauthenticated",
        `${row.name} does not take that name and password. Check them and try again. After several wrong passwords, wait half an hour, and if it is still refused then, ask an administrator.`,
      );
    }
    throw error.failure === "unreachable" ? notReached(row.name) : notSetUp(row.name);
  }
  await checked.giveBack();
  const signedIn = await signInThrough(services, row.id, row.revision, checked.identity, request);
  if ("failure" in signedIn) {
    services.logger.info("A sign-in through a provider was refused by its rules.", {
      requestId: request.requestId,
      providerId: row.id,
      failure: signedIn.failure,
    });
    throw refusedSignIn(row.name, signedIn);
  }
  return signedIn;
}

/**
 * Tries a saved provider with a name and password, for an administrator:
 * counted as a sign-in is, starting no session and changing nothing.
 */
export async function tryCredentials(
  services: Services,
  actor: Actor,
  row: ProviderRow,
  kind: CredentialsProvider,
  typed: { name: string; password: string },
  request: RequestInfo,
): Promise<TrialAnswer> {
  await audit(services, services.db, actor, {
    action: "sign-in-provider.try",
    entityType: "sign-in-provider",
    entityId: row.id,
  });
  try {
    const { identity, giveBack } = await check(services, row, kind, typed, request);
    await giveBack();
    return await describeTrial(services, row, identity);
  } catch (error) {
    if (!(error instanceof SignInError)) throw error;
    return {
      status: "failed",
      failure: error.failure,
      problem: error.problem,
      ...(error.said === null ? {} : { said: error.said }),
    };
  }
}
