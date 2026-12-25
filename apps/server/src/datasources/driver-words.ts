import {
  type ConnectContext,
  type Connection,
  holdsSecret,
  type RunHandle,
  type RunOptions,
  SECRET_VERSION,
  type StopOutcome,
  secretsOf,
} from "@novi/connectors";
import type { FormValue } from "@novi/core";
import type { EngineDefinition } from "../engines.ts";
import { withoutItsSecrets, wordsWithoutItsSecrets } from "../services/parts.ts";

/**
 * What a driver says: an error it throws, and the few words it may give
 * beside its answers. It is given its source's secrets, and a library, a
 * service, or an address it quotes may hold them, while what it says goes
 * to people, agents, the log, and rows. So a driver is connected here
 * alone (`connectDriver`), and the connection it gives passes on nothing
 * of its words but through the one cleaner (`withoutItsSecrets`). A pool
 * holds only a `SourceConnection`, so whoever asks one of anything, now or
 * later, needs no care of their own.
 *
 * | Where a driver speaks | What passes |
 * | --- | --- |
 * | `connect`, `test`, `introspect` and each page of it, `run` and each batch of its rows, `close` | What it throws |
 * | `RunOptions.lingering` | Why a stop was not confirmed, or what it threw instead |
 * | `ConnectContext.waitingForEngine` | What a person waiting reads |
 * | `test`'s version, `RunHandle.engineId` | The text |
 *
 * What it reads of the database (names, comments, rows) is data, decided
 * by access rules, and is passed on as it is. The end of an engine's
 * process (`ConnectContext.engineEnded`) is told in numbers and fixed words.
 */

declare const cleaned: unique symbol;
/** A connection whose words hold none of its source's secrets: only `connectDriver` makes one. */
export type SourceConnection = Connection & { readonly [cleaned]: true };

/** Said in place of a driver's words that hold a secret too short to take out of them. */
export const DRIVER_FAILED =
  "The data source failed. What its driver said of it holds one of the source's secrets, so it is not shown.";

/**
 * Connects a data source's driver with `config`, whose secrets are opened.
 * `sealed` are the values that were sealed, where the form alone would not
 * name them all.
 */
export async function connectDriver(
  { driver }: EngineDefinition,
  config: FormValue,
  context: ConnectContext,
  sealed: readonly string[] = [],
): Promise<SourceConnection> {
  const secrets = [...new Set([...secretsOf(driver.form, config), ...sealed])];
  const clean = (error: unknown) => withoutItsSecrets(error, { failed: DRIVER_FAILED, secrets });
  const words = (text: string, failed = DRIVER_FAILED) =>
    wordsWithoutItsSecrets(text, { failed, secrets });
  /** Asks the driver for something, and throws what it throws without the secrets. */
  const asked = async <T>(ask: () => Promise<T>): Promise<T> => {
    try {
      return await ask();
    } catch (error) {
      throw clean(error);
    }
  };
  /** The same, for what it answers at once. */
  const askedNow = <T>(ask: () => T): T => {
    try {
      return ask();
    } catch (error) {
      throw clean(error);
    }
  };
  const parts = <T, End>(from: AsyncIterable<T, End>): AsyncIterable<T, End> => ({
    [Symbol.asyncIterator]() {
      const each = askedNow(() => from[Symbol.asyncIterator]());
      return {
        next: () => asked(() => each.next()),
        // Stopping early releases what the driver holds; one with nothing to release has none.
        return: (end) =>
          asked(
            async () => (await each.return?.(end)) ?? { done: true, value: (await end) as End },
          ),
      };
    },
  });
  const stopped = (outcome: StopOutcome): StopOutcome =>
    outcome.confirmed ? outcome : { ...outcome, reason: words(outcome.reason) };
  const runOptions = (options: RunOptions): RunOptions => {
    const { lingering } = options;
    if (lingering === undefined) return options;
    return {
      ...options,
      lingering: (ended) => lingering(asked(() => ended).then(stopped)),
    };
  };

  const connection = await asked(() =>
    driver.connect(config, {
      ...context,
      waitingForEngine: (runId, message) =>
        context.waitingForEngine?.(
          runId,
          message === undefined ? undefined : words(message, "Waiting for the data source."),
        ),
    }),
  );
  const told: Connection = {
    test: () =>
      asked(async () => {
        const { version } = await connection.test();
        return { version: holdsSecret(version, secrets) ? SECRET_VERSION : version };
      }),
    introspect: (options) => parts(askedNow(() => connection.introspect(options))),
    run: (request, options) =>
      asked(async (): Promise<RunHandle> => {
        const handle = await connection.run(request, runOptions(options));
        return {
          columns: handle.columns,
          batches: parts(handle.batches),
          engineId: handle.engineId === null ? null : words(handle.engineId, ""),
          readAhead: () => askedNow(() => handle.readAhead()),
        };
      }),
    close: () => asked(() => connection.close()),
  };
  return told as SourceConnection;
}
