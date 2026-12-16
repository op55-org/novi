import type { Logger } from "./logger.ts";

/** What a stop is waiting for now. Supply only component names and internal ids. */
export type StopStep = (waiting: string | (() => string[])) => void;

/** Long enough for the normal drain, before the process's eight-second deadline. */
const SLOW_STOP_MS = 4_000;

/** One warning for the whole stop, including work the caller owns outside the app. */
export async function reportingStop(
  logger: Pick<Logger, "warn">,
  stop: (step: StopStep) => Promise<void>,
): Promise<void> {
  let pending: Parameters<StopStep>[0] = "application";
  const timer = setTimeout(() => {
    const waitingFor = typeof pending === "string" ? [pending] : pending();
    logger.warn("Novi is still stopping.", { waitingFor });
  }, SLOW_STOP_MS);
  timer.unref();
  try {
    await stop((next) => {
      pending = next;
    });
  } finally {
    clearTimeout(timer);
  }
}
