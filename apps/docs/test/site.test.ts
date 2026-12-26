import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { faultsOf } from "../src/built.ts";
import { helpPages, SCREENS, screenOf } from "../src/help.ts";
import type { PageGroup, PageSource, PartsSource } from "../src/map.ts";
import { headings } from "../src/markdown.ts";
import { pagesOf } from "../src/pages.ts";
import { DOCS, sidebar, siteBase, sitePages } from "../src/site.ts";
import { DocsError, fileOf, stage } from "../src/stage.ts";
import { FILES, textOf } from "./support/repository.ts";

const made: string[] = [];
afterEach(() => {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A folder holding these files, removed after the test. */
function folder(files: Record<string, string>): string {
  const at = mkdtempSync(join(tmpdir(), "novi-docs-"));
  made.push(at);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, name)), { recursive: true });
    writeFileSync(join(at, name), text);
  }
  return at;
}

/** What the work finds wrong with the documents. */
function faultsIn(work: () => unknown): string[] {
  try {
    work();
    return [];
  } catch (error) {
    if (error instanceof DocsError) return error.problems;
    throw error;
  }
}

/** What is wrong with these documents, cut up so. */
const problems = (files: Record<string, string>, pages: PageSource[]) =>
  faultsIn(() => stage({ docs: join(folder(files), "docs"), pages }));

