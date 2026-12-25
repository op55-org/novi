import { existsSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { headings, links, prose } from "../src/markdown.ts";
import { ROOT } from "../src/site.ts";
import { AREAS } from "./support/areas.ts";
import {
  boldIn,
  commandFaults,
  controlFaults,
  linkFaults,
  settingFaults,
} from "./support/checks.ts";
import { DOCUMENTS, FILES, GUIDE, lineAt, textOf } from "./support/repository.ts";
import { isShown } from "./support/words.ts";

/**
 * What the documents say that can be held to the repository: every link
 * and anchor leads somewhere, every command, program, and setting they
 * name exists, and the guide names the app's controls as the app does, each
 * from a part of the app its page is about (`support/areas.ts`).
 *
 * What this cannot tell: whether a control of the right part stands where
 * the guide says, or does what it says; whether a control named in quotes,
 * not in bold, is one; whether an example's answer is right; whether a
 * program of someone else's takes the options it is given; whether a
 * setting named in words, not by its name, is one; whether a link to
 * another site works; and whether a number (a limit, a default) outside the
 * generated reference is still the code's.
 */

const anchorsOf = (file: string) => new Set(headings(textOf(file)).map((heading) => heading.slug));
const isFile = (path: string) => existsSync(join(ROOT, path));

describe("links", () => {
  it.each(DOCUMENTS)("%s links to files and headings that are there", (file) => {
    expect(linkFaults(file, textOf(file))).toEqual([]);
  });

  it("holds in the code, which names documents and their headings", () => {
    const dead: string[] = [];
    for (const file of FILES) {
      if (!/\.(?:tsx?|mjs|ya?ml|json|steps|css|sh)$|Dockerfile$/.test(file)) continue;
      if (file === "pnpm-lock.yaml" || file.startsWith("apps/docs/test/")) continue;
      const text = textOf(file);
      for (const match of text.matchAll(/(?<!apps\/)\bdocs\/([\w/-]+\.md)(?:#([\w-]+))?/g)) {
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
  it.each(DOCUMENTS)("%s names commands and programs that exist", (file) => {
    expect(commandFaults(textOf(file))).toEqual([]);
  });
});

describe("settings", () => {
  it.each(DOCUMENTS)("%s names environment variables its reader can set", (file) => {
    expect(settingFaults(file, textOf(file))).toEqual([]);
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
  it.each(GUIDE)("%s names controls of the screens it is about", (file) => {
    const page = file.replace("docs/", "");
    // A page of its own needs a line in support/areas.ts.
    expect(controlFaults(textOf(file), AREAS[page] ?? [])).toEqual([]);
  });

  const RUNNING = textOf("docs/running.md");
  const sections = headings(RUNNING)
    .filter((heading) => heading.level === 2)
    .map((heading, at, all) => ({
      name: `running.md#${heading.slug}`,
      text: RUNNING.split("\n")
        .slice(heading.line, all[at + 1]?.line)
        .join("\n"),
    }));
  it.each(sections.map(({ name, text }) => [name, text] as const))(
    "%s names controls of the screens it is about",
    (name, text) => {
      expect(controlFaults(text, AREAS[name] ?? [])).toEqual([]);
    },
  );

  it("has a line for no page or section that is gone", () => {
    const pages = [
      ...GUIDE.map((file) => file.replace("docs/", "")),
      ...sections.map((s) => s.name),
    ];
    expect(Object.keys(AREAS).filter((name) => !pages.includes(name))).toEqual([]);
  });

  it("is right about the way to a screen in the documents beside it too", () => {
    const unknown = DOCUMENTS.filter((file) => file !== "docs/design.md").flatMap((file) =>
      boldIn(textOf(file))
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
