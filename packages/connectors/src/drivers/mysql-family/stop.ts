import { errorField, messageOf } from "../../errors.ts";
import { CONFIRMED, RUN_LABEL, unconfirmed } from "../../run-control.ts";
import type { StopOutcome } from "../../types.ts";

/** How long the server has to say a statement it was asked to stop has ended. */
const KILL_GRACE_MS = 5000;
/** How often the process list is read while a stopped statement ends. */
const KILL_POLL_MS = 50;

/**
 * Runs a statement of Novi's own on the connection that stops statements,
 * with its values bound, and returns its rows.
 */
export type Ask = (sql: string, values: unknown[]) => Promise<unknown[][]>;

const TIMED_OUT = Symbol("timed out");

/** `work`, or `TIMED_OUT` once `until` (epoch milliseconds) has passed. */
function within<T>(work: Promise<T>, until: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, until - Date.now()));
    timer.unref();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Stops the statement on the server thread `threadId` and says how that
 * ended. `KILL QUERY` sets the thread's kill flag and is answered at once;
 * the statement fails at its next check of the flag, so the process list
 * is read until the thread is idle or gone. A thread is idle when it runs
 * no statement: MariaDB lists a thread whose statement ended before the
 * kill as `Killed` until its next statement, with none running. A thread
 * the server does not know has ended. A request that fails or goes
 * unanswered, or a statement still running after `graceMs`, is not
 * confirmed; `describe` words a failure for an administrator.
 *
 * `lost` is given where the statement's connection ended by itself, and is
 * the comment the statement begins with, its run's label. A server that
 * started again gives the thread's number to another: a thread is stopped
 * only while it is seen to run that statement, and the statement has ended
 * where it runs another run's. Any other text can be the statement's own
 * still (the list shows what a stored function runs, not what called it):
 * it is left alone, and the list read again.
 */
export async function stopThread(
  ask: Ask,
  threadId: number,
  options: {
    graceMs?: number;
    pollMs?: number;
    describe?: (error: unknown) => string;
    lost?: string | undefined;
  } = {},
): Promise<StopOutcome> {
  const { lost } = options;
  const graceMs = options.graceMs ?? KILL_GRACE_MS;
  const pollMs = options.pollMs ?? KILL_POLL_MS;
  const describe = (error: unknown) =>
    (options.describe ?? messageOf)(error).replace(/[.\s]*$/, ".");
  const until = Date.now() + graceMs;
  const waited = "Novi waited out the statement's own time limit.";
  const late = unconfirmed(
    `The database did not say the statement stopped within ${graceMs / 1000} seconds. ${waited}`,
  );
  /** Asks for the stop; the outcome where the server's answer already says it. */
  const kill = async (): Promise<StopOutcome | null> => {
    try {
      // The id is the driver's own integer, which `KILL` takes only as a literal.
      const answer = await within(ask(`KILL QUERY ${threadId}`, []), until);
      return answer === TIMED_OUT ? late : null;
    } catch (error) {
      if (
        errorField(error, "errno") === 1094 ||
        errorField(error, "code") === "ER_NO_SUCH_THREAD"
      ) {
        return CONFIRMED;
      }
      return unconfirmed(
        `The database refused the request to stop the statement: ${describe(error)} ${waited}`,
      );
    }
  };
  let killed = lost === undefined;
  if (killed) {
    const outcome = await kill();
    if (outcome !== null) return outcome;
  }
  for (;;) {
    let rows: unknown[][] | typeof TIMED_OUT;
    try {
      rows = await within(
        ask("SELECT COMMAND, INFO FROM information_schema.PROCESSLIST WHERE ID = ?", [threadId]),
        until,
      );
    } catch (error) {
      return unconfirmed(
        `Novi could not read whether the statement stopped: ${describe(error)} ${waited}`,
      );
    }
    if (rows === TIMED_OUT) return late;
    const row = rows[0];
    if (row === undefined || row[0] === "Sleep" || row[1] === null) return CONFIRMED;
    if (lost !== undefined) {
      const text = String(row[1]);
      const own = text.startsWith(lost);
      if (!own && text.startsWith(`/* ${RUN_LABEL}`)) return CONFIRMED;
      if (own && !killed) {
        const outcome = await kill();
        if (outcome !== null) return outcome;
        killed = true;
        continue;
      }
    }
    if (Date.now() + pollMs > until) return late;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
