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

/** Whether a Vitest configuration, or one project of it, starts its servers with this file. */
const startsServers = (config) =>
  [config?.test?.globalSetup ?? []]
    .flat()
    .some((file) => file.endsWith("/engine-test-servers.mjs"));

/**
 * The tests servers are started for, as `startedFor` names them: each
 * package whose Vitest configuration names this file (`packages/sql`), and
 * each project of one that does (`apps/server:engines`).
 */
async function served() {
  const found = [];
  for (const kind of ["packages", "apps"]) {
    for (const name of readdirSync(join(ROOT, kind)).sort()) {
      const path = join(ROOT, kind, name, "vitest.config.ts");
      if (!existsSync(path)) continue;
      const { default: config } = await import(pathToFileURL(path).href);
      if (startsServers(config)) found.push(`${kind}/${name}`);
      for (const project of config.test?.projects ?? []) {
        if (startsServers(project)) found.push(`${kind}/${name}:${project.test.name}`);
      }
    }
  }
  return found;
}

/**
 * Refuses a server's file whose `startedFor` would start it for nothing: no
 * list, an empty one, or a name that is not one of the tests servers are
 * started for, which would leave the tests meant without theirs.
 */
export async function checkStartedFor(file, startedFor) {
  const known = await served();
  const wrong = Array.isArray(startedFor)
    ? startedFor.length === 0
      ? "names no tests"
      : startedFor
          .filter((each) => !known.includes(each))
          .map((each) => `names "${each}", which starts no servers`)
          .join(" and ")
    : "is no list";
  if (wrong !== "") {
    throw new Error(
      `scripts/${file} says which tests its server is started for (startedFor), and that ${wrong}. Name one or more of ${known.join(", ")}.`,
    );
  }
}

/** The projects whose servers were started: one that extends its package's setup names this file twice. */
const ready = new WeakSet();

/**
 * Starts the servers the tests of `project` run on, one after another, and
 * returns what stops them. Refuses a server's file that does not say what it
 * is started for, and a project no server is started for: its tests would
 * be skipped for want of it.
 */
export default async function setup(project) {
  if (ready.has(project)) return;
  ready.add(project);
  const home = relative(ROOT, project.config.root);
  const known = await served();
  // Named with its package in a run of every package (`pnpm test`): `@novi/server (engines)`.
  const own = `${home}:${/\((.+)\)$/.exec(project.name)?.[1] ?? project.name}`;
  // In a package's own run, its setup runs once for all its projects, beside one's own. In a
  // run of every package there is no setup but each project's.
  const alone = project.vitest.config.root === project.config.root;
  const names = known.includes(own) ? (alone ? [own] : [home, own]) : [home];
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
      await checkStartedFor(name, server.startedFor);
      if (!server.startedFor.some((name) => names.includes(name))) continue;
      started.push(server);
      await server.setup(project);
    }
    if (started.length === 0)
      throw new Error(`No server is started for the tests of ${names.join(" and ")}.`);
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
