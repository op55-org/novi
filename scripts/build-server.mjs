#!/usr/bin/env node
// Builds the folder Novi's image ships (deploy/Dockerfile): the server and
// every process and thread it starts, bundled, with the web app beside it.
// It runs with `node server/main.js` and needs nothing else, on the kind of
// machine it was built on. Development, the tests, `pnpm start`, and a build
// of one's own run the TypeScript as it is.
//
//   node scripts/build-server.mjs [--out <dir>]     (default: dist; pnpm build first)
//
//   server/        the bundled code: main.js, the other entries, what they share
//   files/         the files the code reads, each at its path in the repository
//   node_modules/  the packages that cannot be bundled (native code, WebAssembly)
//   THIRD-PARTY-LICENSES.txt, LICENSE, NOTICE, package.json
//
// Nothing is listed here. Novi's code names what stands beside it in two ways,
// and the build follows them wherever they are:
//
//   new URL("./engine.ts", import.meta.url)       a module a process or a thread
//                                                 runs: an entry of its own
//   new URL("../../drizzle", import.meta.url)     a file or a folder: copied
//   createRequire(import.meta.url)("a-package")   a package loaded that way: bundled
//
// Any other use of `import.meta` or `createRequire` stops the build, and so do
// an import nothing answers and a package that looks for files of its own once
// bundled: what the folder would lack is told here, not by a server.
//
// A package.json's `novi.leftOut` names packages a dependency loads and Novi
// never uses, each with why. One is replaced by a stand-in that throws when it
// is used.

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { rolldown } from "rolldown";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Where `pnpm build` puts the web app, from the root. */
const WEB_APP = "apps/web/dist";

/** Files nothing reads as Novi runs: maps and types, for a developer's tools, and what `drizzle-kit` compares a new migration with. */
const UNREAD = /\.map$|\.d\.[cm]?ts$|_snapshot\.json$/;

/** The folder of the package a module belongs to, and its name; null for Novi's own. */
function packageOf(id) {
  const found = /^(.*[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+))[\\/]/.exec(id);
  return found && { dir: found[1], name: found[2].replaceAll("\\", "/") };
}

const manifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

/** The folder of the package `name` as `from`, a package's folder, finds it; null when it is not installed. */
function installed(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const place = join(dir, "node_modules", name);
    if (existsSync(place)) return place;
    if (dir === dirname(dir)) return null;
  }
}

/** Whether a package holds native code or WebAssembly, itself or in the packages it has for each platform. */
const natives = new Map();
function isNative(dir) {
  const known = natives.get(dir);
  if (known !== undefined) return known;
  const holds = (place) =>
    readdirSync(place, { recursive: true }).some((file) => /\.(node|wasm)$/.test(file));
  const platforms = Object.keys(manifest(dir).optionalDependencies ?? {})
    .map((name) => installed(name, dir))
    .filter((place) => place !== null);
  const native = [dir, ...platforms].some(holds);
  natives.set(dir, native);
  return native;
}

/** Each node of a syntax tree, with the one around it. */
function* nodes(node, parent = null) {
  if (typeof node?.type === "string") yield [node, parent];
  for (const [key, value] of Object.entries(node ?? {})) {
    if (key === "parent" || value === null || typeof value !== "object") continue;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child !== null && typeof child === "object") yield* nodes(child, node);
    }
  }
}

/**
 * What a module of Novi's names beside it: `urls`, the first argument of each
 * `new URL("…", import.meta.url)`; `requires`, the callee of each
 * `createRequire(import.meta.url)("…")`. Throws for any other use of either.
 */
function named(program, code, file) {
  const refuse = ({ start }) => {
    const line = code.slice(0, start).split("\n").length;
    throw new Error(
      `${relative(ROOT, file)}:${line}: the server's build cannot follow this. Name what stands beside a file with new URL("./…", import.meta.url), and a package with an import or createRequire(import.meta.url)("…"), each with the name written out.`,
    );
  };
  const written = (node) => node?.type === "Literal" && typeof node.value === "string";
  const urls = [];
  const requires = [];
  const parents = new Map(nodes(program));
  const followed = new Set();
  for (const [node, parent] of parents) {
    if (node.type !== "MetaProperty" || node.meta.name !== "import") continue;
    const user = parents.get(parent);
    const isUrl = parent.type === "MemberExpression" && parent.property.name === "url";
    if (isUrl && user.type === "NewExpression" && user.callee.name === "URL") {
      const [name, base] = user.arguments;
      if (base !== parent || !written(name)) refuse(node);
      urls.push(name);
    } else if (isUrl && user.type === "CallExpression" && user.callee.name === "createRequire") {
      const load = parents.get(user);
      if (load.type !== "CallExpression" || load.callee !== user) refuse(node);
      if (!written(load.arguments[0])) refuse(node);
      requires.push(user);
      followed.add(user.callee);
    } else refuse(node);
  }
  for (const [node, parent] of parents) {
    const uses = node.type === "Identifier" && node.name === "createRequire";
    if (uses && parent.type !== "ImportSpecifier" && !followed.has(node)) refuse(node);
  }
  return { urls, requires };
}

