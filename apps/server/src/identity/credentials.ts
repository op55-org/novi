import { setTimeout as wait } from "node:timers/promises";
import { keepsServiceWords } from "@novi/connectors";
import {
  canSendPassword,
  isStorable,
  NoviError,
  type TrialAnswer,
  UNSEEN_CHARACTERS,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import { identities } from "../db/schema.ts";
import { audit } from "../services/audit.ts";
import { withoutItsSecrets } from "../services/parts.ts";
import type { Actor, RequestInfo, Services } from "../services.ts";
import { noteSignInsPaused, type SignedIn } from "./accounts.ts";
import { GUESSES, takeGuess } from "./guesses.ts";
import {
  type CredentialsProvider,
  type ExternalIdentity,
  type Guess,
  SignInError,
} from "./providers.ts";
import {
  addressKey,
  SIGN_IN_PER_ACCOUNT,
  SIGN_IN_PER_ACCOUNT_ADDRESS,
  SIGN_IN_PER_ADDRESS,
  takeAttempts,
} from "./rate-limit.ts";
import { configOf, findProvider, type ProviderRow, secretsLost } from "./sign-in-providers.ts";
import {
  believable,
  describeTrial,
  failedTrial,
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

const UNSEEN_RUNS = new RegExp(`[${UNSEEN_CHARACTERS}]+`, "gu");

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
  if (secretsLost(services, row)) {
    services.logger.warn(
      "A sign-in through a provider could not begin: its saved secret cannot be read with this server's secret key.",
      { requestId: request.requestId, providerId: row.id },
    );
    throw notSetUp(row.name);
  }
  const config = configOf(services, row);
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
  const guess: Guess = {
    async at(person, most) {
      const account = JSON.stringify([row.id, person]);
      const pending = await takeGuess(services, account, most);
      if (pending === null) {
        await noteSignInsPaused(
          services,
          { limit: GUESSES, account, userId: () => personAt(services, row.id, person) },
          request,
        );
      }
      return pending;
    },
  };
  try {
    const said = await kind.authenticate(services, config, typed, guess);
    return { identity: believable(said), giveBack };
  } catch (thrown) {
    // The password typed is as sealed as the provider's own secrets are. A short one is in
    // ordinary words by chance: a `SignInError`'s, which the kind wrote, are not lost to it.
    const byChance = thrown instanceof SignInError && !keepsServiceWords([typed.password]);
    const error = withoutItsSecrets(thrown, {
      failed: "Novi could not check the name and password with this provider.",
      secrets: [...Object.values(config.secrets), ...(byChance ? [] : [typed.password])],
    });
    if (error instanceof SignInError && error.failure === "refused") {
      const took = performance.now() - started;
      const rounds = Math.max(1, Math.ceil(took / kind.refusalTakesMs));
      await wait(rounds * kind.refusalTakesMs - took);
    } else {
      // It was not refused for what was typed, so nothing was guessed. What is counted against the
      // person the kind has said, by how the password was answered.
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
  // Asked before the provider's answer was judged: no account has an id that cannot be kept.
  if (!isStorable(subject)) return null;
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
    if (error.failure === "change-password") {
      throw new NoviError(
        "forbidden",
        `${row.name} wants your password changed before you sign in with it. Change it there, then sign in here with the new one.`,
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
    return failedTrial(services, row, error);
  }
}
