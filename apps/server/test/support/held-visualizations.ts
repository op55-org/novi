import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import charts from "../../src/subscriptions/builtin-visualizations.ts";

/**
 * Novi's own charts, loaded only once the file that `?until=` names is
 * there, and with `&each` listed at once but each loaded only then. A
 * load that is held writes the file `&held=` names.
 */
const asked = new URL(import.meta.url).searchParams;

async function free(): Promise<void> {
  const held = asked.get("held");
  if (held) writeFileSync(held, "");
  while (!existsSync(asked.get("until") ?? "")) await pause(5);
}

if (!asked.has("each")) await free();
// In place, since a list may not hold others of Novi's names: this module is a thread's own.
else
  for (const chart of charts) {
    const load = chart.load.bind(chart);
    chart.load = async () => {
      await free();
      return load();
    };
  }

export default charts;
