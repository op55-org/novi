import {
  errorWithoutSecrets,
  holdsSecret,
  keepsServiceWords,
  MIN_REMOVED_SECRET,
} from "@novi/connectors";
import { isNoviError, NoviError } from "@novi/core";
import { SignInError } from "../identity/providers.ts";
import { logsWords } from "../platform/logger.ts";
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
 * each form an honest echo of them takes, or a `SignInError`, which holds
 * nothing but names of Novi's own. Anything else becomes `failed`, and the
 * log keeps the name of its class alone.
 */
export function callPart<T>(services: Pick<Services, "logger">, call: PartCall, run: () => T): T {
  const told = (error: unknown): Error => {
    if (error instanceof SignInError) return error;
    if (isNoviError(error)) return keptWords(error, call);
    services.logger.warn("A part of this installation failed without saying why.", {
      ...call.about,
      thrown: error instanceof Error ? error.constructor.name : typeof error,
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

/**
 * What a part threw, as it may be thrown on and logged: without `secrets`,
 * and with nothing it was caused by. A `NoviError` keeps its code and its
 * details, and may be answered too. One the log tells by its code alone
 * (`logsWords`) stays as it is, code and all.
 */
export function withoutItsSecrets(
  error: unknown,
  call: Pick<PartCall, "failed" | "secrets">,
): unknown {
  if (call.secrets.length === 0 || !logsWords(error)) return error;
  if (isNoviError(error)) return keptWords(error, call);
  const { short, long } = byLength(call.secrets);
  const said = errorWithoutSecrets(error, long);
  if (!holdsSecret(said.message, short)) return said;
  const kept = new Error(call.failed);
  kept.name = said.name;
  return kept;
}

/** Secrets by whether one can be taken out of ordinary words (`MIN_REMOVED_SECRET`). */
const byLength = (secrets: readonly string[]) => ({
  short: secrets.filter((secret) => !keepsServiceWords([secret])),
  long: secrets.filter((secret) => secret.length >= MIN_REMOVED_SECRET),
});

/**
 * A part's `NoviError` without `secrets`. One too short to take out of
 * ordinary words costs the words it is found in: the message, or an entry
 * of the details.
 */
function keptWords(
  error: NoviError,
  { secrets, failed }: Pick<PartCall, "failed" | "secrets">,
): NoviError {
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
