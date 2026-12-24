#!/usr/bin/env node
// Makes the guide's pictures (docs/guide/pictures) from the app as it is
// served: runs the guide-pictures walkthrough on a new installation with
// its sample data, in the light theme, and puts each picture it crops in
// its place. A picture no step makes is removed, so none is left of a
// screen that is no longer so.
//
//   node scripts/docs-pictures.mjs [--no-build]
//
//   --no-build   use apps/web/dist as it is
//
// The pictures are written only when every step passed. Not run by any
// check: a picture made on another machine differs by its fonts' edges.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STEPS = join(ROOT, "apps/web/scripts/walkthroughs/guide-pictures.steps");
const OUT = join(ROOT, "tmp/docs-pictures");
const PICTURES = join(ROOT, "docs/guide/pictures");
/** More than this together is no longer a few small pictures. */
const MOST_BYTES = 1_500_000;

const args = process.argv.slice(2);
const unknown = args.find((arg) => arg !== "--no-build");
if (unknown !== undefined) {
  console.error(`Unknown option ${unknown}.`);
  process.exit(1);
}

const ran = spawnSync(
  process.execPath,
  [
    join(ROOT, "scripts/walkthroughs.mjs"),
    "--only",
    "guide-pictures",
    "--themes",
    "light",
    "--out",
    OUT,
    ...args,
  ],
  { cwd: ROOT, stdio: "inherit" },
);
if (ran.status !== 0) process.exit(ran.status ?? 1);

const names = [...readFileSync(STEPS, "utf8").matchAll(/^\s+crop=([^:]+)::/gm)].map(
  (match) => match[1],
);
const shot = join(OUT, "light/guide-pictures");
const files = readdirSync(shot);
mkdirSync(PICTURES, { recursive: true });
for (const old of readdirSync(PICTURES)) rmSync(join(PICTURES, old));
let total = 0;
for (const name of names) {
  const made = files.find((file) => file.endsWith(`-${name}-guide-light.png`));
  if (made === undefined) throw new Error(`The walkthrough made no picture named ${name}.`);
  const place = join(PICTURES, `${name}.png`);
  copyFileSync(join(shot, made), place);
  const { size } = statSync(place);
  total += size;
  console.log(`docs/guide/pictures/${name}.png  ${Math.round(size / 1000)} kB`);
}
console.log(`${names.length} pictures, ${Math.round(total / 1000)} kB together.`);
if (total > MOST_BYTES) {
  console.error(`That is more than ${MOST_BYTES / 1000} kB: crop closer, or keep fewer.`);
  process.exit(1);
}
