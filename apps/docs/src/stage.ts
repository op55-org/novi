import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, normalize, posix } from "node:path";
import type { PageSource } from "./map.ts";
import { type Heading, headings, plainText, rewriteLinks, slugger } from "./markdown.ts";

/**
 * Makes the site's pages from the Markdown in `docs/`: each page of the map
 * is a file, or a section of one with its headings raised so that it begins
 * with a title. Links between files become links between pages; a link to a
 * file that is on no page goes to the repository.
 */

/** Something in the documents that would leave the site with a hole in it. */
export class DocsError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(
      `The documents have ${problems.length === 1 ? "a fault" : `${problems.length} faults`}:\n${problems
        .map((problem) => `  - ${problem}`)
        .join("\n")}`,
    );
    this.name = "DocsError";
    this.problems = problems;
  }
}

export interface StagedPage {
  source: PageSource;
  title: string;
  markdown: string;
}

interface Piece {
  source: PageSource;
  /** Lines of the file, from and up to. */
  from: number;
  to: number;
  /** How many levels its headings rise. */
  raise: number;
  headings: Heading[];
}

export interface StageOptions {
  /** The `docs` directory. */
  docs: string;
  pages: readonly PageSource[];
  /**
   * Where the repository can be read on the web, without a trailing slash:
   * `https://github.com/<owner>/<name>`. Without it, a link into the
   * repository is written as its words and the file's path.
   */
  repository?: string | undefined;
  /** The branch links into the repository name. */
  branch?: string | undefined;
}

/** The staged file of a page: `run/backups.md`, `run/index.md`, `index.md`. */
export function fileOf(path: string, pages: readonly PageSource[]): string {
  if (path === "") return "index.md";
  const isFolder = pages.some((page) => page.path.startsWith(`${path}/`));
  return isFolder ? `${path}/index.md` : `${path}.md`;
}

/** Where a section ends: the next heading of its level or above, or the end. */
function endOf(all: readonly Heading[], at: number, last: number): number {
  const level = all[at]?.level ?? 1;
  return all.slice(at + 1).find((heading) => heading.level <= level)?.line ?? last;
}

/** Finds the lines of `docs/<file>` a page is made of. */
function cut(source: PageSource, text: string, problems: string[]): Piece | null {
  const all = headings(text);
  const last = text.split("\n").length;
  const title = all[0];
  const where = `docs/${source.file}`;
  if (title === undefined || title.level !== 1) {
    problems.push(`${where} does not begin with a title.`);
    return null;
  }
  let at = 0;
  if (source.section !== undefined) {
    at = all.findIndex((heading) => heading.level === 2 && heading.text === source.section);
    if (at === -1) {
      problems.push(
        `${where} has no section "${source.section}", which ${source.path} is made of.`,
      );
      return null;
    }
  }
  if (source.part !== undefined) {
    const end = endOf(all, at, last);
    const inside = all.findIndex(
      (heading, index) =>
        index > at && heading.line < end && heading.level === 3 && heading.text === source.part,
    );
    if (inside === -1) {
      problems.push(`${where}, "${source.section}": there is no part "${source.part}".`);
      return null;
    }
    at = inside;
  }
  const from = all[at]?.line ?? 0;
  const to = source.opening
    ? (all.slice(at + 1).find((heading) => heading.line > from)?.line ?? last)
    : endOf(all, at, last);
  return {
    source,
    from,
    to,
    raise: (all[at]?.level ?? 1) - 1,
    headings: all.filter((heading) => heading.line >= from && heading.line < to),
  };
}

