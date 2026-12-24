// A real InfluxDB 3 Core server for the tests that run statements on it, a
// global setup of the suites `startedFor` names (engine-test-servers.mjs).
// It starts `influxdb3 serve` from the binary in NOVI_TEST_INFLUXDB (or
// tmp/engines/influxdb3 of this checkout, or of the main checkout when this
// one is a worktree of it) on a port of its own between 8191 and 8199, with
// its data in a folder under this checkout's `tmp/` and an admin token made
// for the run, hands the tests its address and token, and stops it by its
// process id and deletes the folder when they end.
//
// Without the binary, tests are given the reason instead and skip.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The ports the tests' servers may take; each run takes the first that is free. */
const PORTS = [8191, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199];

/**
 * Where the binary is looked for when NOVI_TEST_INFLUXDB is not set: this
 * checkout's scratch folder, which git ignores, then the main checkout's
 * when this one is a worktree of it, so one download serves every worktree.
 * The binary sits beside the `python` folder it was unpacked with.
 */
function defaultBinary() {
  const own = join(ROOT, "tmp/engines/influxdb3/influxdb3");
  if (existsSync(own)) return own;
  try {
    // The directory worktrees share is the main checkout's `.git`.
    const shared = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    const main = join(dirname(shared), "tmp/engines/influxdb3/influxdb3");
    if (existsSync(main)) return main;
  } catch {
    // Not a git checkout: only this folder is looked in.
  }
  return own;
}

/** Whether a TCP port on the loopback address is free. */
function free(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Starts a server, with `extra` arguments to `influxdb3 serve`; resolves to
 * its URL, its admin token, and a function that stops it.
 */
async function start(binary, extra = []) {
  await mkdir(join(ROOT, "tmp"), { recursive: true });
  const dir = await mkdtemp(join(ROOT, "tmp/influxdb-test-"));
  const token = `apiv3_${randomBytes(32).toString("base64url")}`;
  const tokenFile = join(dir, "admin-token.json");
  await writeFile(tokenFile, JSON.stringify({ token, name: "_admin" }));
  await chmod(tokenFile, 0o600);
  const log = openSync(join(dir, "server.log"), "a");
  for (const port of PORTS) {
    if (!(await free(port))) continue;
    const child = spawn(
      binary,
      [
        "serve",
        "--node-id",
        "novi-test",
        "--object-store",
        "file",
        "--data-dir",
        join(dir, "data"),
        "--http-bind",
        `127.0.0.1:${port}`,
        "--admin-token-file",
        tokenFile,
        "--disable-telemetry-upload",
        "--log-filter",
        "warn",
        // Writes are answered once in the write-ahead log: soon, so tables load fast.
        "--wal-flush-interval",
        "10ms",
        ...extra,
      ],
      // A zone other than UTC, so a statement whose answer depends on the server's zone shows it.
      { cwd: dir, stdio: ["ignore", log, log], env: { ...process.env, TZ: "America/New_York" } },
    );
    let exited = false;
    child.on("exit", () => {
      exited = true;
    });
    const url = `http://127.0.0.1:${port}`;
    const stop = async () => {
      if (!exited && child.pid !== undefined) {
        process.kill(child.pid, "SIGTERM");
        for (let waited = 0; !exited && waited < 15_000; waited += 100) await sleep(100);
        if (!exited) process.kill(child.pid, "SIGKILL");
      }
      closeSync(log);
      await rm(dir, { recursive: true, force: true });
    };
    for (let waited = 0; waited < 60_000 && !exited; waited += 200) {
      try {
        const response = await fetch(`${url}/health`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (response.ok) return { url, token, stop };
      } catch {
        // Not listening yet.
      }
      await sleep(200);
    }
    // Another process may have taken the port first: try the next one.
    if (exited) continue;
    // Still starting after a minute: give up on it.
    await stop();
    throw new Error(`The InfluxDB server at ${binary} did not start.`);
  }
  closeSync(log);
  await rm(dir, { recursive: true, force: true });
  throw new Error(`No port from ${PORTS[0]} to ${PORTS.at(-1)} was free for InfluxDB's tests.`);
}

let running;

/** The drivers' and the compiler's tests, and the server's of an agent's question in InfluxQL. */
export const startedFor = ["packages/sql", "packages/connectors", "apps/server"];

/**
 * Starts a server with `extra` arguments to `influxdb3 serve` and provides
 * its address and token to the tests as `key`; where the binary is not
 * here, provides why. Resolves to the server started, for its teardown.
 */
export async function provideServer(project, key, extra = []) {
  const binary = process.env.NOVI_TEST_INFLUXDB || defaultBinary();
  if (!existsSync(binary)) {
    project.provide(key, {
      url: null,
      token: null,
      reason: `InfluxDB tests skipped: no binary at ${binary}. Unpack InfluxDB 3 Core (https://docs.influxdata.com/influxdb3/core/install/) so its influxdb3 binary is there, or set NOVI_TEST_INFLUXDB to its path; docs/running.md says how.`,
    });
    return undefined;
  }
  const started = await start(binary, extra);
  project.provide(key, { url: started.url, token: started.token, reason: null });
  return started;
}

/** Vitest's global setup: provides `influxdb` to the tests. */
export async function setup(project) {
  running = await provideServer(project, "influxdb");
}

export async function teardown() {
  await running?.stop();
  running = undefined;
}

// Run on its own (`node scripts/influxdb-test-server.mjs`), it starts a
// server, prints its address and token, and stops it on Ctrl-C: for trying
// statements by hand.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const provided = {};
  await setup({ provide: (key, value) => Object.assign(provided, { [key]: value }) });
  const { url, token, reason } = provided.influxdb;
  if (url === null) {
    console.error(reason);
    process.exit(1);
  }
  console.log(`${url} ${token}`);
  const end = () => teardown().then(() => process.exit(0));
  process.on("SIGINT", end);
  process.on("SIGTERM", end);
}
