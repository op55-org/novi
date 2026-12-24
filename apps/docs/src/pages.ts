import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PageGroup, PageSource, PartsSource } from "./map.ts";
import { headings, plainText, slugOf } from "./markdown.ts";
import { DocsError } from "./stage.ts";

/**
 * The map with every line that stands for a section's parts written out:
 * a page for each part the documents have now and no other line names.
 */
export function pagesOf(
  groups: readonly PageGroup<PageSource | PartsSource>[],
  docs: string,
): PageGroup[] {
  const named = groups
    .flatMap((group) => group.pages)
    .filter((page): page is PageSource => !("parts" in page));
  return groups.map((group) => ({
    ...group,
    pages: group.pages.flatMap((page) => ("parts" in page ? partsOf(page, named, docs) : [page])),
  }));
}

function partsOf(source: PartsSource, named: readonly PageSource[], docs: string): PageSource[] {
  const { path, file, section } = source;
  const from = join(docs, file);
  const all = existsSync(from) ? headings(readFileSync(from, "utf8")) : [];
  const start = all.findIndex((heading) => heading.level === 2 && heading.text === section);
  if (start === -1) {
    throw new DocsError([`docs/${file} has no section "${section}", whose parts have pages.`]);
  }
  const after = all.slice(start + 1);
  const end = after.findIndex((heading) => heading.level <= 2);
  const elsewhere = new Set(
    named.filter((page) => page.file === file && page.section === section).map((page) => page.part),
  );
  return after
    .slice(0, end === -1 ? undefined : end)
    .filter((heading) => heading.level === 3 && !elsewhere.has(heading.text))
    .map(({ text }) => ({
      path: `${path}/${slugOf(text)}`,
      file,
      section,
      part: text,
      label: plainText(text),
    }));
}
