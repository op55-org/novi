#!/usr/bin/env node
// Packs herceg and @herceg/react from a Herceg checkout into vendor/.
//
//   node scripts/vendor-herceg.mjs [path-to-herceg-checkout] [--out <folder>]
//
// The checkout defaults to $HERCEG_DIR, then ../Herceg. Its dependencies must
// be installed (`npm ci` there). Each package is compiled afresh into a
// staging directory, a later one against the declarations of those staged
// before it, so the checkout's own dist/ is neither packed nor read (it may
// be older than the checkout's head), and the checkout is not written to.
// A file of one of the packages that the compiler reads from anywhere else,
// however it was asked for, fails the packing, naming it and what asked.
//
// What is packed runs and has its types. Its source and source maps are left
// out: they are most of a tarball, each new one stays in this repository's
// history whole, and they are in the checkout at the commit herceg.json names.

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values, positionals } = parseArgs({
  options: { out: { type: "string" } },
  allowPositionals: true,
});
const given = resolve(positionals[0] ?? process.env.HERCEG_DIR ?? join(root, "..", "Herceg"));
// The compiler names files by their real path.
const checkout = existsSync(given) ? realpathSync(given) : given;
const vendor = resolve(values.out ?? join(root, "vendor"));

const PACKAGES = [
  { name: "herceg", dir: "packages/herceg" },
  { name: "@herceg/react", dir: "packages/react" },
];

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

/**
 * Compiles a package, and gives the compiler's own account of the files it
 * read: each file's path, and why it was read, a line for each reason.
 */
function compile(config) {
  let account;
  try {
    account = execFileSync("npx", ["tsc", "-p", config, "--explainFiles", "--pretty", "false"], {
      cwd: checkout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: Number.POSITIVE_INFINITY,
    });
  } catch (error) {
    // The compiler writes its errors before that account.
    const errors = String(error.stdout ?? "")
      .split("\n")
      .filter((line) => /\berror TS\d+/.test(line));
    throw new Error(errors.length > 0 ? errors.join("\n") : error.message);
  }
  const files = [];
  for (const line of account.split("\n")) {
    if (line.trim() === "") continue;
    // A file, and under it, set in, why it was read.
    if (/^\s/.test(line)) files.at(-1)?.reasons.push(line.trim());
    else files.push({ path: resolve(checkout, line.trim()), reasons: [] });
  }
  if (files.length === 0 || files.every(({ reasons }) => reasons.length === 0)) {
    throw new Error("The compiler did not say which files it read, so none can be checked.");
  }
  return files;
}

const inside = (folder, path) => path.startsWith(folder + sep);

/** The name of the package a file is part of: the nearest one with a name above it. */
function packageOf(path) {
  for (let folder = dirname(path); folder !== dirname(folder); folder = dirname(folder)) {
    const manifest = join(folder, "package.json");
    if (!existsSync(manifest)) continue;
    const { name } = JSON.parse(readFileSync(manifest, "utf8"));
    if (typeof name === "string") return name;
  }
  return undefined;
}

/**
 * The files read of either package that are neither the source being
 * compiled (`source`, without what was built of it or installed under it)
 * nor staged before it.
 * Which package a file is of is by where it is, not by how an import of it
 * is written.
 */
function strayFiles(files, source) {
  return files.filter(
    ({ path }) =>
      !inside(staging, path) &&
      (!inside(source, path) ||
        inside(join(source, "dist"), path) ||
        relative(source, path).split(sep).includes("node_modules")) &&
      PACKAGES.some(({ name }) => name === packageOf(path)),
  );
}

/** What asked for a stray file, for each: the ones asked for by another stray are left out. */
function askedFor(strays) {
  const paths = new Set(strays.map(({ path }) => path));
  const lines = strays.flatMap(({ path, reasons }) =>
    reasons.map((reason) => {
      const [, , name, file] = /\bvia (['"])(.+?)\1 from file '(.+?)'/.exec(reason) ?? [];
      if (file === undefined) return { line: `  ${path}: ${reason}` };
      const from = resolve(checkout, file);
      return { line: `  "${name}" in ${relative(checkout, from)}: ${path}`, from };
    }),
  );
  const first = lines.filter(({ from }) => from === undefined || !paths.has(from));
  return [...new Set((first.length > 0 ? first : lines).map(({ line }) => line))];
}

if (!existsSync(join(checkout, "packages/herceg/package.json"))) {
  console.error(`No Herceg checkout at ${checkout}. Pass its path, or set HERCEG_DIR.`);
  process.exit(1);
}
if (!existsSync(join(checkout, "node_modules/typescript/package.json"))) {
  console.error(
    `The checkout at ${checkout} has no dependencies installed. Run "npm ci" there first.`,
  );
  process.exit(1);
}

const commit = run("git", ["rev-parse", "HEAD"], checkout);
const dirty = run("git", ["status", "--porcelain"], checkout) !== "";
const staging = realpathSync(mkdtempSync(join(tmpdir(), "novi-vendor-")));

const packed = [];
// Where each import of a package staged so far finds its declarations.
const staged = {};
const stages = [];
try {
  for (const { name, dir } of PACKAGES) {
    const source = join(checkout, dir);
    const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    const stage = join(staging, name.replace("/", "-"));
    mkdirSync(stage, { recursive: true });

    for (const entry of ["package.json", "README.md", "LICENSE", ...(manifest.files ?? [])]) {
      if (entry === "dist" || entry === "src" || !existsSync(join(source, entry))) continue;
      cpSync(join(source, entry), join(stage, entry), { recursive: true });
    }
    console.log(`Compiling ${name} ${manifest.version}...`);
    const config = join(staging, `${name.replace("/", "-")}.tsconfig.json`);
    writeFileSync(
      config,
      JSON.stringify({
        extends: join(source, "tsconfig.build.json"),
        compilerOptions: {
          outDir: join(stage, "dist"),
          paths: staged,
          sourceMap: false,
          declarationMap: false,
        },
      }),
    );
    const strays = strayFiles(compile(config), source);
    if (strays.length > 0) {
      throw new Error(
        `${name} was compiled against declarations that are not the ones being packed:\n${askedFor(strays).join("\n")}`,
      );
    }
    for (const [entry, target] of Object.entries(manifest.exports ?? {})) {
      if (typeof target?.types !== "string") continue;
      staged[join(name, entry)] = [join(stage, target.types)];
    }
    stages.push({ name, version: manifest.version, stage });
  }
  // Packed once every package compiled, so a refusal leaves vendor/ as it was.
  mkdirSync(vendor, { recursive: true });
  for (const { name, version, stage } of stages) {
    const file = run("npm", ["pack", "--silent", "--pack-destination", vendor], stage)
      .split("\n")
      .pop();
    packed.push({ name, version, file });
    console.log(`Packed ${relative(process.cwd(), join(vendor, file))}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(staging, { recursive: true, force: true });
}
if (process.exitCode) process.exit();

writeFileSync(
  join(vendor, "herceg.json"),
  `${JSON.stringify({ repository: "https://github.com/op55-org/herceg", commit, dirty, packages: packed }, null, 2)}\n`,
);
console.log(
  `Herceg ${commit.slice(0, 8)}${dirty ? " (with uncommitted changes)" : ""} is vendored.`,
);
