import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { expect, it, onTestFinished } from "vitest";
import { writeCompressed } from "../precompress.ts";

it("writes beside each file of text a page loads the same file, compressed two ways", async () => {
  const dir = await mkdtemp(join(tmpdir(), "novi-built-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "assets"));
  const script = "console.log('Größe');\n".repeat(400);
  const files = {
    "assets/app-1a2b.js": script,
    "assets/app-1a2b.js.map": script,
    "assets/font-3c4d.woff2": script,
    "assets/small-5e6f.js": "export{};",
  };
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);

  await writeCompressed(dir, Object.keys(files));

  expect((await readdir(join(dir, "assets"))).toSorted()).toEqual([
    "app-1a2b.js",
    "app-1a2b.js.br",
    "app-1a2b.js.gz",
    "app-1a2b.js.map",
    "font-3c4d.woff2",
    "small-5e6f.js",
  ]);
  const read = (name: string) => readFile(join(dir, "assets", name));
  expect(brotliDecompressSync(await read("app-1a2b.js.br")).toString()).toBe(script);
  expect(gunzipSync(await read("app-1a2b.js.gz")).toString()).toBe(script);
  expect((await read("app-1a2b.js.gz")).length).toBeLessThan(script.length / 10);
});
