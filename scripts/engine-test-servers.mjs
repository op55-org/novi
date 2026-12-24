// The servers the tests of the engines run on, as one global setup of
// Vitest's: the configurations of the packages that run engines name this
// file, so none of them names an engine.
//
// An engine tested on a server of its own starts it in a file of its own,
// `scripts/<name>-test-server.mjs`: `setup(project)` provides the server's
// address to the tests, or why there is none, and `teardown()` stops what it
// started. It says there which tests it is started for: a package's, or those
// of one project of its Vitest configuration, which names this file too:
//
//   export const startedFor = ["packages/sql", "apps/server:engines"];

import { existsSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);

/** Whether `startedFor` is a list of packages that have tests, each with or without a project. */
const isList = (startedFor) =>
  Array.isArray(startedFor) &&
  startedFor.every((each) => existsSync(join(ROOT, each.split(":")[0], "vitest.config.ts")));

/**
 * Starts the servers the tests of `project` run on, one after another, and
 * returns what stops them. Refuses a server's file that does not say what it
 * is started for, and a project no server is started for: its tests would
 * be skipped for want of it.
 */
export default async function setup(project) {
  const home = relative(ROOT, project.config.root);
  // A package's own setup runs once for all its projects.
  const here = project.isRootProject() ? home : `${home}:${project.name}`;
  const started = [];
  const stop = async () => {
    for (const server of started.reverse()) await server.teardown();
  };
  const files = readdirSync(HERE).filter((name) => name.endsWith("-test-server.mjs"));
  try {
    for (const name of files.sort()) {
      // Each project has the script to itself, with the server it started for it.
      const own = `?project=${encodeURIComponent(project.name)}`;
      const server = await import(`${pathToFileURL(join(HERE, name)).href}${own}`);
      if (!isList(server.startedFor)) {
        throw new Error(
          `scripts/${name} must export startedFor, a list of the packages whose tests it is started for.`,
        );
      }
      if (!server.startedFor.includes(here)) continue;
      started.push(server);
      await server.setup(project);
    }
    if (started.length === 0) throw new Error(`No server is started for the tests of ${here}.`);
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
