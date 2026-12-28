import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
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

/** Away from the checkout, where nothing the folder lacks is found. */
let folder: string;
/** Within it, as whatever is built is. */
let programs: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "novi-build-"));
  await mkdir(join(ROOT, "tmp"), { recursive: true });
  programs = await mkdtemp(join(ROOT, "tmp/build-"));
});
afterAll(async () => {
  for (const made of [folder, programs]) await rm(made, { recursive: true, force: true });
});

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

  it("holds the licences of what others wrote, from wherever each says its own", async () => {
    const all = await readFile(join(out, "THIRD-PARTY-LICENSES.txt"), "utf8");
    // In a file of the package, in one kept for it, and beside a list the source took over.
    expect(all).toContain("Copyright (c) 2025 Colin McDonnell");
    expect(all).toMatch(/Copyright \(c\) 2013-2016 Hannes Hörl\s+Permission is hereby granted/);
    const beside = join(ROOT, "apps/server/src/identity/common-passwords/LICENSE");
    expect(all).toContain((await readFile(beside, "utf8")).trim());
  });

  it("is what the image copies, whole, and has the program it runs", async () => {
    const image = (await readFile(join(ROOT, "deploy/Dockerfile"), "utf8")).split("\nFROM ").at(-1);
    const copied = [...(image ?? "").matchAll(/^COPY --from=build (.+) \S+$/gm)].flatMap(
      ([, sources = ""]) => sources.split(" ").map((path) => path.replace("/app/dist/", "")),
    );
    expect(copied.sort()).toEqual((await readdir(out)).sort());
    const start = await readFile(join(ROOT, "deploy/start.sh"), "utf8");
    const [, program] = /^exec node (\S+) "\$@"$/m.exec(start) ?? [];
    expect(program && existsSync(join(out, program))).toBe(true);
  });

  it("can be read, and not written, by a user who did not build it", async () => {
    const wrong: string[] = [];
    for (const name of ["", ...(await readdir(out, { recursive: true }))]) {
      const at = await stat(join(out, name));
      const others = at.isDirectory() ? 0o055 : at.mode & 0o100 ? 0o055 : 0o044;
      if ((at.mode & 0o077) !== others) wrong.push(name);
    }
    expect(wrong).toEqual([]);
  });

  /** By which PostgreSQL tells one `initdb`'s files from another's: the first 8 bytes of this file. */
  const drawn = async (database: string) =>
    (await readFile(join(database, "global/pg_control"))).readBigUInt64LE(0);

  it("starts with nothing beside it, on the database and the sample made ahead, and runs an engine's process", async () => {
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
    expect(await drawn(join(folder, "data/db"))).toBe(
      await drawn(join(out, "files/apps/server/src/db/new-database")),
    );
    // It keeps the size of the file it was cut from; one made at the start is much smaller.
    const size = async (path: string) => (await stat(path)).size;
    expect(await size(join(folder, "data/files/sample.sqlite"))).toBe(
      await size(join(out, "files/packages/connectors/src/sample/ahead")),
    );
    // Everyone's to read in the folder, and the installation's alone as its database.
    expect((await stat(join(folder, "data/db"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(folder, "data/db/PG_VERSION"))).mode & 0o777).toBe(0o600);
  });

  /** The files of the bundle that load with `entry`, and the code of them all. */
  async function loadedWith(entry: string): Promise<{ files: string[]; code: string }> {
    const found = new Set([entry]);
    let all = "";
    for (const file of found) {
      const code = await readFile(join(out, "server", file), "utf8");
      for (const [, next = ""] of code.matchAll(/^import [^;]*?"\.\/([^"]+)";$/gm)) found.add(next);
      all += code;
    }
    return { files: [...found], code: all };
  }

  it("loads few files for a start, and little of the server for an engine's process", async () => {
    // The source is about 1,900, read and stripped of their types at each start.
    const { files: main } = await loadedWith("main.js");
    expect(main.length).toBeGreaterThan(1);
    expect(main.length).toBeLessThan(150);
    const engines = entries.filter((file) => /^(duckdb|sqlite|synced|host)-/.test(file));
    expect(engines).toHaveLength(6);
    for (const engine of engines) {
      const { files } = await loadedWith(engine);
      expect(files).not.toContain("main.js");
      expect(files.length).toBeLessThan(30);
    }
  });

  it("loads no package for a start that only some installations use", async () => {
    const { code } = await loadedWith("main.js");
    // Bundled, each module's code is under its path; kept apart, it is imported by its name.
    const bundled = code.matchAll(/^\/\/ \S*node_modules\/((?:@[^/\s]+\/)?[^/\s]+)\//gm);
    const apart = code.matchAll(/^import [^;]*?"((?:@[^/"]+\/)?[^./"@][^/":]*)[^":]*";$/gm);
    const names = new Set([...bundled, ...apart].map(([, name = ""]) => name));
    // PostgreSQL's client with what it is made of. A driver, a channel, or a way to sign in that
    // brings another package imports it where it is first used: `await import("…")`.
    const every = [...names].filter(
      (name) => !/^(pg|postgres)-|^(pgpass|split2|xtend)$/.test(name),
    );
    expect(every.sort()).toEqual(["@hono/node-server", "drizzle-orm", "hono", "pg", "zod"]);
  });

  it("is written in ASCII where a start or an engine's process loads it", async () => {
    // One letter beyond Latin-1 and V8 keeps every letter of its file in two bytes.
    for (const entry of ["main.js", ...entries.filter((file) => /^(?!subscriptions)/.test(file))]) {
      const { code } = await loadedWith(entry);
      expect(code.match(/^.*[^\0-\x7f].*$/gm) ?? [], entry).toEqual([]);
    }
  });
});

