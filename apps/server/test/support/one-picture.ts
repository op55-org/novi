import { basename } from "node:path";
import { revenueByMonth } from "@novi/viz/fixtures";
import { Pictures } from "../../src/subscriptions/pictures.ts";

/**
 * Draws one chart as a report does, in a process that loads nothing else,
 * and prints the kind of answer it got and the native modules the process
 * holds by then, its drawing thread's among them.
 */
const pictures = new Pictures(new AbortController().signal);
const { kind } = await pictures.answer({
  title: "Sales",
  result: revenueByMonth(),
  choice: { type: "line", settings: {} },
  locale: "en",
});
const { sharedObjects } = process.report.getReport() as unknown as { sharedObjects: string[] };
const modules = sharedObjects
  .filter((path) => path.endsWith(".node"))
  .map((path) => basename(path));
console.log(JSON.stringify({ kind, modules }));
await pictures.close();
