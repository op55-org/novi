import type { Database, Executor } from "../db/database.ts";
import { transaction } from "../db/transactions.ts";
import type { RunGate } from "./limits.ts";

type Saved = { saved: { limit: number; revision: number } | null };

/** Hold dispatch during a change of statement limit, until the save commits or fails. */
export class LimitChanges {
  readonly #gate: RunGate;

  constructor(gate: RunGate) {
    this.#gate = gate;
  }

  /** Run the same revision-checked update as for other changes, under the dispatch pause. */
  async save<T extends Saved>(
    db: Database,
    source: string,
    update: (tx: Executor) => Promise<T>,
  ): Promise<T> {
    const resume = this.#gate.pause(source);
    try {
      const result = await transaction(db, update);
      if (result.saved) this.#gate.saved(source, result.saved.limit, result.saved.revision);
      return result;
    } finally {
      resume();
    }
  }
}
