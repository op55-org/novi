#!/usr/bin/env node
// Packs herceg and @herceg/react from a Herceg checkout into vendor/.
//
//   node scripts/vendor-herceg.mjs [path-to-herceg-checkout]
//
// The checkout defaults to $HERCEG_DIR, then ../Herceg. Its dependencies must
// be installed and its packages built (`npm ci && npm run build` there). Each
// package is compiled afresh into a staging directory, so files a past build
// left in the checkout's dist/ are not packed, and the checkout is not
// written to.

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
if (!existsSync(join(checkout, "packages/herceg/dist/index.js"))) {
  console.error(
    `The checkout at ${checkout} is not built. Run "npm ci && npm run build" there first.`,
  );
  process.exit(1);
}

const commit = run("git", ["rev-parse", "HEAD"], checkout);
const dirty = run("git", ["status", "--porcelain"], checkout) !== "";
const staging = mkdtempSync(join(tmpdir(), "novi-vendor-"));
mkdirSync(vendor, { recursive: true });

const packed = [];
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
    run(
      "npx",
      ["tsc", "-p", join(dir, "tsconfig.build.json"), "--outDir", join(stage, "dist")],
      checkout,
    );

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
