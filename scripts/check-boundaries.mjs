#!/usr/bin/env node
// Checks that packages import only what docs/architecture.md allows
// ("Repository layout"). Run with `pnpm boundaries`.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** What each workspace package may import of the others. */
const ALLOWED = {
  "packages/core": [],
  "packages/query": ["@novi/core"],
  "packages/sql": ["@novi/core", "@novi/query"],
  "packages/connectors": ["@novi/core"],
  "packages/viz": ["@novi/core"],
  "apps/server": ["@novi/core", "@novi/query", "@novi/sql", "@novi/connectors", "@novi/viz"],
  "apps/web": ["@novi/core", "@novi/query", "@novi/viz"],
};

/**
 * What a package's tests may read, by path, of another's tests: the
 * drivers' client for an engine only an account can run, so that the
 * compiler's tests send and read values as people's questions do, and the
 * stand-ins for such an engine's service, so that the server's tests read
 * what a service says as it is kept and told.
 */
const TESTS_READ = {
  "packages/sql": ["packages/connectors/test/support"],
  "apps/server": ["packages/connectors/test/support"],
};

/** Packages that must run in a browser: no Node built-ins. */
const ISOMORPHIC = ["packages/core", "packages/query", "packages/viz"];

const IMPORT =
  /(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/g;

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* sourceFiles(path);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(entry)) yield path;
  }
}

const problems = [];
for (const [pkg, allowed] of Object.entries(ALLOWED)) {
  const dir = join(root, pkg);
  let files;
  try {
    files = [...sourceFiles(dir)];
  } catch {
    continue; // not created yet
  }
  // A package may import its own entry point by name, as code outside it does.
  const self = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const inSource = relative(dir, file).startsWith("src");
    for (const match of text.matchAll(IMPORT)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      const where = `${relative(root, file)}: imports "${specifier}"`;
      if (specifier.startsWith("@novi/")) {
        const name = specifier.split("/").slice(0, 2).join("/");
        if (!allowed.includes(name) && name !== self) {
          problems.push(`${where}, which ${pkg} may not use.`);
        }
      } else if (specifier.startsWith(".")) {
        const target = resolve(dirname(file), specifier);
        const inTests = relative(dir, file).startsWith("test/");
        const shared = inTests ? (TESTS_READ[pkg] ?? []) : [];
        if (shared.some((path) => target.startsWith(`${join(root, path)}/`))) continue;
        if (!target.startsWith(`${dir}/`) && target !== dir) {
          problems.push(`${where}, a file outside ${pkg}; import the package by name.`);
        }
      } else if (inSource && ISOMORPHIC.includes(pkg) && specifier.startsWith("node:")) {
        problems.push(`${where}, but ${pkg} must run in a browser.`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  console.error(
    `\n${problems.length} import${problems.length === 1 ? "" : "s"} break the package boundaries.`,
  );
  process.exit(1);
}
console.log("Package boundaries hold.");
