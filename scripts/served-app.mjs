// Novi as it is served, for the scripts that check or measure it: running a
// command to its end, building the web app, starting the server on a data
// directory, and creating its administrator. Every process started here is
// stopped when the script that started it ends, however it ends
// (`stopWhenEnding`).
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WEB = join(ROOT, "apps/web");
export const SERVER = join(ROOT, "apps/server");

/** How long a command run to its end may take, in milliseconds. */
const STEP_TIMEOUT_MS = 10 * 60 * 1000;
/** How long the server, or a program served beside it, may take to start, in milliseconds. */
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

/**
 * Runs a command to its end, writing what it prints to `log` when given
 * one. Resolves with its exit code (1 when it ran past `STEP_TIMEOUT_MS`
 * and was stopped) and what it printed on standard output. `env` is added
 * to this process's; a program that opens an installation is `listed`
 * instead (`listedEnvironment`).
 */
export function run(command, args, { cwd, env, log, listed = false }) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd,
      env: listed ? listedEnvironment(env) : { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(child);
    const file = log ? createWriteStream(log) : null;
    let printed = "";
    child.stdout.on("data", (chunk) => {
      printed += chunk;
      file?.write(chunk);
    });
    child.stderr.on("data", (chunk) => file?.write(chunk));
    const late = setTimeout(() => {
      file?.write(`\nStopped: it ran for more than ${STEP_TIMEOUT_MS / 60000} minutes.\n`);
      child.kill();
    }, STEP_TIMEOUT_MS);
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(late);
      running.delete(child);
      const finish = () => done({ code: code ?? 1, printed });
      if (file) file.end(finish);
      else finish();
    });
  });
}

/** Builds the web app, its log in `out`; throws, saying where the log is, when it fails. */
export async function buildWebApp(out) {
  mkdirSync(out, { recursive: true });
  const log = join(out, "build.log");
  const built = await run("pnpm", ["build"], { cwd: ROOT, env: {}, log });
  if (built.code !== 0) {
    console.log(tail(log, 30));
    throw new Error(`The build failed. Its log is ${log}.`);
  }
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
export async function startServer({
  dataDir,
  log,
  port,
  env = {},
  program = "src/main.ts",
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
export async function setUp(base, token, administrator) {
  if (token === null) throw new Error("The server logged no setup link.");
  const response = await fetch(`${base}/api/v1/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, "X-Novi-Request": "1" },
    body: JSON.stringify({ token, ...administrator }),
  });
  if (!response.ok) throw new Error(`Setting up failed: ${response.status}`);
}

/** The last lines of a log, for saying why something failed. */
export function tail(path, count = 12) {
  try {
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    return lines
      .slice(-count)
      .map((line) => `      ${line}`)
      .join("\n");
  } catch {
    return "";
  }
}
