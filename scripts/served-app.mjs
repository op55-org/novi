// Novi as it is served, for the scripts that check or measure it: running a
// command to its end and building the web app. The server itself is
// started, set up, and stopped by apps/web/scripts/servers.mjs, which the
// walkthroughs use too.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listedEnvironment, running } from "../apps/web/scripts/servers.mjs";

export {
  endAll,
  freePort,
  running,
  SERVER,
  setUpAs as setUp,
  startNovi as startServer,
} from "../apps/web/scripts/servers.mjs";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WEB = join(ROOT, "apps/web");

/** How long a command run to its end may take, in milliseconds. */
const STEP_TIMEOUT_MS = 10 * 60 * 1000;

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
export const buildWebApp = (out) => built("build", out);

/** The program of the folder the image ships, where `buildShipped` puts it. */
export const SHIPPED = join(ROOT, "dist/server/main.js");

/** Builds the folder the image ships (`build-server.mjs`) from the web app built before, as `buildWebApp` does. */
export const buildShipped = (out) => built("build:server", out);

/** Runs a building script of the workspace. */
async function built(script, out) {
  mkdirSync(out, { recursive: true });
  const log = join(out, `${script.replace(":", "-")}.log`);
  const { code } = await run("pnpm", [script], { cwd: ROOT, env: {}, log });
  if (code !== 0) {
    console.log(tail(log, 30));
    throw new Error(`The build failed. Its log is ${log}.`);
  }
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
