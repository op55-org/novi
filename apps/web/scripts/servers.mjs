// Novi's server as the walkthroughs and the measuring run it: started on a
// data directory with the settings one needs, set up, and stopped. The
// runner (scripts/walkthroughs.mjs) starts one for all of them; a
// walkthrough that needs Novi started its own way imports this and starts
// its own. Whoever starts one says how it ends: `stopWhenEnding`, or an
// ending of its own.

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER = resolve(fileURLToPath(import.meta.url), "../../../server");

/**
 * The program that is the server, from `SERVER`: its source, or what the
 * environment names, for a run on what the image ships (`--shipped` of
 * scripts/walkthroughs.mjs). Read at each start: the runner sets it for
 * itself and for the walkthroughs it runs.
 */
export const serverProgram = () => process.env.NOVI_WALKTHROUGH_PROGRAM || "src/main.ts";

/** The administrator `setUp` creates. */
export const ADMIN = { email: "ada@example.com", password: "walkthrough-admin", name: "Ada Admin" };

/** How long the server, or a program a walkthrough serves, may take to start, in milliseconds. */
export const START_TIMEOUT_MS = 60 * 1000;

/** Children this process started and has not seen end, to stop when it ends. */
export const running = new Set();

/** Stops every child still running. */
export function stopAll() {
  for (const child of running) child.kill();
}

/** Stops every child still running; resolves once they have ended. */
export async function endAll() {
  stopAll();
  while (running.size > 0) await new Promise((done) => setTimeout(done, 50));
}

/** What a server started here may know of this process's environment: where things are, and its language. */
const PASSED_ON = [
  ...["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "SystemRoot"],
  ...["LANG", "LC_ALL", "LC_CTYPE", "TZ"],
];

/**
 * The environment of a program that opens an installation: `env` and
 * `PASSED_ON`, nothing else. A database, a key, or credentials named where
 * the script was started belong to another installation, which a script
 * that makes its own must neither open nor change.
 */
export function listedEnvironment(env = {}) {
  const passed = PASSED_ON.flatMap((name) =>
    process.env[name] === undefined ? [] : [[name, process.env[name]]],
  );
  return { ...Object.fromEntries(passed), ...env };
}

/** Stops every child when this process is asked to stop. */
export function stopWhenEnding() {
  process.on("SIGINT", () => {
    stopAll();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    stopAll();
    process.exit(143);
  });
}

/** A port nothing listens on at the moment of asking. */
export function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

/**
 * Starts the server on `dataDir`, listening on `port`, in an environment of
 * `env` and little else (`listedEnvironment`), so it is never another
 * installation. Resolves once it listens, with its address, the token of
 * its setup link (null once an administrator exists), its process, and a
 * way to stop it. `program` is what runs, with `nodeArgs` before it, for a
 * server that measures itself; `ipc` opens a channel to it.
 */
export async function startNovi({
  dataDir,
  log,
  port,
  env = {},
  program = serverProgram(),
  nodeArgs = [],
  ipc = false,
}) {
  const base = `http://localhost:${port}`;
  const child = spawn(process.execPath, [...nodeArgs, program], {
    cwd: SERVER,
    env: listedEnvironment({
      NOVI_DATA_DIR: dataDir,
      NOVI_PORT: String(port),
      NOVI_SITE_URL: base,
      ...env,
    }),
    stdio: ["ignore", "pipe", "pipe", ...(ipc ? ["ipc"] : [])],
  });
  running.add(child);
  const file = createWriteStream(log, { flags: "a" });
  child.stderr.pipe(file, { end: false });
  const stopped = new Promise((done) => {
    child.on("close", () => {
      running.delete(child);
      file.end(done);
    });
  });
  const stop = () => {
    child.kill();
    return stopped;
  };

  let token = null;
  let pending = "";
  const listening = new Promise((done, fail) => {
    const late = setTimeout(
      () => fail(new Error(`The server did not start within a minute. Its log is ${log}.`)),
      START_TIMEOUT_MS,
    );
    child.on("close", () => {
      clearTimeout(late);
      fail(new Error(`The server stopped while starting. Its log is ${log}.`));
    });
    child.stdout.on("data", (chunk) => {
      file.write(chunk);
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const entry = parsed(line);
        if (typeof entry?.setupUrl === "string") {
          token = new URL(entry.setupUrl).hash.replace(/^#token=/, "");
        }
        if (typeof entry?.msg === "string" && entry.msg.startsWith("Novi is listening")) {
          clearTimeout(late);
          done();
        }
      }
    });
  });
  try {
    await listening;
  } catch (error) {
    await stop();
    throw error;
  }
  return { base, token, child, stop };
}

function parsed(line) {
  try {
    const value = JSON.parse(line);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** Creates the first administrator, `{ email, password, name }`, through the API. */
export async function setUpAs(base, token, administrator) {
  if (token === null) throw new Error("The server logged no setup link.");
  const response = await fetch(`${base}/api/v1/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, "X-Novi-Request": "1" },
    body: JSON.stringify({ token, ...administrator }),
  });
  if (!response.ok) throw new Error(`Setting up failed: ${response.status}`);
}

/**
 * Starts the server on a data directory, with the settings `env` names
 * beside the usual ones and nothing else of this process's environment.
 * Resolves once it listens, with its address, the token of its setup link
 * (null once that directory is set up), and a way to stop it.
 */
export async function startServer(dataDir, log, env = {}) {
  const port = Number(env.NOVI_PORT ?? process.env.NOVI_WALKTHROUGH_PORT) || (await freePort());
  return startNovi({
    dataDir,
    log,
    port,
    env: {
      // The street map walkthrough's tile stand-in takes the first free port from 3186 to 3189.
      NOVI_BASE_MAP_LOOPBACK_HTTP: [3186, 3187, 3188, 3189]
        .flatMap((tiles) => [`127.0.0.1:${tiles}`, `localhost:${tiles}`])
        .join(","),
      // The sign-in walkthrough's test provider listens on a loopback address over plain http.
      NOVI_SIGN_IN_LOOPBACK_HTTP: "true",
      // So do the synced-source walkthroughs' stand-ins (Azure DevOps, DynamoDB), on ports from 3241 to 3249.
      NOVI_SYNC_LOOPBACK_HTTP: Array.from(
        { length: 9 },
        (_, index) => `127.0.0.1:${3241 + index}`,
      ).join(","),
      ...env,
    },
  });
}

/** Creates the administrator through the API, where no walkthrough does it through the page. */
export const setUp = (base, token) => setUpAs(base, token, ADMIN);
