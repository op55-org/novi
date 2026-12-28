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
// Nothing is listed here. Novi's code names what stands beside it in these ways,
// and the build follows them wherever they are:
//
//   new URL("./engine.ts", import.meta.url)       a module a process or a thread
//                                                 runs: an entry of its own
//   new URL("../../drizzle", import.meta.url)     a file or a folder: copied
//   new URL("./new-database", import.meta.url)    nothing, but `new-database.ts` is there: made,
//                                                 by its default export, given the path
//   createRequire(import.meta.url)("a-package")   a package loaded that way: bundled
//
// Any other use of `import.meta` or `createRequire` stops the build, and so do
// a folder with modules in it, an import nothing answers, a package the bundler
// leaves something to load as it runs, and one whose licence has no text: what
// the folder would lack is told here, not by a server.
//
// A package.json says what it knows of the packages it brings under `novi`,
// each by its name: `leftOut`, one a dependency loads and Novi never uses, and
// why (a stand-in takes its place, which throws when it is used);
// `doneWithout`, one a dependency tries to load and goes on without, and why;
// `licences`, one that comes without its licence's text, and the file here
// that has it.

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { rolldown } from "rolldown";
import { parseAst } from "rolldown/parseAst";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Where `pnpm build` puts the web app, from the root. */
const WEB_APP = "apps/web/dist";

/** What nothing reads as Novi runs, within a folder the code names: a file it names itself is always copied. */
const UNREAD = [
  // Maps, for a developer's tools, and the list this build reads.
  { under: WEB_APP, files: /\.map$|[\\/]\.vite\b/ },
  // What `drizzle-kit` compares a new migration with.
  { under: "apps/server/drizzle/meta", files: /_snapshot\.json$/ },
];

/** The same within a package: maps and types. */
const UNREAD_OF_PACKAGES = /\.map$|\.d\.[cm]?ts$/;

/** A file that is code, which has to be bundled and not copied. */
const MODULE = /\.[cm]?[jt]sx?$/;

const LICENCE = /^(licen[cs]e|copying|ofl)\b|[-_.]licen[cs]e\b/i;
const NOTICE = /^(notice|copyright)\b/i;

/** What this build's folders say of themselves, by which one may be replaced. */
const MADE_BY = "scripts/build-server.mjs";

/** The path of a file as the repository names it. */
const inRepository = (path) => relative(ROOT, path).replaceAll("\\", "/");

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

/** The module that makes what is named at `path`, where nothing is; null for a path that has something, or no such module. */
const makerOf = (path) =>
  !existsSync(path) && existsSync(`${path}.ts`) ? pathToFileURL(`${path}.ts`).href : null;

/** The first file of a folder that is code; undefined where there is none, or `path` is a file. */
const firstModule = (path) =>
  statSync(path).isDirectory()
    ? readdirSync(path, { recursive: true }).find((file) => MODULE.test(file))
    : undefined;

/**
 * What a package's module, as the bundler leaves it, looks for where the
 * bundle runs: null when all of it is there, by `isThere`. What the bundler
 * could not put in the bundle it leaves to a `require` of its own,
 * `__require`, or `__require()` where a chunk has one to itself.
 */
