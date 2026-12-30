import { setImmediate as nextRound } from "node:timers/promises";

/** How long work may go on before others' requests have a turn, in milliseconds. */
const AT_ONCE_MS = 5;

/**
 * For work of many steps that hardly wait, a page's questions decided one
 * after another: await what this returns at the head of each step, and once
 * some 5 ms have gone since others last had a turn, they have one. It goes by
 * the time and not by the step, since on a busy server a turn is a whole
 * round of everybody else's work. A step that waited (for the database, say)
 * let others in then, so the time begins again after it.
 */
export function givingWay(now: () => number = () => performance.now()): () => Promise<void> {
  let since = now();
  /** Whether others have had a turn since this was last asked, and whether that is being watched. */
  let hadOne = false;
  let watching = false;
  return async () => {
    if (hadOne) since = now();
    else if (now() - since >= AT_ONCE_MS) {
      await nextRound();
      since = now();
    }
    hadOne = false;
    if (watching) return;
    watching = true;
    setImmediate(() => {
      watching = false;
      hadOne = true;
    });
  };
}