/** The pages, their links written for where each one stands. */
export function stage(options: StageOptions): StagedPage[] {
  const { docs, pages } = options;
  const problems: string[] = [];
  const texts = new Map<string, string>();
  const pieces: Piece[] = [];
  for (const source of pages) {
    const path = join(docs, source.file);
    if (!texts.has(source.file)) {
      if (!existsSync(path)) {
        problems.push(
          `There is no docs/${source.file}, which the page "${source.path}" is made of.`,
        );
        continue;
      }
      texts.set(source.file, readFileSync(path, "utf8"));
    }
    const piece = cut(source, texts.get(source.file) ?? "", problems);
    if (piece !== null) pieces.push(piece);
  }

  const addresses = new Set<string>();
  for (const { path } of pages) {
    if (addresses.has(path)) problems.push(`Two pages of the site would be "${path}".`);
    addresses.add(path);
  }

  // Every line of a file that is cut up is on exactly one page.
  for (const [file, text] of texts) {
    const of = pieces.filter((piece) => piece.source.file === file);
    const count = new Array<number>(text.split("\n").length).fill(0);
    for (const piece of of) for (let at = piece.from; at < piece.to; at++) count[at]!++;
    // A section on no page is named once, not again for each heading inside it.
    let left: number | null = null;
    for (const heading of headings(text)) {
      if (left !== null && heading.level > left) continue;
      left = null;
      const times = count[heading.line];
      if (times === 0) {
        left = heading.level;
        problems.push(
          `docs/${file}: "${heading.text}" is on no page of the site. Give it a line in apps/docs/src/map.ts, in the group of the people who look for it.`,
        );
      } else if (times !== 1) {
        problems.push(`docs/${file}: "${heading.text}" is on ${times} pages.`);
      }
    }
  }

  /** Where each anchor of each file went: the page, and the anchor there (none for the page's title). */
  const places = new Map<string, { path: string; anchor: string | null }>();
  for (const piece of pieces) {
    const slug = slugger();
    piece.headings.forEach((heading, index) => {
      const there = slug(heading.text);
      places.set(`${piece.source.file}#${heading.slug}`, {
        path: piece.source.path,
        anchor: index === 0 ? null : there,
      });
    });
  }
  const firstPage = new Map<string, string>();
  for (const piece of pieces) {
    if (!firstPage.has(piece.source.file)) firstPage.set(piece.source.file, piece.source.path);
    if (piece.from === 0) firstPage.set(piece.source.file, piece.source.path);
  }

  const staged = pieces.map((piece): StagedPage => {
    const { source } = piece;
    const here = posix.dirname(fileOf(source.path, pages));
    const toPage = (path: string, anchor: string | null) =>
      `${posix.relative(here, fileOf(path, pages)) || posix.basename(fileOf(path, pages))}${
        anchor === null ? "" : `#${anchor}`
      }`;
    const lines = (texts.get(source.file) ?? "").split("\n").slice(piece.from, piece.to);
    for (const heading of piece.headings) {
      const at = heading.line - piece.from;
      lines[at] = `${"#".repeat(heading.level - piece.raise)} ${heading.text}`;
    }
    let markdown = lines.join("\n").replace(/<!--[\s\S]*?-->\n?/g, "");
    markdown = rewriteLinks(markdown, (link) => {
      const original = `${link.image ? "!" : ""}[${link.words}](${link.target})`;
      if (/^[a-z][a-z+.-]*:/i.test(link.target)) return original;
      const [target = "", anchor] = link.target.split("#");
      const file =
        target === ""
          ? source.file
          : posix.normalize(posix.join(posix.dirname(source.file), target));
      if (link.image) {
        const picture = posix.relative(here, `pictures/${posix.basename(file)}`);
        // The generator takes a path that begins with a name for a package's.
        return `![${link.words}](${picture.startsWith(".") ? picture : `./${picture}`})`;
      }
      const page = firstPage.get(file);
      if (page !== undefined) {
        if (anchor === undefined) return `[${link.words}](${toPage(page, null)})`;
        const place = places.get(`${file}#${anchor}`);
        if (place === undefined) {
          problems.push(`docs/${source.file}: there is no ${link.target} to link to.`);
          return original;
        }
        const words = `[${link.words}]`;
        // A link to the title of the page it stands on would be a link to nowhere new.
        return place.path === source.path && place.anchor === null
          ? link.words
          : `${words}(${toPage(place.path, place.anchor)})`;
      }
      if (!isThere(join(docs, file), anchor)) {
        problems.push(`docs/${source.file}: there is no ${link.target} to link to.`);
        return original;
      }
      return outside(options, link.words, posix.normalize(posix.join("docs", file)), anchor);
    });
    if (source.opening && source.section !== undefined) {
      const parts = pages.filter(
        (page) => page.file === source.file && page.section === source.section && page.part,
      );
      markdown = `${markdown.trimEnd()}\n\n${parts
        .map((page) => `- [${page.part}](${toPage(page.path, null)})`)
        .join("\n")}\n`;
    }
    return {
      source,
      title: plainText(piece.headings[0]?.text ?? ""),
      markdown: `${markdown.trimEnd()}\n`,
    };
  });
  if (problems.length > 0) throw new DocsError(problems);
  return staged;
}

/** Whether a file the site does not publish is in the repository, with the heading a link names in it. */
function isThere(path: string, anchor: string | undefined): boolean {
  if (!existsSync(path)) return false;
  // Only a document's headings are known here; the lines of another file are not looked for.
  if (anchor === undefined || extname(path) !== ".md") return true;
  return headings(readFileSync(path, "utf8")).some((heading) => heading.slug === anchor);
}

/** A link to a file of the repository, which the site does not publish. */
function outside(
  options: StageOptions,
  words: string,
  path: string,
  anchor: string | undefined,
): string {
  if (options.repository === undefined) return `${words} (\`${path}\`)`;
  const kind = extname(path) === "" ? "tree" : "blob";
  const at = `${options.repository}/${kind}/${options.branch ?? "main"}/${path}`;
  return `[${words}](${at}${anchor === undefined ? "" : `#${anchor}`})`;
}

/** Writes the staged pages, and the pictures they show, into `out`, which it empties first. */
export function writeStage(options: StageOptions & { out: string }): StagedPage[] {
  const staged = stage(options);
  rmSync(options.out, { recursive: true, force: true });
  for (const page of staged) {
    const path = normalize(join(options.out, fileOf(page.source.path, options.pages)));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, page.markdown);
  }
  const pictures = join(options.docs, "guide/pictures");
  if (existsSync(pictures)) cpSync(pictures, join(options.out, "pictures"), { recursive: true });
  return staged;
}