function looksFor(code, isThere) {
  if (!/__require|createRequire|__(dir|file)name|import\.meta|\bimport\s*\(/.test(code))
    return null;
  const parents = new Map(nodes(parseAst(code)));
  for (const [node, parent] of parents) {
    if (node.type === "MetaProperty" && node.meta.name === "import") return "import.meta";
    if (node.type === "Identifier" && /^(createRequire|__(dir|file)name)$/.test(node.name))
      return node.name;
    let asked = node.source;
    if (node.type === "Identifier" && /^__require(\$\d+)?$/.test(node.name)) {
      const own = parent.callee === node && parent.arguments.length === 0;
      const [load, user] = own ? [parent, parents.get(parent)] : [node, parent];
      if (user.operator === "typeof") continue;
      asked = user.callee === load ? user.arguments[0] : undefined;
    } else if (node.type !== "ImportExpression") continue;
    if (asked?.type !== "Literal") return "a require or import whose name is made as it runs";
    if (!isThere(asked.value)) return `"${asked.value}"`;
  }
  return null;
}

/** The bundler's plugin: follows what modules name beside them, and keeps apart what cannot be bundled. */
function noviFolder({ files, apart, leftOut, webApp }) {
  const STAND_IN = "\0left-out:";
  return {
    name: "novi-folder",
    async resolveId(source, importer, options) {
      if (/^[./\\\0]|^node:/.test(source) || importer === undefined) return null;
      if (source in leftOut) return STAND_IN + source;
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
      if (!isAbsolute(id) || packageOf(id) !== null) return null;
      if (!MODULE.test(id) || !/import\.meta|createRequire/.test(code)) return null;
      const lang = /ts$/.test(id) ? "ts" : "js";
      const { urls, requires } = named(this.parse(code, { lang }), code, id);
      const changes = requires.map(({ start, end }) => ({ start, end, text: "require" }));
      for (const { start, end, value } of urls) {
        const path = resolve(dirname(id), value);
        const place = inRepository(path);
        if (place.startsWith("../")) {
          throw new Error(`${relative(ROOT, id)} names ${path}, outside the repository.`);
        }
        const isMade = makerOf(path) !== null;
        if (!existsSync(path) && !isMade && (webApp || place !== WEB_APP)) {
          throw new Error(`${relative(ROOT, id)} names ${place}, which is not there.`);
        }
        let text;
        if (MODULE.test(path)) {
          // `engine` alone would be said of several.
          const name = `${basename(dirname(path))}-${basename(path, extname(path))}`;
          const entry = this.emitFile({ type: "chunk", id: path, name });
          text = `import.meta.ROLLDOWN_FILE_URL_${entry}`;
        } else {
          const module = place === WEB_APP || isMade ? undefined : firstModule(path);
          if (module !== undefined) {
            throw new Error(
              `${relative(ROOT, id)} names the folder ${place}, where ${module} is code, which would be copied and not bundled. Name each module that runs by itself: new URL("./name.ts", import.meta.url).`,
            );
          }
          files.add(place);
          // All the code is in one folder, so this is right wherever the module lands.
          text = JSON.stringify(`../files/${place}${value.endsWith("/") ? "/" : ""}`);
        }
        changes.push({ start, end, text });
      }
      let changed = code;
      for (const { start, end, text } of changes.sort((a, b) => b.start - a.start))
        changed = changed.slice(0, start) + text + changed.slice(end);
      return { code: changed, moduleType: lang };
    },
  };
}

/** Copies the packages of `apart`, and what each needs to run, into the folder's node_modules. */
function copyApart(apart, out) {
  const copied = new Map();
  const waiting = [...apart.keys()].map((dir) => ({ dir, licensed: dir }));
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    const { dir } = next;
    const { name, version, dependencies = {}, optionalDependencies = {} } = manifest(dir);
    if (copied.has(name)) {
      if (copied.get(name) === version) continue;
      throw new Error(`${name} is needed in two versions: ${copied.get(name)} and ${version}.`);
    }
    copied.set(name, version);
    cpSync(dir, join(out, "node_modules", name), {
      recursive: true,
      dereference: true,
      filter: (path) => basename(path) !== "node_modules" && !UNREAD_OF_PACKAGES.test(path),
    });
    // The part of a package for one platform may leave its licence to that package.
    const licensed = licenceFiles(dir).length > 0 ? dir : next.licensed;
    const files = licenceFiles(licensed);
    if (files.length === 0) throw new Error(`${name} has no licence file.`);
    if (licensed !== dir)
      for (const file of files) cpSync(join(licensed, file), join(out, "node_modules", name, file));
    for (const needed of Object.keys({ ...dependencies, ...optionalDependencies })) {
      const place = installed(needed, dir);
      const part = needed in optionalDependencies && place !== null;
      const same = part && manifest(place).license === manifest(dir).license;
      if (place !== null) waiting.push({ dir: place, licensed: same ? licensed : place });
      else if (!(needed in optionalDependencies))
        throw new Error(`${name} needs ${needed}, which is not installed.`);
    }
  }
  return [...copied.keys()];
}

/** The files of a folder that say its licence, or give notices with it. */
const licenceFiles = (dir) => readdirSync(dir).filter((file) => LICENCE.test(file));
const texts = (dir, files) => files.map((file) => readFileSync(join(dir, file), "utf8").trim());

/** Whether a text is a licence, and not the name of one. */
const isLicence = (text) => /permission|redistribution/i.test(text ?? "");

