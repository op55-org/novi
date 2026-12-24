// The servers the tests of the engines run on, as Vitest's global setups:
// the configurations of the packages that run engines ask for a suite's
// here, so none of them names an engine.
//
// An engine tested on a server of its own starts it in a file of its own,
// `scripts/<name>-test-server.mjs`: a global setup that provides the
// server's address to the tests, or why there is none, and stops what it
// started. It says there which suites it is started for:
//
//   export const startedFor = ["packages/sql", "packages/connectors"];

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The suites a server can be started for. `apps/server` is every test of
 * the server; `apps/server:engines` only the files its configuration keeps
 * apart, which put several engines side by side.
 */
const SUITES = ["packages/sql", "packages/connectors", "apps/server", "apps/server:engines"];

/**
 * The global setups of the servers started for a suite, as paths. Refuses
 * a server's file that does not say what it is started for, or names no
 * suite there is: its engine's tests would be skipped for want of it.
 */
export async function testServers(suite) {
  if (!SUITES.includes(suite)) throw new Error(`There is no suite ${suite}.`);
  const files = readdirSync(HERE)
    .filter((name) => name.endsWith("-test-server.mjs"))
    .sort();
  const started = [];
  for (const name of files) {
    const path = join(HERE, name);
    const { startedFor } = await import(pathToFileURL(path).href);
    if (!Array.isArray(startedFor) || startedFor.some((each) => !SUITES.includes(each))) {
      throw new Error(
        `scripts/${name} must export startedFor, a list of the suites its server is started for: ${SUITES.join(", ")}.`,
      );
    }
    if (startedFor.includes(suite)) started.push(path);
  }
  return started;
}
