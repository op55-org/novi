import type { Database, Executor } from "../db/database.ts";
import { treeChange } from "../db/transactions.ts";

/** Work done after the revision is written, in the transaction that wrote it. */
export type WithinChange = (
  tx: Executor,
  changed: { id: string; revision: number },
) => Promise<void>;

/** Locks and decides a draft before the content, returning how to finish it if still open. */
export type DraftSave = (tx: Executor, id: string) => Promise<WithinChange | undefined>;

/**
 * Prepare a question or dashboard without holding locks during query checks.
 * A refusal here (even a stale revision or an owned question's id taken)
 * still goes through the draft decision. Nothing is written on that path.
 * Otherwise decide the draft at the start of the write transaction, before
 * even locking the item it changes. A retry takes the locks afresh.
 */
export async function savePrepared<T, Row extends { id: string; revision: number }>(
  db: Database,
  id: string,
  draft: DraftSave | undefined,
  prepare: () => Promise<T>,
  write: (tx: Executor, prepared: T) => Promise<Row>,
): Promise<Row> {
  let prepared: T;
  try {
    prepared = await prepare();
  } catch (error) {
    if (!draft) throw error;
    return treeChange(db, "shared", async (tx) => {
      await draft(tx, id);
      throw error;
    });
  }
  return treeChange(db, "shared", async (tx) => {
    const finish = await draft?.(tx, id);
    const row = await write(tx, prepared);
    await finish?.(tx, row);
    return row;
  });
}
