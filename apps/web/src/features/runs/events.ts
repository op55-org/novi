import { errorCodeSchema, type Json, NoviError, type RunEvent } from "@novi/core";
import type { RunStreamEvent } from "../../api/index.ts";

/**
 * What the run contract says, read in one place each, for every page that
 * runs queries: the question page's one run and a dashboard's cards.
 */

/**
 * What a run is doing: waiting for other questions on its data source to
 * finish (`queued`), or being worked on (`running`); null while the stream
 * has not said.
 */
export type RunPhase = "queued" | "running";

/**
 * The phase a run is in after `event`. A heartbeat says whether the run
 * waits for a place at its data source or is being worked on; a heartbeat
 * that does not say, and the `started` event, leave the phase as it was.
 */
export function runPhaseAfter(event: RunStreamEvent, current: RunPhase | null): RunPhase | null {
  if (event.type === "heartbeat") {
    if (event.state === "waiting") return "queued";
    if (event.state === "running") return "running";
    return current;
  }
  if (event.type === "started") return current;
  return null;
}

/** The error an `error` event carries, as the app's errors are. */
export function runError(event: Extract<RunEvent, { type: "error" }>): NoviError {
  const code = errorCodeSchema.safeParse(event.error.code);
  const details = event.error.details as Record<string, Json> | undefined;
  return new NoviError(
    code.success ? code.data : "internal",
    event.error.message,
    details ? { details } : undefined,
  );
}