/**
 * The text of a package's licence: `text`, its own; or Novi's own of the
 * Apache License, the one text for whoever licenses by it; or the one
 * supplied for it. Throws where there is none.
 */
function licenceOf({ name, identifier, license = identifier, author, text }, supplied) {
  if (isLicence(text)) return text;
  if (license === "Apache-2.0") {
    const by = typeof author === "string" ? author : author?.name;
    return `Licensed under the Apache License, Version 2.0${by ? `, by ${by}` : ""}. Its text is in LICENSE, beside this file.`;
  }
  if (isLicence(supplied[name])) return supplied[name];
  throw new Error(
    `${name} (${license ?? "no licence named"}) has no text of its licence. Keep one in the repository, and name the file under novi.licences in the package.json that brings it.`,
  );
}

/** The folders from that of `path`, a file of Novi's, up to its package's. */
function* foldersOf(path) {
  for (let dir = dirname(path); dir.startsWith(ROOT) && dir !== ROOT; dir = dirname(dir)) {
    yield dir;
    if (existsSync(join(dir, "package.json"))) return;
  }
}

/**
 * The licences and notices of what the folder holds, as one text: of the
 * packages in the server's code (`dirs`) and the web app's (`listed`), and
 * those that lie beside or above what Novi's own (`own`, its modules and the
 * files they name) took from others.
 */
function licences(dirs, listed, own) {
  const supplied = declared("licences", (dir, place) => texts(dir, [place])[0]);
  const packages = dirs.map((dir) => ({
    ...manifest(dir),
    text: texts(dir, licenceFiles(dir)).join("\n\n"),
    notices: texts(
      dir,
      readdirSync(dir).filter((file) => NOTICE.test(file)),
    ),
  }));
  const parts = new Map(
    [...listed, ...packages].map((each) => [
      `${each.name} ${each.version}`,
      [licenceOf(each, supplied), ...(each.notices ?? [])].join("\n\n"),
    ]),
  );
  const folders = new Set(own.flatMap((path) => [...foldersOf(path)]));
  for (const dir of folders) {
    for (const file of licenceFiles(dir)) {
      const [text] = texts(dir, [file]);
      parts.set(`${inRepository(dir)}: ${file}`, text);
    }
  }
  const rule = "-".repeat(80);
  return [
    "This folder holds what is below, each under its own licence: the packages in the code of the",
    "server (server/) and of the web app (files/apps/web/dist), and what Novi's own source took",
    "from others, by where it is there. The packages in node_modules/ have theirs beside them.",
    ...[...parts]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([heading, text]) => `${rule}\n${heading}\n${rule}\n\n${text}`),
  ].join("\n\n");
}

/** What the workspace's packages say under `novi.<key>` of their package.json, by name; `read` is given the folder of each. */
const declared = (key, read = (_, said) => said) =>
  Object.fromEntries(
    ["apps", "packages"]
      .flatMap((group) => readdirSync(join(ROOT, group)).map((name) => join(ROOT, group, name)))
      .filter((dir) => existsSync(join(dir, "package.json")))
      .flatMap((dir) =>
        Object.entries(manifest(dir).novi?.[key] ?? {}).map(([name, said]) => [
          name,
          read(dir, said),
        ]),
      ),
  );

/** Throws when a file of the web app names its map, which the folder has not: a browser's tools would ask for it. */
function namesNoMap(dir) {
  const names = readdirSync(dir, { recursive: true }).find(
    (file) =>
      /\.(js|css)$/.test(file) &&
      /sourceMappingURL=(?!data:)/.test(readFileSync(join(dir, file), "utf8")),
  );
  if (names !== undefined)
    throw new Error(`${WEB_APP}/${names} names a source map, which is not shipped.`);
}

/** Makes `out` an empty folder. One that is not empty is replaced only where this build made it. */
function emptied(out) {
  if (existsSync(out) && !(statSync(out).isDirectory() && readdirSync(out).length === 0)) {
    const made = existsSync(join(out, "package.json")) && manifest(out).novi?.madeBy === MADE_BY;
    if (!made) {
      throw new Error(
        `${out} holds something this build did not make, so it is not replaced. Name another folder, or remove it yourself.`,
      );
    }
    rmSync(out, { recursive: true });
  }
  mkdirSync(out, { recursive: true });
  const { name, version, license } = manifest(join(ROOT, "apps/server"));
  const novi = { madeBy: MADE_BY };
  // First, so that a build that fails half way may be made again.
  writeFileSync(
    join(out, "package.json"),
    `${JSON.stringify({ name, version, private: true, license, type: "module", novi }, null, 2)}\n`,
  );
}

