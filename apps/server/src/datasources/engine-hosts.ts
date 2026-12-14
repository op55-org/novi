import type { EngineEnd } from "@novi/connectors";
import type { Logger } from "../platform/logger.ts";

/** An engine's exit for the operator, without the work's key, paths, statements or values. */
export function engineWarning(
  logger: Logger,
  work: "writing a synced copy" | "creating sample data" | "combining data sources",
  datasourceId?: string,
) {
  return ({ cause, signal, code, waiting }: EngineEnd) =>
    logger.warn(`An engine process ended while ${work}.`, {
      datasourceId,
      cause,
      signal,
      code,
      waiting,
    });
}
