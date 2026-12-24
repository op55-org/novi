// @vitest-environment node
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The web app of a build of one's own (`own-build/`), built as whoever
 * makes the build would, with `vite build` in its folder: the folder the
 * server is given as `webDist`.
 */

const WEB = fileURLToPath(new URL("../", import.meta.url));
const BUILD = join(WEB, "test/own-build");
const require = createRequire(import.meta.url);
const run = promisify(execFile);

let dist: string;

beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "novi-own-web-"));
  const vite = require.resolve("vite/package.json");
  await run(
    process.execPath,
    [join(dirname(vite), "bin/vite.js"), "build", "--outDir", dist, "--emptyOutDir"],
    { cwd: BUILD, env: { ...process.env, NODE_ENV: "production" } },
  );
}, 120_000);

afterAll(() => rm(dist, { recursive: true, force: true }));

/** The script a built page starts, among those in `assets`. */
async function entryOf(page: string): Promise<string | undefined> {
  const html = await readFile(join(dist, page), "utf8");
  return /<script type="module"[^>]* src="\/assets\/([^"]+)"/.exec(html)?.[1];
}

/** What a script does where making code from text is refused: how often it tried, and how it ended. */
async function refusingEval(script: string): Promise<{ tries: number; ended: string }> {
  const { stdout } = await run(process.execPath, [join(WEB, "test/run-refusing-eval.mjs"), script]);
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
}

describe("the pages of a build's web app", () => {
  it("are Novi's, but for the entry each starts", async () => {
    for (const [page, entry] of [
      ["index.html", "main.tsx"],
      ["public.html", "public.tsx"],
    ] as const) {
      const novi = await readFile(join(WEB, page), "utf8");
      expect(await readFile(join(BUILD, page), "utf8")).toBe(
        novi.replace(`/src/${entry}`, `/${entry}`),
      );
    }
  });

  it("are built into what the server serves, its charts among them", async () => {
    // What the pages load beside their scripts, and the mark the server puts a nonce at.
    expect(await readdir(dist)).toEqual(
      expect.arrayContaining(["index.html", "public.html", "theme.js", "favicon.svg"]),
    );
    const scripts = (await readdir(join(dist, "assets"))).filter((name) => name.endsWith(".js"));
    const texts = await Promise.all(
      scripts.map((name) => readFile(join(dist, "assets", name), "utf8")),
    );
    expect(texts.some((text) => text.includes("Dot plot"))).toBe(true);
    for (const page of ["index.html", "public.html"]) {
      expect(await readFile(join(dist, page), "utf8")).toContain('nonce="NOVI_STYLE_NONCE"');
      expect(scripts).toContain(await entryOf(page));
    }
  });

  it("never try to make code from text, which the server's policy refuses and reports", async () => {
    // Each runs to where it looks for its place in the page: all it imports has run by then,
    // in the order the bundler gave it.
    const ends = {
      "index.html": "The page has no #root element to draw the app in.",
      "public.html": "Missing page root.",
    };
    for (const [page, ended] of Object.entries(ends)) {
      const script = join(dist, "assets", (await entryOf(page)) ?? "");
      expect(await refusingEval(script), page).toEqual({ tries: 0, ended });
    }
    // Without `@novi/web/no-eval` before it, the first schema made tries; refused, it goes on.
    const unguarded = await refusingEval(require.resolve("@novi/core"));
    expect(unguarded.tries).toBeGreaterThan(0);
    expect(unguarded.ended).toBe("");
  });
});
