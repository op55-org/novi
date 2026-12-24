import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { faultsOf } from "../src/built.ts";
import { helpPages, SCREENS } from "../src/help.ts";
import { GROUPS, PAGES, type PageSource } from "../src/map.ts";
import { headings } from "../src/markdown.ts";
import { DOCS, siteBase } from "../src/site.ts";
import { DocsError, fileOf, stage } from "../src/stage.ts";
import { textOf } from "./support/repository.ts";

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

/** What is wrong with these documents, cut up so. */
function problems(files: Record<string, string>, pages: PageSource[]): string[] {
  try {
    stage({ docs: join(folder(files), "docs"), pages });
    return [];
  } catch (error) {
    if (error instanceof DocsError) return error.problems;
    throw error;
  }
}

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

  it("refuses a section on no page, one on two, and one that is not there", () => {
    expect(
      problems(
        files,
        pages.filter((page) => page.path !== "long/two"),
      ),
    ).toContainEqual('docs/long.md: "Two" is on no page of the site.');
    expect(
      problems(files, [...pages, { path: "again", file: "long.md", section: "One" }]),
    ).toContainEqual('docs/long.md: "One" is on 2 pages.');
    expect(
      problems(files, [...pages, { path: "none", file: "long.md", section: "Three" }]),
    ).toEqual(['docs/long.md has no section "Three", which none is made of.']);
  });

  it.each([
    ["a heading", "long.md#one", "long.md#won"],
    ["a file", "../src/a.ts", "../src/b.ts"],
  ])("refuses a link to %s that is not there", (_what, there, gone) => {
    const broken = { ...files, "docs/guide.md": GUIDE.replace(there, gone) };
    expect(problems(broken, pages)).toEqual([`docs/guide.md: there is no ${gone} to link to.`]);
  });

  it("makes every page of the map, none twice", () => {
    const staged = stage({ docs: DOCS, pages: PAGES });
    expect(staged).toHaveLength(PAGES.length);
    expect(new Set(PAGES.map((page) => fileOf(page.path, PAGES))).size).toBe(PAGES.length);
    expect(GROUPS.every((group) => group.pages.length > 0)).toBe(true);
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

  it("each have a page that explains them", () => {
    const named = new Set(SCREENS.map((screen) => screen.route));
    const without = routes().filter((route) => !named.has(route) && route !== "/auth");
    expect(without).toEqual([]);
    expect([...named].filter((route) => !routes().includes(route))).toEqual([]);
  });

  it("are named once, and their pages and headings are there", () => {
    expect(new Set(SCREENS.map((screen) => screen.name)).size).toBe(SCREENS.length);
    const pages = new Map(
      stage({ docs: DOCS, pages: PAGES }).map((page) => [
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
    const pages = helpPages(PAGES, "/novi/");
    expect(pages.size).toBe(SCREENS.length);
    expect(pages.get("help/limit-rows.html")).toContain(
      'content="0; url=/novi/admin/permissions.html#limit-the-rows"',
    );
    expect(pages.get("help/dashboard.html")).toContain('href="/novi/dashboards/read.html"');
  });
});
