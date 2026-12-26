import { existsSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fenced, headings, links, prose } from "../../src/markdown.ts";
import { ROOT } from "../../src/site.ts";
import { FILES, lineAt, textOf } from "./repository.ts";
import { commandsOf, withoutSettings } from "./shell.ts";
import { areasOf, isShown } from "./words.ts";

/**
 * What can be held of a document to the repository, each check a function
 * from the document's text to what is wrong with it: `documents.test.ts`
 * asks them of every document, and `checks.test.ts` of ones made up to be
 * wrong.
 */

const isFile = (path: string) => existsSync(join(ROOT, path));
const anchorsOf = (text: string) => new Set(headings(text).map((heading) => heading.slug));

/** Links to files and headings that are not there. `file` is where the text stands. */
export function linkFaults(file: string, text: string): string[] {
  return links(text).flatMap((link) => {
    if (/^[a-z][a-z+.-]*:/i.test(link.target)) return [];
    const [path = "", anchor] = link.target.split("#");
    const target = path === "" ? file : posix.normalize(posix.join(posix.dirname(file), path));
    const itself = target === file;
    const there =
      (itself || isFile(target)) &&
      (anchor === undefined ||
        !target.endsWith(".md") ||
        anchorsOf(itself ? text : textOf(target)).has(anchor));
    return there ? [] : [`line ${lineAt(text, link.start)}: ${link.target}`];
  });
}

// -- Commands -----------------------------------------------------------------

interface Package {
  folder: string;
  scripts: string[];
}
const packageAt = (path: string): { name: string } & Package => {
  const read = JSON.parse(textOf(path)) as { name: string; scripts?: Record<string, string> };
  return { name: read.name, folder: dirname(path), scripts: Object.keys(read.scripts ?? {}) };
};
const top = packageAt("package.json");
const packages = new Map(
  FILES.filter((file) => /^(?:apps|packages)\/[\w-]+\/package\.json$/.test(file)).map((file) => {
    const each = packageAt(file);
    return [each.name, each] as const;
  }),
);

/** What a shell itself has. */
const SHELL = new Set(
  "[ : cd continue echo export read return set trap umask unset for".split(" "),
);
/**
 * The programs of others that the documents have someone run. One not
 * listed is taken for one that does not exist: a document that needs it
 * adds it here, once it is known by that name.
 */
