#!/usr/bin/env node
// Writes the engines a server with the built-in drivers offers, exactly as
// `GET /api/v1/engines` lists them, to the web app's test fixture, so the
// web app's tests render the forms that exist without importing the
// connectors. With `--check`, writes nothing and fails when the fixture is
// out of date. Run with `pnpm fixtures` and `pnpm fixtures:check`.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(root, "apps/web/test/admin/engines.json");
const check = process.argv.includes("--check");

const { builtinEngines, createEngineRegistry } = await import(
  join(root, "apps/server/src/engines.ts")
);
const { listEngines } = await import(join(root, "apps/server/src/datasources/datasources.ts"));

const engines = listEngines({ engines: createEngineRegistry(builtinEngines()) });

// Formatted as `pnpm format` would, so the written file passes `pnpm lint`
// and the check compares like with like.
const written = execFileSync(
  join(root, "node_modules/.bin/biome"),
  ["format", `--stdin-file-path=${relative(root, fixture)}`],
  { cwd: root, input: JSON.stringify(engines), encoding: "utf8" },
);

let current = null;
try {
  current = readFileSync(fixture, "utf8");
} catch {
  // No fixture yet: the check fails and writing makes one.
}

if (check) {
  if (current !== written) {
    console.error(
      `${relative(root, fixture)} is not what the server's engines describe. Run \`pnpm fixtures\` and commit the result.`,
    );
    process.exit(1);
  }
  console.log(`${relative(root, fixture)} matches the server's ${engines.length} engines.`);
} else if (current === written) {
  console.log(`${relative(root, fixture)} already matches the server's ${engines.length} engines.`);
} else {
  writeFileSync(fixture, written);
  console.log(`Wrote the server's ${engines.length} engines to ${relative(root, fixture)}.`);
}