describe("the pages", () => {
  const LONG =
    "# Long\n\nOpening.\n\n## One\n\nSee [two](#two) and [this](#one).\n\n### Deep\n\nText.\n\n## Two\n\nSee [deep](#deep) and [the guide](guide.md#part).\n";
  const GUIDE =
    "# Guide\n\n## Part\n\nBack to [one](long.md#one), [all](long.md), and [code](../src/a.ts).\n";
  const pages: PageSource[] = [
    { path: "long", file: "long.md", opening: true },
    { path: "long/one", file: "long.md", section: "One" },
    { path: "long/two", file: "long.md", section: "Two" },
    { path: "guide", file: "guide.md" },
  ];
  const files = { "docs/long.md": LONG, "docs/guide.md": GUIDE, "src/a.ts": "" };

  it("gives a section a page of its own, its headings raised, links following what moved", () => {
    const staged = stage({ docs: join(folder(files), "docs"), pages });
    const text = (path: string) => staged.find((page) => page.source.path === path)?.markdown;
    expect(text("long/one")).toBe("# One\n\nSee [two](two.md) and this.\n\n## Deep\n\nText.\n");
    expect(text("long/two")).toBe(
      "# Two\n\nSee [deep](one.md#deep) and [the guide](../guide.md#part).\n",
    );
    expect(text("long")).toBe("# Long\n\nOpening.\n");
    expect(text("guide")).toBe(
      "# Guide\n\n## Part\n\nBack to [one](long/one.md), [all](long/index.md), and code (`src/a.ts`).\n",
    );
  });

  it("sends a link to a file it does not publish to the repository, where one is named", () => {
    const staged = stage({
      docs: join(folder(files), "docs"),
      pages,
      repository: "https://example.com/novi",
      branch: "main",
    });
    expect(staged.at(-1)?.markdown).toContain(
      "[code](https://example.com/novi/blob/main/src/a.ts)",
    );
  });

  it("shows a picture from where its page stands", () => {
    const picture = "# Shown\n\n![A sentence and its chart](pictures/a.png)\n";
    const staged = stage({
      docs: join(folder({ "docs/guide/a.md": picture, "docs/guide/b.md": picture }), "docs"),
      pages: [
        { path: "", file: "guide/a.md" },
        { path: "ask/b", file: "guide/b.md" },
      ],
    });
    expect(staged.map((page) => /\((.*)\)/.exec(page.markdown)?.[1])).toEqual([
      "./pictures/a.png",
      "../pictures/a.png",
    ]);
  });

  it("refuses a section on no page, one on two, and one that is not there", () => {
    expect(
      problems(
        files,
        pages.filter((page) => page.path !== "long/two"),
      ),
    ).toContainEqual(expect.stringMatching(/^docs\/long\.md: "Two" is on no page .*map\.ts/));
    expect(
      problems(files, [...pages, { path: "again", file: "long.md", section: "One" }]),
    ).toContainEqual('docs/long.md: "One" is on 2 pages.');
    expect(
      problems(files, [...pages, { path: "none", file: "long.md", section: "Three" }]),
    ).toEqual(['docs/long.md has no section "Three", which none is made of.']);
    expect(problems(files, [...pages, { path: "long/one", file: "guide.md" }])).toContainEqual(
      'Two pages of the site would be "long/one".',
    );
  });

  it.each([
    ["a heading", "long.md#one", "long.md#won"],
    ["a file", "../src/a.ts", "../src/b.ts"],
  ])("refuses a link to %s that is not there", (_what, there, gone) => {
    const broken = { ...files, "docs/guide.md": GUIDE.replace(there, gone) };
    expect(problems(broken, pages)).toEqual([`docs/guide.md: there is no ${gone} to link to.`]);
  });

  it("refuses a link to a heading that a file of the repository does not have", () => {
    const linking = (anchor: string) => ({
      "README.md": "# Novi\n\n## Layout\n",
      "src/a.ts": "",
      "docs/guide.md": `# Guide\n\n[a](../README.md#${anchor}), and [b](../src/a.ts#L3).\n`,
    });
    const one = [{ path: "guide", file: "guide.md" }];
    expect(problems(linking("layout"), one)).toEqual([]);
    expect(problems(linking("lay-out"), one)).toEqual([
      "docs/guide.md: there is no ../README.md#lay-out to link to.",
    ]);
  });

  it("are named in the sidebar in words, no two alike in one group", () => {
    const names = sidebar().map((group) => group.items.map((item) => "text" in item && item.text));
    expect(names.flat().filter((name) => !name || /^[a-z]|\/|`/.test(name))).toEqual([]);
    expect(names.filter((group) => new Set(group).size < group.length)).toEqual([]);
    expect(names.flat()).toContain("Build a question");
    expect(names.flat()).toContain("Amazon DynamoDB");
  });

  it("are every page of the map, none twice, and the whole guide", () => {
    const pages = sitePages();
    expect(stage({ docs: DOCS, pages })).toHaveLength(pages.length);
    expect(new Set(pages.map((page) => fileOf(page.path, pages))).size).toBe(pages.length);
    const published = new Set(pages.map((page) => `docs/${page.file}`));
    const guide = FILES.filter((file) => /^docs\/guide\/.*\.md$/.test(file));
    expect(guide.filter((file) => !published.has(file))).toEqual([]);
  });
});

describe("a section whose parts have pages", () => {
  const ENGINES = ["Kinds.", "### Alpha", "A.", "#### Its account", "B.", "### Notes", "N."];
  const documents = (...lines: string[]) => ({
    "docs/long.md": ["# Long", "## Kinds", ...lines, "## Last", "### Not a kind", ""].join("\n\n"),
  });
  const kinds = { file: "long.md", section: "Kinds" };
  const map: PageGroup<PageSource | PartsSource>[] = [
    {
      title: "Connect",
      pages: [
        { path: "connect", ...kinds, opening: true },
        { path: "connect", ...kinds, parts: true },
        { path: "connect/notes", ...kinds, part: "Notes" },
      ],
    },
    {
      title: "Run",
      pages: [
        { path: "run", file: "long.md", opening: true },
        { path: "run/last", file: "long.md", section: "Last" },
      ],
    },
  ];
  /** The staged pages of these documents by that map, by address. */
  const made = (files: Record<string, string>) => {
    const docs = join(folder(files), "docs");
    const pages = pagesOf(map, docs).flatMap((group) => group.pages);
    return new Map(stage({ docs, pages }).map((page) => [page.source.path, page.markdown]));
  };

  it("gives a new part its page beside the others, in the document's order, with no line of its own", () => {
    const before = made(documents(...ENGINES));
    expect([...before.keys()]).toEqual([
      "connect",
      "connect/alpha",
      "connect/notes",
      "run",
      "run/last",
    ]);
    const after = made(
      documents("Kinds.", "### `Beta` 3", "New.", ...ENGINES.slice(1), "### Gamma"),
    );
    expect([...after.keys()].slice(0, 5)).toEqual([
      "connect",
      "connect/beta-3",
      "connect/alpha",
      "connect/gamma",
      "connect/notes",
    ]);
    expect(after.get("connect/beta-3")).toBe("# `Beta` 3\n\nNew.\n");
    expect(after.get("connect")).toContain("- [`Beta` 3](beta-3.md)\n- [Alpha](alpha.md)\n");
  });

  it("still asks for a line for a new section, once for all that is in it", () => {
    const more = documents(...ENGINES, "## Another", "### One", "### Two");
    expect(faultsIn(() => made(more))).toEqual([
      expect.stringMatching(/^docs\/long\.md: "Another" is on no page .*map\.ts/),
    ]);
  });

  it("refuses a map whose section is gone", () => {
    expect(faultsIn(() => made({ "docs/long.md": "# Long\n\n## Last\n" }))).toEqual([
      'docs/long.md has no section "Kinds", whose parts have pages.',
    ]);
  });
});

describe("the built site", () => {
  const page = (body: string, head = "") =>
    `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
  const good = {
    "index.html": page(
      '<h1 id="top">A</h1><a href="/novi/run/try.html#start">b</a><a href="#top">c</a><img src="/novi/p.png" alt="A picture">',
      '<link rel="stylesheet" href="/novi/a.css"><script src="/novi/a.js"></script>',
    ),
    "run/try.html": page(
      '<h2 id="start">Start</h2><a href="../index.html">home</a><a href="https://example.com/">out</a>',
    ),
    "a.css": "a{background:url(p.png)}",
    "a.js": "",
    "p.png": "",
  };
  const faults = (files: Record<string, string>) => faultsOf(folder(files), "/novi/");

  it("is quiet about a site that holds together", () => {
    expect(faults(good)).toEqual([]);
  });

  it.each([
    ["a page that is not there", '<a href="/novi/none.html">x</a>', "links to /novi/none.html"],
    ["an anchor that is not there", '<a href="run/try.html#end">x</a>', "no such anchor"],
    [
      "a link that leaves the site's path",
      '<a href="/run/try.html">x</a>',
      "leaves the site's path",
    ],
    [
      "a script of another host",
      '<script src="https://cdn.example/x.js"></script>',
      "from another host",
    ],
    ["a picture of another host", '<img src="//cdn.example/x.png" alt="x">', "from another host"],
    ["a picture without words", '<img src="p.png">', "a picture has no text"],
    ["a link that runs a script", '<a href="javascript:void 0">x</a>', "links to javascript:"],
  ])("finds %s", (_what, body, says) => {
    const found = faults({ ...good, "bad.html": page(body) });
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(says);
  });

  it("finds a style sheet that loads from another host", () => {
    expect(faults({ ...good, "a.css": '@import "https://fonts.example/a.css";' })).toEqual([
      "a.css: loads https://fonts.example/a.css from another host.",
    ]);
  });

  it.each([
    [undefined, "/"],
    ["", "/"],
    ["/", "/"],
    ["/novi", "/novi/"],
    ["novi/", "/novi/"],
  ])("reads the path %s as %s", (given, base) => {
    expect(siteBase(given)).toBe(base);
  });
});

describe("the screens of the app", () => {
  /** Every address of the app's router, but for the parts of its own development. */
  const routes = () => {
    const text = textOf("apps/web/src/app/router.tsx");
    const known = new Map([["rootRoute", ""]]);
    const found: string[] = [];
    for (const match of text.matchAll(
      /const (\w+) = createRoute\(\{\s*getParentRoute: \(\) => (\w+),\s*(?:path|id): "([^"]+)"/g,
    )) {
      const [, name = "", parent = "", own = ""] = match;
      const above = known.get(parent);
      if (above === undefined) throw new Error(`${name} is under ${parent}, which was not read.`);
      const isLayout = match[0].includes('id: "');
      const path = isLayout
        ? above
        : `${above}/${own}`.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1");
      known.set(name, path);
      if (!isLayout && own !== "$") found.push(path);
    }
    return found;
  };

  it("each have a page that explains them, of their own or of the list they are in", () => {
    // One that is listed here needs a line in apps/docs/screens.json.
    const without = routes().filter((route) => !screenOf(route) && route !== "/auth");
    expect(without).toEqual([]);
    const gone = SCREENS.filter((screen) => !routes().includes(screen.route));
    expect(gone).toEqual([]);
  });

  it.each([
    ["/admin/people/$id", "person"],
    ["/admin/groups/$id", "groups"],
    ["/admin/data-model/$datasourceId/$tableId", "data-model"],
    ["/question/new", "new-question"],
    ["/", "home"],
    ["/nowhere", undefined],
    ["/question", undefined],
    // A new screen under one that has a page is not explained by it.
    ["/admin/groups/import", undefined],
    ["/admin/$id/history", undefined],
  ])("are explained at %s by the page of %s", (route, name) => {
    expect(screenOf(route)?.name).toBe(name);
  });

  it("are named once, and their pages and headings are there", () => {
    expect(new Set(SCREENS.map((screen) => screen.name)).size).toBe(SCREENS.length);
    const pages = new Map(
      stage({ docs: DOCS, pages: sitePages() }).map((page) => [
        page.source.path,
        headings(page.markdown).map((heading) => heading.slug),
      ]),
    );
    const dead = SCREENS.filter((screen) => {
      const slugs = pages.get(screen.page);
      return slugs === undefined || (screen.anchor !== undefined && !slugs.includes(screen.anchor));
    });
    expect(dead).toEqual([]);
  });

  it("are answered at an address that sends to the page, under the site's path", () => {
    const pages = helpPages(sitePages(), "/novi/");
    expect(pages.size).toBe(SCREENS.length);
    expect(pages.get("help/limit-rows.html")).toContain(
      'content="0; url=/novi/admin/permissions.html#limit-the-rows"',
    );
    expect(pages.get("help/dashboard.html")).toContain('href="/novi/dashboards/read.html"');
  });
});
