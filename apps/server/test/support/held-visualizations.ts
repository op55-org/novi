import { existsSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";

/** Novi's own charts, loaded only once the file that `?until=` names is there. */
const until = new URL(import.meta.url).searchParams.get("until") ?? "";
while (!existsSync(until)) await pause(5);

export { default } from "../../src/subscriptions/builtin-visualizations.ts";