/** The bundler's plugin: follows what modules name beside them, and keeps apart what cannot be bundled. */
function noviFolder({ files, apart, leftOut, webApp }) {
  const STAND_IN = "\0left-out:";
  return {
    name: "novi-folder",
    async resolveId(source, importer, options) {
      if (/^[./\\\0]|^node:/.test(source) || importer === undefined) return null;
      if (leftOut.has(source)) return STAND_IN + source;
      const found = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (found === null) return null;
      const of = found.external ? null : packageOf(found.id);
      if (of === null || !isNative(of.dir)) return found;
      apart.set(of.dir, of.name);
      return { id: source, external: true };
    },
    load(id) {
      if (!id.startsWith(STAND_IN)) return null;
      const why = `${id.slice(STAND_IN.length)} is not in this build of Novi.`;
      return {
        moduleType: "js",
        code: `module.exports = new Proxy({}, { get: (_, name) => name === "__esModule" || function () { throw new Error(${JSON.stringify(why)}); } });`,
      };
    },
    transform(code, id) {
      if (packageOf(id) !== null) {
        const own = /\b(__dirname|__filename|import\.meta\.\w+)\b/.exec(code);
        if (own) {
          throw new Error(
            `${relative(ROOT, id)} finds files by ${own[1]}, which is another place once bundled.`,
          );
        }
        return null;
      }
      if (!/\.ts$/.test(id) || !/import\.meta|createRequire/.test(code)) return null;
      const { urls, requires } = named(this.parse(code, { lang: "ts" }), code, id);
      const changes = requires.map(({ start, end }) => ({ start, end, text: "require" }));
      for (const { start, end, value } of urls) {
        const path = resolve(dirname(id), value);
        const place = relative(ROOT, path).replaceAll("\\", "/");
        if (!existsSync(path) && (webApp || place !== WEB_APP)) {
          throw new Error(`${relative(ROOT, id)} names ${place}, which is not there.`);
        }
        let text;
        if (extname(path) === ".ts") {
          // `engine` alone would be said of several.
          const name = `${basename(dirname(path))}-${basename(path, ".ts")}`;
          const entry = this.emitFile({ type: "chunk", id: path, name });
          text = `import.meta.ROLLDOWN_FILE_URL_${entry}`;
        } else {
          files.add(place);
          // All the code is in one folder, so this is right wherever the module lands.
          text = JSON.stringify(`../files/${place}${value.endsWith("/") ? "/" : ""}`);
        }
        changes.push({ start, end, text });
      }
      let changed = code;
      for (const { start, end, text } of changes.sort((a, b) => b.start - a.start))
        changed = changed.slice(0, start) + text + changed.slice(end);
      return { code: changed, moduleType: "ts" };
    },
  };
}

/** Copies the packages of `apart`, and what each needs to run, into the folder's node_modules. */
function copyApart(apart, out) {
  const copied = new Map();
  const waiting = [...apart.keys()];
  for (let dir = waiting.pop(); dir !== undefined; dir = waiting.pop()) {
    const { name, version, dependencies = {}, optionalDependencies = {} } = manifest(dir);
    if (copied.has(name)) {
      if (copied.get(name) === version) continue;
      throw new Error(`${name} is needed in two versions: ${copied.get(name)} and ${version}.`);
    }
    copied.set(name, version);
    cpSync(dir, join(out, "node_modules", name), {
      recursive: true,
      dereference: true,
      filter: (path) => basename(path) !== "node_modules" && !UNREAD.test(path),
    });
    for (const needed of Object.keys({ ...dependencies, ...optionalDependencies })) {
      const place = installed(needed, dir);
      if (place !== null) waiting.push(place);
      else if (!(needed in optionalDependencies))
        throw new Error(`${name} needs ${needed}, which is not installed.`);
    }
  }
  return [...copied.keys()];
}