describe("a build", () => {
  /** Builds a program of `files`, whose first is its entry. */
  async function build(files: Record<string, string>) {
    const from = await mkdtemp(join(programs, "program-"));
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(from, name)), { recursive: true });
      await writeFile(join(from, name), text);
    }
    const [entry = ""] = Object.keys(files);
    const out = join(from, "out");
    await buildFolder({ entry: join(from, entry), out });
    return { from, out };
  }

  /** What the program built in `out` prints. */
  const printed = async (out: string) =>
    (await promisify(execFile)(process.execPath, [join(out, "server/main.js")])).stdout;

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
      "a folder with code in it",
      `new URL("./workers/", import.meta.url);`,
      "where worker.ts is code, which would be copied and not bundled",
    ],
    [
      "a loader made of something else",
      `import { createRequire } from "node:module";\ncreateRequire("/app/")("pg");`,
      "main.ts:2: the server's build cannot follow this",
    ],
    ["a file that is not there", `new URL("./gone.ts", import.meta.url);`, "which is not there"],
    ["a package that is not there", `import "no-such-package";`, "no-such-package"],
  ])("is refused for %s", async (_, code, said) => {
    await expect(build({ "main.ts": code, "workers/worker.ts": "" })).rejects.toThrow(said);
  });

  /** A program that imports a package of the one module `code`. */
  const withPackage = (code: string, licence: string, name = "index.js") => ({
    "main.ts": `import "of-another";`,
    "node_modules/of-another/package.json": `{"name":"of-another","version":"1.0.0","license":"MIT","main":"${name}"}`,
    "node_modules/of-another/LICENSE": licence,
    [`node_modules/of-another/${name}`]: code,
  });
  const MIT = "Permission is hereby granted, free of charge, to any person";

  it.each([
    ["__dirname", `require("node:fs").readFileSync(__dirname + "/words.txt");`, "index.js"],
    ["import.meta", `console.log(new URL("./words.txt", import.meta.url));`, "index.mjs"],
    ["a require", `const { resolve } = require; resolve("./words.txt");`, "index.js"],
    [
      "a require",
      `const name = "./words"; try { require(name); } catch (e) { throw e; }`,
      "index.js",
    ],
    ["a require", `await import("./words/" + process.pid);`, "index.mjs"],
    ['"no-such-package"', `try { require("no-such-package"); } catch {}`, "index.js"],
    [
      '"./gone.js"',
      `try { await import("./gone.js"); } catch (e) { console.log(e); }`,
      "index.mjs",
    ],
    [
      "createRequire",
      `import { createRequire } from "node:module"; createRequire("/")("./words");`,
      "index.mjs",
    ],
  ])("is refused for a package left to look for %s: %s", async (what, code, name) => {
    await expect(build(withPackage(code, MIT, name))).rejects.toThrow(
      `of-another looks for ${what}`,
    );
  });

  it("takes a package that loads a part of Node and calls something of its own a module", async () => {
    const { out } = await build(
      withPackage(
        `const module = { id: typeof require }; console.log(module.id, require("path").sep);`,
        MIT,
      ),
    );
    expect(await printed(out)).toBe("function /\n");
  });

  it("is refused for a package whose licence is only named", async () => {
    await expect(build(withPackage("console.log(1);", "MIT"))).rejects.toThrow(
      "of-another (MIT) has no text of its licence",
    );
  });

  it("copies a file the code names, whatever it is called", async () => {
    const { out } = await build({
      "main.ts": `import { readFileSync } from "node:fs";
        console.log(readFileSync(new URL("./tables_snapshot.json", import.meta.url), "utf8"));`,
      "tables_snapshot.json": "as written",
    });
    expect(await printed(out)).toBe("as written\n");
  });

  it("replaces a folder it made, and none that holds anything else", async () => {
    const { from, out } = await build({ "main.ts": "console.log(1);" });
    const entry = join(from, "main.ts");
    await buildFolder({ entry, out });
    await expect(buildFolder({ entry, out: from })).rejects.toThrow("did not make");
    expect(await readFile(entry, "utf8")).toBe("console.log(1);");
  });
});
