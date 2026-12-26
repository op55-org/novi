#!/usr/bin/env node
// Writes what a server with the built-in drivers and sign-in providers
// offers to the test fixtures of what cannot import the server. The web
// app's tests render the forms that exist: the engines, exactly as
// `GET /api/v1/engines` lists them, and the kinds of sign-in provider with
// their settings forms, as `GET /api/v1/sign-in-provider-kinds` lists them
// (with what each registers at the address a first provider of it is given,
// on a site at https://novi.example.com), and the settings that say whose
// subjects its people's identities are, which a fake keeps as the server
// does.
// The compiler's and the drivers' tests hold the engines they run on to the
// engines the server registers: each engine's driver, dialect, the
// languages its questions are written in, with their lexical rules, and
// how its dialect reads the date-and-time types its driver reports.
// With `--check`, writes nothing and fails when a fixture is out of date.
// Run with `pnpm fixtures` and `pnpm fixtures:check`.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { uploadRequests } from "./upload-fixtures.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");

const { builtinEngines, createEngineRegistry, engineLanguages } = await import(
  join(root, "apps/server/src/engines.ts")
);
const { listEngines } = await import(join(root, "apps/server/src/datasources/datasources.ts"));
const { builtinSignInProviders } = await import(join(root, "apps/server/src/identity/builtin.ts"));

const registry = createEngineRegistry(builtinEngines());
const engines = listEngines({ engines: registry });
// Each registered engine as the tests of what it is made of read it.
const registered = registry.list().map((engine) => ({
  id: engine.driver.id,
  dialect: engine.dialect?.id ?? null,
  synced: engine.synced !== undefined,
  languages: engineLanguages(engine).map((language) => ({
    id: language.id,
    syntax: language.syntax,
  })),
  // How the dialect reads each date-and-time type its driver reports (`Dialect.nativeTimes`).
  nativeTimes: (engine.dialect?.nativeTimes ?? []).map((type) => ({
    pattern: type.pattern.source,
    flags: type.pattern.flags,
    time: type.time,
  })),
}));
const kinds = builtinSignInProviders()
  .filter((provider) => provider.shape !== "password")
  .map((provider) => ({
    type: provider.type,
    displayName: provider.displayName,
    shape: provider.shape,
    ...(provider.shape === "credentials" ? { prompt: { name: provider.nameLabel } } : {}),
    form: provider.form,
    registration:
      provider.registration?.({
        callback: `https://novi.example.com/auth/${provider.type}/callback`,
        metadata: `https://novi.example.com/auth/${provider.type}/metadata`,
      }) ?? [],
    identifies: provider.identifies,
    resetOn: provider.resetOn ?? [],
  }));

let failed = false;
const { uploads, reviews } = await uploadRequests(root);
for (const { file, value, what } of [
  {
    file: "apps/web/test/upload-requests.json",
    value: uploads,
    what: "upload requests",
  },
  {
    file: "apps/web/test/public-review-requests.json",
    value: reviews,
    what: "publication reviews",
  },
  { file: "apps/web/test/admin/engines.json", value: engines, what: "engines" },
  { file: "apps/web/test/admin/sign-in-kinds.json", value: kinds, what: "sign-in provider kinds" },
  { file: "packages/sql/test/engines/registered.json", value: registered, what: "engines" },
  { file: "packages/connectors/test/support/registered.json", value: registered, what: "engines" },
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
