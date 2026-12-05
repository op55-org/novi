import type { StopOutcome } from "@novi/connectors";
import type { Logger } from "../platform/logger.ts";

/**
 * The stops runs send data sources' engines (a cancel, a time limit, a
 * reader that went away), counted. A run keeps its place until its stop
 * settles (`RunOptions.lingering`); a stop the engine did not confirm is
 * logged, since its statement may have run on there until the engine's
 * own time limit for it.
 */
export class Stops {
  #sent = 0;
  #unconfirmed = 0;
  #open = 0;

  /** Stops sent since the server started. */
  get sent(): number {
    return this.#sent;
  }

  /** Stops the engine did not confirm, since the server started. */
  get unconfirmed(): number {
    return this.#unconfirmed;
  }

  /** Stops not yet settled: runs that hold a place for a statement that may still run. */
  get open(): number {
    return this.#open;
  }

  /**
   * Counts `stopped` until it settles, and logs it if the engine did not
   * confirm it. `fields` say which run and data source; they never hold
   * SQL, its values, or rows.
   */
  track(
    stopped: Promise<StopOutcome>,
    logger: Logger,
    fields: { runId: string; datasourceId: string },
  ): Promise<StopOutcome> {
    this.#sent++;
    this.#open++;
    return stopped.then(
      (outcome) => this.#settle(outcome, logger, fields),
      // The contract says a stop never rejects; one that does is not confirmed.
      (error: unknown) =>
        this.#settle(
          {
            confirmed: false,
            reason: `The driver failed to say how the stop ended: ${String(error)}`,
          },
          logger,
          fields,
        ),
    );
  }

  #settle(
    outcome: StopOutcome,
    logger: Logger,
    fields: { runId: string; datasourceId: string },
  ): StopOutcome {
    this.#open--;
    if (!outcome.confirmed) {
      this.#unconfirmed++;
      logger.warn("A stopped statement was not confirmed to have ended in its data source.", {
        ...fields,
        reason: outcome.reason,
        unconfirmedStops: this.#unconfirmed,
      });
    }
    return outcome;
  }
}
