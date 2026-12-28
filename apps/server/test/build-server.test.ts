import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freePort } from "./support/ports.ts";

/**
 * The folder the image ships (`scripts/build-server.mjs`). That Novi works
 * from it is shown by the walkthroughs, which GitHub runs on it
 * (`--shipped`); here is what they do not see: what the build refuses, what
 * the image copies, that the folder needs nothing beside it, and how much a
 * start and an engine's process load.
 */

const ROOT = join(import.meta.dirname, "../../..");
const { buildFolder } = (await import(
  pathToFileURL(join(ROOT, "scripts/build-server.mjs")).href
)) as {
  buildFolder(options: { entry: string; out: string; webApp?: boolean }): Promise<{
    entries: string[];
  }>;
};

let folder: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "novi-build-"));
});
afterAll(() => rm(folder, { recursive: true, force: true }));

describe("the folder", () => {
  let out: string;
  let entries: string[];
  beforeAll(async () => {
    out = join(folder, "app");
    ({ entries } = await buildFolder({
      entry: join(ROOT, "apps/server/src/main.ts"),
      out,
      webApp: false,
    }));
  });

  it("is what the image copies, whole, and has the program it runs", async () => {
    const image = (await readFile(join(ROOT, "deploy/Dockerfile"), "utf8")).split("\nFROM ").at(-1);
    const copied = [...(image ?? "").matchAll(/^COPY --from=build (.+) \S+$/gm)].flatMap(
      ([, sources = ""]) => sources.split(" ").map((path) => path.replace("/app/dist/", "")),
    );
    expect(copied.sort()).toEqual((await readdir(out)).sort());
    const [, program = ""] = /^ENTRYPOINT \["node", "(.+)"\]$/m.exec(image ?? "") ?? [];
    expect(existsSync(join(out, program))).toBe(true);
  });

  it("starts with nothing beside it, and runs an engine's process", async () => {
    const server = spawn(process.execPath, ["server/main.js"], {
      cwd: out,
      env: { NOVI_PORT: String(await freePort()), NOVI_DATA_DIR: join(folder, "data") },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const ended = new Promise((resolve) => server.once("exit", resolve));
    const said: string[] = [];
    try {
      for await (const line of createInterface({ input: server.stdout })) {
        said.push(line);
        // Reading the sample's tables is a SQLite process's work, as writing it was.
        if (line.includes("Synced a data source.")) break;
      }
    } finally {
      server.kill("SIGKILL");
      await ended;
    }
    expect(said.at(-1)).toContain('"tables":6');
  });

  /** The files of the bundle that load with `entry`. */
  async function loadedWith(entry: string): Promise<string[]> {
    const found = new Set([entry]);
    for (const file of found) {
      const code = await readFile(join(out, "server", file), "utf8");
      for (const [, next = ""] of code.matchAll(/^import [^;]*?"\.\/([^"]+)";$/gm)) found.add(next);
    }
    return [...found];
  }

  it("loads few files for a start, and little of the server for an engine's process", async () => {
    // The source is about 1,900, read and stripped of their types at each start.
    const main = await loadedWith("main.js");
    expect(main.length).toBeGreaterThan(1);
    expect(main.length).toBeLessThan(150);
    const engines = entries.filter((file) => /^(duckdb|sqlite|synced|host)-/.test(file));
    expect(engines).toHaveLength(6);
    for (const engine of engines) {
      const files = await loadedWith(engine);
      expect(files).not.toContain("main.js");
      expect(files.length).toBeLessThan(30);
    }
  });
});

describe("a build", () => {
  /** Builds a program of `files`, whose first is its entry. */
  async function build(files: Record<string, string>) {
    const from = await mkdtemp(join(folder, "program-"));
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(from, name)), { recursive: true });
      await writeFile(join(from, name), text);
    }
    const [entry = ""] = Object.keys(files);
    return buildFolder({ entry: join(from, entry), out: join(from, "out") });
  }

  it.each([
    [
      "a name it cannot read",
      `const name = "./engine.ts"; new URL(name, import.meta.url);`,
      "main.ts:1: the server's build cannot follow this",
    ],
    [
      "another way to its own place",
      `console.log(import.meta.dirname);`,
      "main.ts:1: the server's build cannot follow this",
    ],
    [
      "a loader that is kept",
      `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nload("pg");`,
      "main.ts:2: the server's build cannot follow this",
    ],
    [
      "a loader made of something else",
      `import { createRequire } from "node:module";\ncreateRequire("/app/")("pg");`,
      "main.ts:2: the server's build cannot follow this",
    ],
    ["a file that is not there", `new URL("./gone.ts", import.meta.url);`, "which is not there"],
    ["a package that is not there", `import "no-such-package";`, "no-such-package"],
  ])("is refused for %s", async (_, code, said) => {
    await expect(build({ "main.ts": code })).rejects.toThrow(said);
  });

  it("is refused for a package that looks for files of its own", async () => {
    const program = {
      "main.ts": `import "finds-files";`,
      "node_modules/finds-files/package.json": `{"name":"finds-files","version":"1.0.0","license":"MIT"}`,
      "node_modules/finds-files/index.js": `require("node:fs").readFileSync(__dirname + "/words.txt");`,
    };
    await expect(build(program)).rejects.toThrow("finds files by __dirname");
  });
});
