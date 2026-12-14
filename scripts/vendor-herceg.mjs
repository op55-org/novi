#!/usr/bin/env node
// Packs herceg and @herceg/react from a Herceg checkout into vendor/.
//
//   node scripts/vendor-herceg.mjs [path-to-herceg-checkout]
//
// The checkout defaults to $HERCEG_DIR, then ../Herceg. Its dependencies must
// be installed (`npm ci` there). Each package is compiled afresh into a
// staging directory, a later one against the declarations of those staged
// before it, so the checkout's own dist/ is neither packed nor read (it may
// be older than the checkout's head), and the checkout is not written to.

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const checkout = resolve(process.argv[2] ?? process.env.HERCEG_DIR ?? join(root, "..", "Herceg"));
const vendor = join(root, "vendor");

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
const staging = mkdtempSync(join(tmpdir(), "novi-vendor-"));
mkdirSync(vendor, { recursive: true });

const packed = [];
// Where each import of a package staged so far finds its declarations.
const staged = {};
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
    run("npx", ["tsc", "-p", config], checkout);
    for (const [entry, target] of Object.entries(manifest.exports ?? {})) {
      if (typeof target?.types !== "string") continue;
      staged[join(name, entry)] = [join(stage, target.types)];
    }

    const file = run("npm", ["pack", "--silent", "--pack-destination", vendor], stage)
      .split("\n")
      .pop();
    packed.push({ name, version: manifest.version, file });
    console.log(`Packed vendor/${file}`);
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}

writeFileSync(
  join(vendor, "herceg.json"),
  `${JSON.stringify({ repository: "https://github.com/op55-org/herceg", commit, dirty, packages: packed }, null, 2)}\n`,
);
console.log(
  `Herceg ${commit.slice(0, 8)}${dirty ? " (with uncommitted changes)" : ""} is vendored.`,
);
