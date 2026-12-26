import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * Packing Herceg (`scripts/vendor-herceg.mjs`), on a small checkout made
 * for it: two packages of a few lines, the second reading the first's
 * declarations, and an older build of the first in the checkout's
 * `node_modules`, where the compiler looks when it finds none staged.
 */

const SCRIPT = fileURLToPath(new URL("../../../scripts/vendor-herceg.mjs", import.meta.url));
const TYPESCRIPT = fileURLToPath(new URL("../node_modules/typescript", import.meta.url));

let folder = "";
let checkout = "";
let out = "";

function write(path: string, content: string | object) {
  const at = join(checkout, path);
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, typeof content === "string" ? content : JSON.stringify(content));
}

const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, stdio: "ignore" });

/** An entry of a package whose declarations are among those it compiles to. */
const entry = (file: string) => ({ types: `./dist/${file}.d.ts`, import: `./dist/${file}.js` });

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "novi-vendor-test-")));
  checkout = join(folder, "Herceg");
  out = join(folder, "out");
  const build = {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      declaration: true,
      rewriteRelativeImportExtensions: true,
      rootDir: "src",
      outDir: "dist",
      types: [],
    },
    include: ["src"],
  };
  write("packages/herceg/package.json", {
    name: "herceg",
    version: "0.1.0",
    type: "module",
    files: ["dist"],
    exports: { ".": entry("index"), "./grid": entry("grid") },
  });
  write("packages/herceg/tsconfig.build.json", build);
  write("packages/herceg/src/index.ts", 'export { type Size, size } from "./size.ts";\n');
  write(
    "packages/herceg/src/size.ts",
    "export type Size = 24 | 44;\nexport const size: Size = 44;\n",
  );
  write("packages/herceg/src/grid.ts", "export const rows = 3;\n");
  write("packages/react/package.json", {
    name: "@herceg/react",
    version: "0.1.0",
    type: "module",
    files: ["dist"],
    exports: { ".": entry("index") },
  });
  write("packages/react/tsconfig.build.json", build);
  write(
    "packages/react/src/index.ts",
    'import { size } from "herceg";\nimport { rows } from "herceg/grid";\nexport const height = size * rows;\n',
  );
  // The build of an older checkout, as `npm ci` links it.
  for (const file of ["index", "grid"]) {
    write(
      `node_modules/herceg/dist/${file}.d.ts`,
      "export declare const size: 24;\nexport declare const rows: 1;\n",
    );
  }
  write("node_modules/herceg/package.json", {
    name: "herceg",
    version: "0.0.9",
    type: "module",
    exports: { ".": entry("index"), "./grid": entry("grid") },
  });
  mkdirSync(join(checkout, "node_modules/.bin"), { recursive: true });
  symlinkSync(TYPESCRIPT, join(checkout, "node_modules/typescript"));
  symlinkSync("../typescript/bin/tsc", join(checkout, "node_modules/.bin/tsc"));
  git("init", "-q");
  git(
    ...["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false"],
    ...["commit", "-q", "--allow-empty", "-m", "Head"],
  );
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

const pack = () => spawnSync("node", [SCRIPT, checkout, "--out", out], { encoding: "utf8" });

/** Says what a manifest offers otherwise, as a mistake in it would. */
function offer(exports: object) {
  const path = "packages/herceg/package.json";
  write(path, { ...JSON.parse(readFileSync(join(checkout, path), "utf8")), exports });
}

describe("packing Herceg", { timeout: 60_000 }, () => {
  it("packs each package, compiled against the declarations packed with it", () => {
    const { status, stderr } = pack();
    expect(status, stderr).toBe(0);
    expect(readdirSync(out).sort()).toEqual([
      "herceg-0.1.0.tgz",
      "herceg-react-0.1.0.tgz",
      "herceg.json",
    ]);
  });

  it.each([
    [
      "an entry whose declarations are not where its manifest says",
      { ".": entry("index"), "./grid": entry("table") },
    ],
    [
      "an entry with no declarations named",
      { ".": entry("index"), "./grid": { import: "./dist/grid.js" } },
    ],
  ])("refuses %s, naming the import and what it was given", (_, exports) => {
    offer(exports);
    const { status, stderr } = pack();
    expect(status).toBe(1);
    expect(stderr).toContain("@herceg/react was compiled against declarations");
    expect(stderr).toContain(
      `"herceg/grid" in packages/react/src/index.ts: ${join(checkout, "node_modules/herceg/dist/grid.d.ts")}`,
    );
    // The import that found its own is not named, and nothing was packed.
    expect(stderr).not.toContain('"herceg" in');
    expect(existsSync(out)).toBe(false);
  });

  it.each([
    [
      "the other package's build, by its place",
      "../../herceg/dist/index.js",
      "packages/herceg/dist/index.d.ts",
    ],
    ["the other package's source", "../../herceg/declared.js", "packages/herceg/declared.d.ts"],
    ["a build of its own from before", "../dist/size.js", "packages/react/dist/size.d.ts"],
    ["a copy kept elsewhere", "../../../old/lib/index.js", "old/lib/index.d.ts"],
    [
      "a copy installed under the package itself",
      "../node_modules/herceg/dist/index.js",
      "packages/react/node_modules/herceg/dist/index.d.ts",
    ],
    ["a package named for its types alone", "herceg", "node_modules/herceg/dist/index.d.ts"],
  ])("refuses declarations of %s", (_, named, given) => {
    write(given, "export type Size = 17;\nexport declare const size: 24;\n");
    for (const copy of ["old", "packages/react/node_modules/herceg"])
      if (given.startsWith(`${copy}/`))
        write(`${copy}/package.json`, { name: "herceg", version: "0.0.8" });
    const quoted = JSON.stringify(named);
    const asks = named.startsWith(".")
      ? `import type { Size } from ${quoted};`
      : `/// <reference types=${quoted} />\ntype Size = 17;`;
    write(
      "packages/react/src/index.ts",
      `${asks}\nimport { size } from "herceg";\nexport const height: number = size;\nexport const old: Size = 17;\n`,
    );
    const { status, stderr } = pack();
    expect(status, stderr).toBe(1);
    expect(stderr).toContain("@herceg/react was compiled against declarations");
    expect(stderr).toContain(`${quoted} in packages/react/src/index.ts: ${join(checkout, given)}`);
    // The import that took what was staged is not among them.
    expect(stderr.match(/ in packages\/react\/src\/index\.ts: /g)).toHaveLength(1);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a compiler that does not say what it read", () => {
    const tsc = join(checkout, "node_modules/.bin/tsc");
    rmSync(tsc);
    const silent = `exec node "${join(TYPESCRIPT, "bin/tsc")}" "$@" > /dev/null`;
    writeFileSync(tsc, `#!/bin/sh\n${silent}\n`, { mode: 0o755 });
    const { status, stderr } = pack();
    expect(status).toBe(1);
    expect(stderr).toContain("The compiler did not say which files it read");
    expect(existsSync(out)).toBe(false);
  });

  it("says what does not compile, and packs nothing", () => {
    write("packages/react/src/index.ts", "export const height: string = 3;\n");
    const { status, stderr } = pack();
    expect(status).toBe(1);
    expect(stderr).toMatch(/packages\/react\/src\/index\.ts\(1,14\): error TS2322/);
    expect(stderr).not.toContain("Imported via");
    expect(existsSync(out)).toBe(false);
  });
});
