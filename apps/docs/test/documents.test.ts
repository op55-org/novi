import { existsSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { fenced, headings, links, prose } from "../src/markdown.ts";
import { ROOT } from "../src/site.ts";
import { DOCUMENTS, FILES, GUIDE, lineAt, textOf } from "./support/repository.ts";
import { isShown } from "./support/words.ts";

/**
 * What the documents say that can be held to the repository: every link
 * and anchor leads somewhere, every command and setting they name exists,
 * and the guide names the app's controls as the app does.
 *
 * What this cannot tell: whether a control stands where the guide says, or
 * does what it says; whether a control named in quotes, not in bold, is
 * one; whether an example's answer is right; whether a setting named in
 * words, not by its name, is one; whether a link to another site works; and
 * whether a number (a limit, a default) outside the generated reference is
 * still the code's.
 */

const anchorsOf = (file: string) => new Set(headings(textOf(file)).map((heading) => heading.slug));
const isFile = (path: string) => existsSync(join(ROOT, path));

/** A document with what it shows as code, for what is only ever named there. */
const codeOf = (file: string): { text: string; at: number }[] => {
  const text = textOf(file);
  const found: { text: string; at: number }[] = [];
  const lines = text.split("\n");
  const code = fenced(lines);
  let language = "";
  let start = 0;
  for (const [at, line] of lines.entries()) {
    if (code[at]) {
      const fence = /^\s*(?:`{3,}|~{3,})\s*(\w*)/.exec(line);
      if (fence) language = fence[1] ?? "";
      else if (/^(?:sh|bash|shell)$/.test(language)) found.push({ text: line, at: at + 1 });
    }
    start += line.length + 1;
  }
  expect(start).toBeGreaterThan(0);
  const spans = lines.map((line, at) => (code[at] ? "" : line)).join("\n");
  for (const match of spans.matchAll(/`([^`\n]+)`/g)) {
    found.push({ text: match[1] ?? "", at: lineAt(spans, match.index) });
  }
  return found;
};

describe("links", () => {
  it.each(DOCUMENTS)("%s links to files and headings that are there", (file) => {
    const text = textOf(file);
    const dead: string[] = [];
    for (const link of links(text)) {
      if (/^[a-z][a-z+.-]*:/i.test(link.target)) continue;
      const [path = "", anchor] = link.target.split("#");
      const target = path === "" ? file : posix.normalize(posix.join(posix.dirname(file), path));
      const where = `line ${lineAt(text, link.start)}: ${link.target}`;
      if (!isFile(target)) dead.push(where);
      else if (anchor !== undefined && target.endsWith(".md") && !anchorsOf(target).has(anchor)) {
        dead.push(where);
      }
    }
    expect(dead).toEqual([]);
  });

  it("holds in the code, which names documents and their headings", () => {
    const dead: string[] = [];
    for (const file of FILES) {
      if (!/\.(?:tsx?|mjs|ya?ml|json|steps|css|sh)$|Dockerfile$/.test(file)) continue;
      if (file === "pnpm-lock.yaml" || file.startsWith("apps/docs/test/")) continue;
      const text = textOf(file);
      for (const match of text.matchAll(/\bdocs\/([\w/-]+\.md)(?:#([\w-]+))?/g)) {
        const target = `docs/${match[1]}`;
        const anchor = match[2];
        if (!isFile(target) || (anchor !== undefined && !anchorsOf(target).has(anchor))) {
          dead.push(`${file}:${lineAt(text, match.index)}: ${match[0]}`);
        }
      }
    }
    expect(dead).toEqual([]);
  });
});

describe("commands", () => {
  const scriptsOf = (path: string) =>
    Object.keys((JSON.parse(textOf(path)) as { scripts?: Record<string, string> }).scripts ?? {});
  const packages = new Map(
    FILES.filter((file) => /^(?:apps|packages)\/[\w-]+\/package\.json$/.test(file)).map((file) => [
      (JSON.parse(textOf(file)) as { name: string }).name,
      scriptsOf(file),
    ]),
  );
  const root = scriptsOf("package.json");
  /** pnpm's own commands, which no package.json has. */
  const OWN = ["install", "add", "exec", "dlx", "why"];

  /** What is wrong with one `pnpm …`, or null. */
  const fault = (words: string[]): string | null => {
    let at = 1;
    let scripts = root;
    while (words[at]?.startsWith("-")) {
      if (words[at] === "--filter") {
        const name = words[at + 1] ?? "";
        const found = packages.get(name) ?? packages.get(`@novi/${name}`);
        if (found === undefined && !/[<{]/.test(name)) return `no package ${name}`;
        scripts = found ?? [];
        if (found === undefined) return null;
        at++;
      } else if (words[at] === "-r") return null;
      at++;
    }
    const command = words[at] ?? "";
    if (command === "" || OWN.includes(command) || scripts.includes(command)) return null;
    return `no command ${command}`;
  };

  it.each(DOCUMENTS)("%s names commands that exist", (file) => {
    const wrong: string[] = [];
    for (const { text, at } of codeOf(file)) {
      const words = text
        .trim()
        .replace(/^\$\s+/, "")
        .split(/\s+/);
      const start = words.findIndex((word) => !/^[A-Z_][A-Z0-9_]*=/.test(word));
      const command = words.slice(start);
      if (command[0] === "pnpm") {
        const why = fault(command);
        if (why !== null) wrong.push(`line ${at}: ${text.trim()} (${why})`);
      }
      const script = command[0] === "node" ? command.find((word) => /\.m?[jt]s$/.test(word)) : null;
      // A path is written from the root or, in a package's own words, from the package.
      if (script && !/[<{]/.test(script)) {
        const there = [script, `apps/web/${script}`, `apps/server/${script}`].some(isFile);
        if (!there) wrong.push(`line ${at}: ${text.trim()} (no file ${script})`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("settings", () => {
  const NAME = /\bNOVI_[A-Z0-9]+(?:_[A-Z0-9]+)*\b/g;
  /** Every variable some program of the repository reads or passes on. */
  const known = new Set(
    FILES.filter(
      (file) =>
        /\.(?:tsx?|mjs|ya?ml|json|sh)$|Dockerfile$|\.env\.example$/.test(file) &&
        file !== "scripts/docs/settings.mjs" &&
        !file.startsWith("apps/docs/test/"),
    ).flatMap((file) => textOf(file).match(NAME) ?? []),
  );

  it.each(DOCUMENTS)("%s names environment variables the code has", (file) => {
    const named = new Set(textOf(file).match(NAME) ?? []);
    expect([...named].filter((name) => !known.has(name))).toEqual([]);
  });
});

describe("headings", () => {
  it.each(DOCUMENTS)("%s has one title, and no level left out", (file) => {
    const levels = headings(textOf(file)).map((heading) => heading.level);
    expect(levels[0]).toBe(1);
    expect(levels.filter((level) => level === 1)).toHaveLength(1);
    const skipped = headings(textOf(file)).filter(
      (heading, at, all) => at > 0 && heading.level > (all[at - 1]?.level ?? 0) + 1,
    );
    expect(skipped.map((heading) => heading.text)).toEqual([]);
  });

  /** The links of the list before the first section, where a document begins with one of its sections. */
  const contentsOf = (file: string): string[] => {
    const text = textOf(file);
    const first = headings(text).find((heading) => heading.level === 2);
    const opening = text.split("\n").slice(0, first?.line ?? 0);
    return opening.flatMap((line) => /^- \[[^\]]+\]\(#([\w-]+)\)$/.exec(line)?.[1] ?? []);
  };

  it.each(DOCUMENTS.filter((file) => contentsOf(file).length > 0))(
    "%s lists every section of its own, in order",
    (file) => {
      const sections = headings(textOf(file)).filter((heading) => heading.level === 2);
      expect(contentsOf(file)).toEqual(sections.map((heading) => heading.slug));
    },
  );
});

describe("the guide", () => {
  /**
   * Bold in the guide and in `running.md` is a control, by the name it has
   * on the screen, or a sentence of its own that begins a list item or a
   * paragraph and ends with a period.
   */
  const boldOf = (file: string) => {
    const text = prose(textOf(file)).replace(/\n(?!\s*\n)\s*/g, " ");
    return [...text.matchAll(/\*\*([^*]+)\*\*/g)].map((match) => match[1] ?? "");
  };

  it.each([...GUIDE, "docs/running.md"])("%s names controls as the app does", (file) => {
    const unknown = boldOf(file)
      .filter((words) => !words.endsWith("."))
      .filter((words) => !words.split(" → ").every(isShown));
    expect(unknown).toEqual([]);
  });

  it("is right about the way to a screen in the documents beside it too", () => {
    const unknown = DOCUMENTS.filter((file) => file !== "docs/design.md").flatMap((file) =>
      boldOf(file)
        .filter((words) => words.includes(" → "))
        .flatMap((words) => words.split(" → "))
        .filter((step) => !isShown(step))
        .map((step) => `${file}: ${step}`),
    );
    expect(unknown).toEqual([]);
  });

  it.each(GUIDE)("%s says what is, plainly", (file) => {
    const found = prose(textOf(file)).match(
      /\b(?:simply|easily|seamless\w*|powerful|coming soon|in the future|previously|used to)\b/gi,
    );
    expect(found ?? []).toEqual([]);
  });

  it("shows pictures the script makes, each with words for who cannot see it", () => {
    const steps = textOf("apps/web/scripts/walkthroughs/guide-pictures.steps");
    const made = [...steps.matchAll(/^\s+crop=([^:]+)::/gm)].map((match) => `${match[1]}.png`);
    const shown = GUIDE.flatMap((file) =>
      links(textOf(file))
        .filter((link) => link.image)
        .map((link) => ({ file, words: link.words, name: posix.basename(link.target) })),
    );
    expect(shown.filter((picture) => picture.words.split(/\s+/).length < 4)).toEqual([]);
    expect(new Set(shown.map((picture) => picture.name))).toEqual(new Set(made));
    expect(readdirSync(join(ROOT, "docs/guide/pictures")).sort()).toEqual([...made].sort());
  });
});