const PROGRAMS = new Set(
  [
    "apt aws brew claude curl docker gcloud influxdb3 mariadb mariadb-tzinfo-to-sql mysql",
    "mysql_tzinfo_to_sql openssl",
    "awk codesign date file grep install install_name_tool mkdir mktemp otool printf rm sed sh stty tar",
  ].flatMap((line) => line.split(" ")),
);
/** pnpm's own commands the documents use, which no package.json has. */
const PNPM = new Set(["install"]);
/** A word that stands for what the reader fills in. */
const isBlank = (word: string) => /[<{$]|\.\.\./.test(word);

/** What is wrong with one `pnpm …`, or null. */
function pnpmFault(words: readonly string[]): string | null {
  let at = 1;
  /** Where it runs: at the root, in the package a filter names, or in each package with `-r`. */
  let from: readonly Package[] = [top];
  while (words[at]?.startsWith("-")) {
    if ((words[at] === "-r" || words[at] === "--recursive") && from[0] === top) {
      from = [...packages.values()];
    } else if (words[at] === "--filter") {
      const name = words[++at] ?? "";
      if (isBlank(name)) return null;
      const found = packages.get(name) ?? packages.get(`@novi/${name}`);
      if (found === undefined) return `no package ${name}`;
      from = [found];
    }
    at++;
  }
  const command = words[at] ?? "";
  if (command === "exec") {
    // It stops at the first package where it fails: every one it runs in has to have the program.
    const program = words[at + 1] ?? "";
    const files = words.slice(at + 2).filter((word) => /^(?:src|test)\/.*\.\w+$/.test(word));
    for (const { folder } of from) {
      const there = [folder, "."].some((each) => isFile(join(each, "node_modules/.bin", program)));
      if (program === "" || !(there || PROGRAMS.has(program))) {
        return `no program ${program} in ${folder}`;
      }
      const gone = files.find((file) => !isFile(join(folder, file)));
      if (gone !== undefined) return `no file ${gone} in ${folder}`;
    }
    return null;
  }
  // With `-r` it runs in the packages that have it: one is enough.
  const known = command === "" || PNPM.has(command);
  return known || from.some(({ scripts }) => scripts.includes(command))
    ? null
    : `no command ${command}`;
}

/** What is wrong with one `node …`, or null: the script it runs is there. */
function nodeFault(words: readonly string[]): string | null {
  const script = words.find((word) => /\.m?[jt]s$/.test(word));
  if (script === undefined || isBlank(script)) return null;
  // A path is written from the root or, in a package's own words, from the package.
  const there = [script, `apps/web/${script}`, `apps/server/${script}`].some(isFile);
  return there ? null : `no file ${script}`;
}

/** Commands the repository or the machine does not have, in the blocks and the words of a document. */
export function commandFaults(text: string): string[] {
  const lines = text.split("\n");
  const code = fenced(lines);
  const wrong: string[] = [];

  let block: string[] | null = null;
  let begun = 0;
  for (const [at, line] of lines.entries()) {
    const fence = /^\s*(?:`{3,}|~{3,})\s*(\w*)\s*$/.exec(line);
    if (!code[at] || fence === null) {
      block?.push(line);
      continue;
    }
    if (block === null) {
      // The fence that opens: one of another language is read past, up to the one that closes it.
      block = /^(?:sh|bash|shell)$/.test(fence[1] ?? "") ? [] : null;
      begun = at + 1;
      if (block !== null || code[at + 1] !== true) continue;
      let end = at + 1;
      while (end < lines.length && !/^\s*(?:`{3,}|~{3,})\s*$/.test(lines[end] ?? "")) end++;
      for (let inside = at + 1; inside <= end; inside++) lines[inside] = "";
      continue;
    }
    const commands = commandsOf(block.join("\n")).map(withoutSettings);
    const own = new Set(commands.flatMap(([word]) => /^(.+)\(\)$/.exec(word ?? "")?.[1] ?? []));
    for (const words of commands) {
      const [program] = words;
      if (program === undefined || program.endsWith("()") || own.has(program)) continue;
      const why =
        program === "pnpm"
          ? pnpmFault(words)
          : program === "node"
            ? nodeFault(words)
            : SHELL.has(program) || PROGRAMS.has(program)
              ? null
              : `no program ${program}`;
      if (why !== null) wrong.push(`the block at line ${begun}: ${words.join(" ")} (${why})`);
    }
    block = null;
  }

  const spans = text
    .split("\n")
    .map((line, at) => (code[at] ? "" : line))
    .join("\n");
  for (const match of spans.matchAll(/`([^`\n]+)`/g)) {
    const words = withoutSettings((match[1] ?? "").trim().split(/\s+/));
    const why =
      words[0] === "pnpm" ? pnpmFault(words) : words[0] === "node" ? nodeFault(words) : null;
    if (why !== null) wrong.push(`line ${lineAt(spans, match.index)}: ${match[1]} (${why})`);
  }
  return wrong;
}

// -- Settings -----------------------------------------------------------------

const NAME = /\bNOVI_[A-Z0-9]+(?:_[A-Z0-9]+)*\b/g;
const namesIn = (files: readonly string[]) =>
  new Set(files.flatMap((file) => textOf(file).match(NAME) ?? []));

/**
 * The settings someone who runs Novi can set: the server's, as the
 * reference page lists them (`reference.test.ts` holds it to what the
 * server reads as it starts), and those of what starts it.
 */
const operator = new Set([
  ...[...textOf("docs/guide/reference/settings.md").matchAll(/^\| `(NOVI_[A-Z0-9_]+)` \|/gm)].map(
    (match) => match[1] ?? "",
  ),
  ...namesIn(FILES.filter((file) => file.startsWith("deploy/"))),
]);
/** What builds this site reads. */
const site = namesIn(FILES.filter((file) => file.startsWith("apps/docs/src/")));
/** What a test asks of the machine it runs on, by the names set apart for it. */
const tests = new Set(
  [...namesIn(FILES.filter((file) => /(?:^|\/)(?:test|scripts)\//.test(file)))].filter((name) =>
    /^NOVI_(?:TEST|COST)_/.test(name),
  ),
);

/** Environment variables a document names that nothing its reader runs would read. */
export function settingFaults(file: string, text: string): string[] {
  const known = (name: string) =>
    operator.has(name) || (!file.startsWith("docs/guide/") && (site.has(name) || tests.has(name)));
  return [...new Set(text.match(NAME) ?? [])].filter((name) => !known(name));
}

// -- Controls -----------------------------------------------------------------

/**
 * What stands in bold, a sentence of its own left out: controls, by the
 * convention of the guide. A way to a screen (`Admin → People`) is one.
 */
export function boldIn(text: string): string[] {
  const flowing = prose(text).replace(/\n(?!\s*\n)\s*/g, " ");
  return [...flowing.matchAll(/\*\*([^*]+)\*\*/g)]
    .map((match) => match[1] ?? "")
    .filter((words) => !words.endsWith("."));
}

/** Controls that are not in the app, or not in the parts of it the text is about. */
export function controlFaults(text: string, areas: readonly string[] | null): string[] {
  const controls = boldIn(text).flatMap((words) => words.split(" → "));
  return [...new Set(controls)].flatMap((words) => {
    if (!isShown(words)) return [`${words} (not in the app)`];
    if (areas === null) return [];
    const where = areasOf(words);
    return where.some((area) => area === "everywhere" || areas.includes(area))
      ? []
      : [`${words} (in ${where.join(", ")})`];
  });
}