/** The licence and notices of each package whose code is in the bundle, as one text. */
function licences(dirs) {
  const parts = dirs.map((dir) => {
    const { name, version, license, author } = manifest(dir);
    const texts = readdirSync(dir)
      .filter((file) => /^(licen[cs]e|copying|notice|copyright)\b/i.test(file))
      .map((file) => readFileSync(join(dir, file), "utf8").trim());
    if (texts.length === 0) {
      if (typeof license !== "string") throw new Error(`${name} does not say what its licence is.`);
      const by = typeof author === "string" ? author : author?.name;
      texts.push(`Licensed under ${license}${by ? `, by ${by}` : ""}.`);
    }
    return { heading: `${name} ${version}`, text: texts.join("\n\n") };
  });
  parts.sort((a, b) => (a.heading < b.heading ? -1 : 1));
  const rule = "-".repeat(80);
  return [
    "The server's code (server/) holds code of the packages below, each under its own licence.",
    "The packages in node_modules/ have theirs beside them, and the web app's are listed in",
    "files/apps/web/dist/.vite/license.md.",
    ...parts.map(({ heading, text }) => `${rule}\n${heading}\n${rule}\n\n${text}`),
  ].join("\n\n");
}

/** What the workspace's packages say to leave out: the names under `novi.leftOut`. */
function leftOutPackages() {
  const names = ["apps", "packages"].flatMap((group) =>
    readdirSync(join(ROOT, group))
      .map((name) => join(ROOT, group, name))
      .filter((dir) => existsSync(join(dir, "package.json")))
      .flatMap((dir) => Object.keys(manifest(dir).novi?.leftOut ?? {})),
  );
  return new Set(names);
}

/**
 * Bundles the program at `entry` into `out`, which is replaced. Returns the
 * entries found, the files copied, and the packages kept apart. Without
 * `webApp`, for a test of the server alone, the folder has none.
 */
export async function buildFolder({ entry, out, webApp = true }) {
  const files = new Set();
  const apart = new Map();
  const troubles = [];
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  const bundle = await rolldown({
    input: { main: entry },
    platform: "node",
    plugins: [noviFolder({ files, apart, leftOut: leftOutPackages(), webApp })],
    onLog: (level, log) => {
      if (level === "warn") troubles.push(log.message);
    },
  });
  let output;
  try {
    ({ output } = await bundle.write({
      dir: join(out, "server"),
      format: "esm",
      // One folder for all of it: `noviFolder` writes paths from there.
      entryFileNames: "[name].js",
      chunkFileNames: "[name]-[hash].js",
      // Not minified, and each function and class keeps its name, so a trace in a log can be read.
      keepNames: true,
    }));
  } finally {
    await bundle.close();
  }
  if (troubles.length > 0) throw new Error(troubles.join("\n\n"));

  if (!webApp) files.delete(WEB_APP);
  for (const file of files) {
    cpSync(join(ROOT, file), join(out, "files", file), {
      recursive: true,
      filter: (path) => !UNREAD.test(path),
    });
  }
  const bundled = new Set(
    output.flatMap((chunk) => chunk.moduleIds ?? []).flatMap((id) => packageOf(id)?.dir ?? []),
  );
  await writeFile(join(out, "THIRD-PARTY-LICENSES.txt"), `${licences([...bundled])}\n`);
  for (const file of ["LICENSE", "NOTICE"]) cpSync(join(ROOT, file), join(out, file));
  const { name, version, license } = manifest(join(ROOT, "apps/server"));
  await writeFile(
    join(out, "package.json"),
    `${JSON.stringify({ name, version, private: true, license, type: "module" }, null, 2)}\n`,
  );
  return {
    entries: output.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName),
    files: [...files],
    packages: copyApart(apart, out),
  };
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string", default: "dist" } } });
  const out = resolve(ROOT, values.out);
  if (!existsSync(join(ROOT, WEB_APP, "index.html")))
    throw new Error("The web app is not built. Run pnpm build first.");
  const started = performance.now();
  const { entries, files, packages } = await buildFolder({
    entry: join(ROOT, "apps/server/src/main.ts"),
    out,
  });
  const all = readdirSync(out, { recursive: true, withFileTypes: true }).filter((file) =>
    file.isFile(),
  );
  const bytes = all.reduce((sum, file) => sum + statSync(join(file.parentPath, file.name)).size, 0);
  console.log(`Entries: ${entries.sort().join(", ")}`);
  console.log(`Files: ${files.sort().join(", ")}`);
  console.log(`Packages apart: ${packages.sort().join(", ")}`);
  console.log(
    `${relative(ROOT, out) || out}: ${(bytes / 1e6).toFixed(1)} MB in ${all.length} files, in ${((performance.now() - started) / 1000).toFixed(1)} s.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
