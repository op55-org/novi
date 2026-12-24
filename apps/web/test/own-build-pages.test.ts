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

let dist: string;

beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "novi-own-web-"));
  const vite = createRequire(import.meta.url).resolve("vite/package.json");
  await promisify(execFile)(
    process.execPath,
    [join(dirname(vite), "bin/vite.js"), "build", "--outDir", dist, "--emptyOutDir"],
    { cwd: BUILD, env: { ...process.env, NODE_ENV: "production" } },
  );
}, 120_000);

afterAll(() => rm(dist, { recursive: true, force: true }));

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

  it("start with what keeps zod from trying to compile, which the server's policy forbids", async () => {
    for (const entry of ["main.tsx", "public.tsx"]) {
      const text = await readFile(join(BUILD, entry), "utf8");
      expect(/^import .*$/m.exec(text)?.[0]).toBe('import "@novi/web/no-eval";');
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
    expect(texts.some((text) => text.includes("Tally"))).toBe(true);
    for (const page of ["index.html", "public.html"]) {
      const html = await readFile(join(dist, page), "utf8");
      expect(html).toContain('nonce="NOVI_STYLE_NONCE"');
      const entry = /<script type="module"[^>]* src="\/assets\/([^"]+)"/.exec(html)?.[1];
      expect(scripts).toContain(entry);
    }
  });
});