/**
 * Lets everyone read all of `folder`, and only its owner write it, whatever
 * the checkout, the umask, and what made a file gave: whoever runs Novi is
 * seldom who built it. What could be run still can be.
 */
function readableByAll(folder) {
  chmodSync(folder, 0o755);
  for (const each of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const path = join(each.parentPath, each.name);
    if (each.isDirectory()) chmodSync(path, 0o755);
    else if (each.isFile()) chmodSync(path, statSync(path).mode & 0o111 ? 0o755 : 0o644);
  }
}

/**
 * Bundles the program at `entry` into `out` (`emptied`). Returns the
 * entries found, the files copied, and the packages kept apart. Without
 * `webApp`, for a test of the server alone, the folder has none.
 */
export async function buildFolder({ entry, out, webApp = true }) {
  const files = new Set();
  const apart = new Map();
  const troubles = [];
  emptied(out);

  const bundle = await rolldown({
    input: { main: entry },
    platform: "node",
    plugins: [noviFolder({ files, apart, leftOut: declared("leftOut"), webApp })],
    // Every warning is a fault here: this one is of a busy machine.
    checks: { bundlerTimings: false },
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
      // V8 keeps a file's text as long as its code can run, and every letter of it in two bytes
      // where one is beyond Latin-1: comments are left out, and such letters written as escapes.
      comments: false,
      charset: "ascii",
    }));
  } finally {
    await bundle.close();
  }
  if (troubles.length > 0) throw new Error(troubles.join("\n\n"));

  const apartNames = new Set(apart.values());
  const doneWithout = declared("doneWithout");
  // As a module names them before the name is final.
  const chunks = new Set(output.map((chunk) => `./${chunk.preliminaryFileName}`));
  const isThere = (name) =>
    isBuiltin(name) ||
    chunks.has(name) ||
    name in doneWithout ||
    apartNames.has(name.split("/", name.startsWith("@") ? 2 : 1).join("/"));
  for (const [id, { code }] of output.flatMap((chunk) => Object.entries(chunk.modules ?? {}))) {
    const what = packageOf(id) && code ? looksFor(code, isThere) : null;
    if (what !== null)
      throw new Error(
        `${packageOf(id).name} looks for ${what}, which the folder has not (${relative(ROOT, id)}). Where it does without, say so under novi.doneWithout in the package.json that brings it.`,
      );
  }

  if (!webApp) files.delete(WEB_APP);
  for (const file of files) {
    const maker = makerOf(join(ROOT, file));
    if (maker !== null) {
      await (await import(maker)).default(join(out, "files", file));
      continue;
    }
    cpSync(join(ROOT, file), join(out, "files", file), {
      recursive: true,
      filter: (path) =>
        inRepository(path) === file ||
        !UNREAD.some(
          ({ under, files }) => inRepository(path).startsWith(`${under}/`) && files.test(path),
        ),
    });
  }
  if (files.has(WEB_APP)) namesNoMap(join(out, "files", WEB_APP));
  const modules = output.flatMap((chunk) => chunk.moduleIds ?? []);
  const bundled = new Set(modules.flatMap((id) => packageOf(id)?.dir ?? []));
  const own = [
    ...modules.filter((id) => isAbsolute(id) && packageOf(id) === null),
    ...[...files].map((file) => join(ROOT, file)),
  ];
  // What the web app's build lists of the packages in its code.
  const listed = files.has(WEB_APP)
    ? JSON.parse(readFileSync(join(ROOT, WEB_APP, ".vite/license.json"), "utf8"))
    : [];
  writeFileSync(join(out, "THIRD-PARTY-LICENSES.txt"), `${licences([...bundled], listed, own)}\n`);
  for (const file of ["LICENSE", "NOTICE"]) cpSync(join(ROOT, file), join(out, file));
  const packages = copyApart(apart, out);
  readableByAll(out);
  return {
    entries: output.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName),
    files: [...files],
    packages,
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
