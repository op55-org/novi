// What a measuring run makes for itself, and how it ends.
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

/** The longest an ending may take after a signal, in milliseconds. */
const END_TIMEOUT_MS = 60_000;

/** A new folder of a run's own in `within`, named by when it began. What is there already is left alone. */
export function ownFolder(within, now = new Date()) {
  mkdirSync(within, { recursive: true });
  const began = now.toISOString().slice(0, 19).replaceAll(":", "-");
  return mkdtempSync(join(within, `${began}-`));
}

/**
 * The one way a run ends: `onEnd` takes what undoes each thing made, and
 * `end` undoes them, the last made first, once. A signal (Ctrl-C) does the
 * same, then stops the process; more of them change nothing, since a
 * terminal and what runs the script may each send one.
 */
export function ending() {
  const undo = [];
  let ended = null;
  const undoAll = async () => {
    for (const work of undo.reverse()) {
      try {
        await work();
      } catch (error) {
        // The rest are still undone.
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    }
  };
  const end = () => {
    ended ??= undoAll();
    return ended;
  };
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ]) {
    process.on(signal, () => {
      const leave = () => process.exit(code);
      setTimeout(leave, END_TIMEOUT_MS).unref();
      void end().then(leave);
    });
  }
  return { onEnd: (work) => void undo.push(work), end };
}
