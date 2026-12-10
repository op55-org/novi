#!/usr/bin/env node
// Writes what a server with the built-in drivers and sign-in providers
// offers to the web app's test fixtures, so the web app's tests render the
// forms that exist without importing the server: the engines, exactly as
// `GET /api/v1/engines` lists them, and the kinds of sign-in provider with
// their settings forms, as `GET /api/v1/sign-in-provider-kinds` lists them
// (less the address each would be given, which depends on what is saved).
// With `--check`, writes nothing and fails when a fixture is out of date.
// Run with `pnpm fixtures` and `pnpm fixtures:check`.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");

const { builtinEngines, createEngineRegistry } = await import(
  join(root, "apps/server/src/engines.ts")
);
const { listEngines } = await import(join(root, "apps/server/src/datasources/datasources.ts"));
const { builtinSignInProviders } = await import(join(root, "apps/server/src/identity/builtin.ts"));

const engines = listEngines({ engines: createEngineRegistry(builtinEngines()) });
const kinds = builtinSignInProviders()
  .filter((provider) => provider.shape === "redirect")
  .map((provider) => ({
    type: provider.type,
    displayName: provider.displayName,
    form: provider.form,
  }));

let failed = false;
for (const { file, value, what } of [
  { file: "apps/web/test/admin/engines.json", value: engines, what: "engines" },
  { file: "apps/web/test/admin/sign-in-kinds.json", value: kinds, what: "sign-in provider kinds" },
]) {
  const fixture = join(root, file);
  // Formatted as `pnpm format` would, so the written file passes `pnpm lint`
  // and the check compares like with like.
  const written = execFileSync(
    join(root, "node_modules/.bin/biome"),
    ["format", `--stdin-file-path=${relative(root, fixture)}`],
    { cwd: root, input: JSON.stringify(value), encoding: "utf8" },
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
        `${relative(root, fixture)} is not what the server's ${what} describe. Run \`pnpm fixtures\` and commit the result.`,
      );
      failed = true;
    } else {
      console.log(`${relative(root, fixture)} matches the server's ${value.length} ${what}.`);
    }
  } else if (current === written) {
    console.log(`${relative(root, fixture)} already matches the server's ${value.length} ${what}.`);
  } else {
    writeFileSync(fixture, written);
    console.log(`Wrote the server's ${value.length} ${what} to ${relative(root, fixture)}.`);
  }
}
if (failed) process.exit(1);
