import { NoviError } from "@novi/core";

/** What a run ends with once nobody waits for it. */
export const cancelled = (): NoviError =>
  new NoviError("query-cancelled", "The query was cancelled.");

/**
 * Watches a run's wait in a line: calls `leave` with `refusal()` once `ms`
 * milliseconds have passed, and with `cancelled()` once one of `signals`
 * aborts (none may have already). `leave` takes the run out of its line,
 * or does nothing where it is out of it. Returns what ends the watching,
 * to call as the run leaves the line, however it leaves.
 */
export function watchWait(
  ms: number,
  signals: readonly AbortSignal[],
  refusal: () => NoviError,
  leave: (error: NoviError) => void,
): () => void {
  const onAbort = () => leave(cancelled());
  const timer = setTimeout(() => leave(refusal()), ms);
  timer.unref();
  for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true });
  return () => {
    clearTimeout(timer);
    for (const signal of signals) signal.removeEventListener("abort", onAbort);
  };
}
