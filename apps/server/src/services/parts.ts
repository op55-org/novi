import {
  errorHoldsSecret,
  errorWithoutSecrets,
  holdsSecret,
  keepsServiceWords,
  withoutSecrets,
} from "@novi/connectors";
import { isNoviError, NoviError } from "@novi/core";
import { SignInError } from "../identity/providers.ts";
import { codeOf, logsWords } from "../platform/logger.ts";
import type { Services } from "../services.ts";

/**
 * Calling a part that is given sealed values opened (a channel, a sign-in
 * provider, a driver), whoever wrote it. What it throws may quote them: a relay's
 * answer, a request's address, a library's error. So nothing it throws
 * goes further as it is, to a person, a log, or a row.
 */
export interface PartCall {
  /** What did not work, as a sentence for whoever asked, said where the part's own words cannot be. */
  failed: string;
  /** Every sealed value the part is given for this call. */
  secrets: readonly string[];
  /** Which part it is, and what the call was for, as a log line says it: ids, and no words of the part's. */
  about: Record<string, string | undefined>;
}

/**
 * Runs `run`, a call of a part, and throws only what may be told of what it
 * throws: a `NoviError` with its code and its words, `secrets` taken out in
 * each form an honest echo of them takes, or a `SignInError`, without them
 * too. Anything else becomes `failed`, and the log keeps the name of its
 * class, with Node's code for it where it has one: a part's package that
 * cannot be loaded is told by that (`ERR_MODULE_NOT_FOUND`).
 */
export function callPart<T>(services: Pick<Services, "logger">, call: PartCall, run: () => T): T {
  const told = (error: unknown): Error => {
    if (error instanceof SignInError) return keptFailure(error, call);
    if (isNoviError(error)) return keptWords(error, call);
    const code = codeOf(error);
    const nodes =
      code !== undefined && /^ERR_[A-Z0-9_]+$/.test(code) && !holdsSecret(code, call.secrets);
    services.logger.warn("A part of this installation failed without saying why.", {
      ...call.about,
      thrown: error instanceof Error ? error.constructor.name : typeof error,
      ...(nodes ? { code } : {}),
    });
    return new NoviError("internal", call.failed);
  };
  try {
    const result = run();
    if (!(result instanceof Promise)) return result;
    return result.catch((error: unknown) => {
      throw told(error);
    }) as T;
  } catch (error) {
    throw told(error);
  }
}

/** A part's secrets, and what is said where its own words cannot be. */
type Told = Pick<PartCall, "failed" | "secrets">;

/**
 * What a part threw, as it may be thrown on, answered, and logged. One that
 * holds none of `secrets` (`errorHoldsSecret`) goes on as it is, whatever
 * kind of error it is. One that does is told anew without them, with
 * nothing it was caused by: a `NoviError` with its code and its details; a
 * `SignInError` with its failure; any other with its class's name, and, where the log tells it by a code
 * and not by its words (`logsWords`), with a code still.
 */
export function withoutItsSecrets(error: unknown, call: Told): unknown {
  if (!errorHoldsSecret(error, call.secrets)) return error;
  if (isNoviError(error)) return keptWords(error, call);
  if (error instanceof SignInError) return keptFailure(error, call);
  const { short, long } = byLength(call.secrets);
  const said = errorWithoutSecrets(error, long);
  const kept = holdsSecret(said.message, short) ? new Error(call.failed) : said;
  kept.name = holdsSecret(said.name, short) ? "Error" : said.name;
  if (logsWords(error)) return kept;
  const code = codeOf(error);
  return Object.assign(kept, {
    code: code === undefined || holdsSecret(code, call.secrets) ? "hidden" : code,
  });
}

/** `text`, which a part said, without `secrets`; `failed` where one is too short to take out of it. */
export function wordsWithoutItsSecrets(text: string, { failed, secrets }: Told): string {
  if (!holdsSecret(text, secrets)) return text;
  const { short, long } = byLength(secrets);
  const said = withoutSecrets(text, long);
  return holdsSecret(said, short) ? failed : said;
}

/** Secrets by whether one can be taken out of ordinary words (`keepsServiceWords`). */
const byLength = (secrets: readonly string[]) => ({
  short: secrets.filter((secret) => !keepsServiceWords([secret])),
  long: secrets.filter((secret) => keepsServiceWords([secret])),
});

/** A sign-in that failed, without `secrets` in the kind's own words for it. */
function keptFailure(error: SignInError, call: Told): SignInError {
  const { failure, problem, said } = error;
  const texts = [problem, said].filter((text) => text !== null);
  if (!texts.some((text) => holdsSecret(text, call.secrets))) return error;
  return new SignInError(
    failure,
    problem !== null && holdsSecret(problem, call.secrets) ? null : problem,
    said === null ? null : wordsWithoutItsSecrets(said, call),
  );
}

/**
 * A part's `NoviError` without `secrets`. One too short to take out of
 * ordinary words costs the words it is found in: the message, or an entry
 * of the details.
 */
function keptWords(error: NoviError, { secrets, failed }: Told): NoviError {
  const { short, long } = byLength(secrets);
  const { error: said } = (errorWithoutSecrets(error, long) as NoviError).toBody();
  const kept = Object.entries(said.details ?? {}).filter(
    (entry) => !holdsSecret(JSON.stringify(entry), short),
  );
  return new NoviError(
    said.code,
    holdsSecret(said.message, short) ? failed : said.message,
    kept.length > 0 ? { details: Object.fromEntries(kept) } : {},
  );
}
