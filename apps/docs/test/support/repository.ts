import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../src/site.ts";

/** Every file git follows or would, but for what it ignores, by its path from the root. */
export const FILES: readonly string[] = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard"],
  { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
)
  .split("\n")
  .filter((file) => file !== "" && !file.startsWith("vendor/"));

const texts = new Map<string, string>();

/** A file of the repository, by its path from the root. */
export function textOf(file: string): string {
  let text = texts.get(file);
  if (text === undefined) {
    text = readFileSync(join(ROOT, file), "utf8");
    texts.set(file, text);
  }
  return text;
}

export const DOCUMENTS: readonly string[] = FILES.filter((file) => file.endsWith(".md"));

/** The pages of the guide that are written by hand. */
export const GUIDE: readonly string[] = DOCUMENTS.filter(
  (file) => file.startsWith("docs/guide/") && !file.startsWith("docs/guide/reference/"),
);

/** The line, from 1, that a place in a text is on. */
export const lineAt = (text: string, at: number): number => text.slice(0, at).split("\n").length;
