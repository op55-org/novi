import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** The app's own source, which its stylesheets are read from: a test's page loads none. */
export const SOURCE = join(dirname(fileURLToPath(import.meta.url)), "../src");

/** A stylesheet of the app without its comments, on one line: the tests' DOM reads no selector over several. */
export const styleOf = (path: string): string =>
  readFileSync(join(SOURCE, path), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ");

/** Every file of the app's source that ends in `ending`, as a path from it. */
export const sourceFiles = (ending: string): string[] =>
  readdirSync(SOURCE, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(ending))
    .map((entry) => relative(SOURCE, join(entry.parentPath, entry.name)))
    .sort();

/** Puts stylesheets of the app into the page; the caller takes the element they are in out again. */
export function wearStyles(...paths: string[]): HTMLStyleElement {
  const style = document.createElement("style");
  style.textContent = paths.map(styleOf).join(" ");
  document.head.append(style);
  return style;
}
