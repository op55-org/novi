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
// An import of one of the packages that the compiler takes from anywhere
// else fails the packing, naming the import and what it was given.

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
const checkout = resolve(positionals[0] ?? process.env.HERCEG_DIR ?? join(root, "..", "Herceg"));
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
 * Compiles a package, and gives the compiler's own account of the
 * packages' imports: which name, from which file, taken from where.
 */
function compile(config) {
  let trace;
  try {
    trace = execFileSync("npx", ["tsc", "-p", config, "--traceResolution"], {
      cwd: checkout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: Number.POSITIVE_INFINITY,
    });
  } catch (error) {
    // The compiler writes its errors among the resolutions it traces.
    const errors = String(error.stdout ?? "")
      .split("\n")
      .filter((line) => /\berror TS\d+/.test(line));
    throw new Error(errors.length > 0 ? errors.join("\n") : error.message);
  }
  const imports = [];
  let from = "";
  let resolutions = 0;
  for (const line of trace.split("\n")) {
    const asked = /^=+ Resolving module '.+' from '(.+)'\. =+\s*$/.exec(line);
    if (asked) from = asked[1];
    const [, name, to] =
      /^=+ Module name '(.+?)' was successfully resolved to '(.+?)'(?: with .*)?\. =+\s*$/.exec(
        line,
      ) ?? [];
    if (name === undefined) continue;
    resolutions += 1;
    if (PACKAGES.some((each) => name === each.name || name.startsWith(`${each.name}/`))) {
      imports.push({ name, from, to });
    }
  }
  if (resolutions === 0) {
    throw new Error("The compiler did not say where imports resolve, so none can be checked.");
  }
  return imports;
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
// The compiler names files by their real path.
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
      if (entry === "dist" || !existsSync(join(source, entry))) continue;
      cpSync(join(source, entry), join(stage, entry), { recursive: true });
    }
    console.log(`Compiling ${name} ${manifest.version}...`);
    const config = join(staging, `${name.replace("/", "-")}.tsconfig.json`);
    writeFileSync(
      config,
      JSON.stringify({
        extends: join(source, "tsconfig.build.json"),
        compilerOptions: { outDir: join(stage, "dist"), paths: staged },
      }),
    );
    const strays = compile(config).filter(({ to }) => !to.startsWith(staging + sep));
    if (strays.length > 0) {
      const each = strays.map(
        ({ name: asked, from, to }) => `  "${asked}" in ${relative(checkout, from)}: ${to}`,
      );
      throw new Error(
        `${name} was compiled against declarations that are not the ones being packed:\n${[...new Set(each)].join("\n")}`,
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
