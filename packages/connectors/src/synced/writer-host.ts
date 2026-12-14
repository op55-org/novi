import { WorkingCopy, type WorkingCopyOptions } from "./store.ts";
import type { PullBatch, PullEnd, Replaces, SyncedTable } from "./types.ts";

/** One working file per process. The service connection stays in the server. */
export default function writer() {
  let copy: WorkingCopy;
  const progress = () => ({ rows: copy.rows, tablesDone: copy.tablesDone });
  return {
    async open(options: WorkingCopyOptions) {
      copy = await WorkingCopy.open(options);
      return progress();
    },
    async declare(tables: readonly SyncedTable[]) {
      await copy.declare(tables);
      return progress();
    },
    async start(table: SyncedTable) {
      const start = await copy.start(table);
      return { ...progress(), start };
    },
    async begin(table: string, replaces: Replaces) {
      await copy.begin(table, replaces);
      return progress();
    },
    async write(table: string, batch: PullBatch) {
      const written = await copy.write(table, batch);
      return { ...progress(), written };
    },
    async end(table: string, end: PullEnd) {
      await copy.end(table, end);
      return progress();
    },
    marks: () => copy.marks(),
    finish: () => copy.finish(),
    close: () => copy.close(),
  };
}
