// A real PostgreSQL server for the tests that run on one (`startedFor`),
// started by engine-test-servers.mjs. It makes a scratch cluster with
// `initdb` in a new folder under this checkout's `tmp/`, starts `postgres`
// on a free port of the loopback address, hands the tests an administrator's
// address, and when they end stops the server by its process id and deletes
// the folder.
//
// The programs are looked for in NOVI_TEST_POSTGRES (an installation, or its
// `bin` folder), else in Homebrew's postgresql@17 and postgresql@16, Debian's
// and Ubuntu's /usr/lib/postgresql/<version>/bin, and the folders on the path.
// Without them, tests are given the reason instead and skip. With
// NOVI_TEST_POSTGRES_URL set, nothing is started: the tests use that server.
//
// The server runs under a small watcher, a process of its own that stops it
// and deletes the folder when its standard input closes: when the tests end,
// and also when the process running them is killed, whose end of the pipe
// the system then closes. Each run has its own folder and port, so suites
// running at once, in this checkout or another, never share a server.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRATCH = join(ROOT, "tmp");
const PREFIX = "postgres-test-";

/**
 * The server's own zone: not UTC, so a statement whose answer depends on the
 * server's zone shows it. Novi sets the zone of every session it opens.
 */
const SERVER_ZONE = "America/New_York";

/** The administrator the tests use; the server listens on the loopback address only. */
const ADMIN = "novi_admin";

/** Locales tried in order: the one most installations use, then what every system has. */
const LOCALES = ["en_US.UTF-8", "C.UTF-8", "C"];

/** Folders that may hold `initdb` and `postgres`, in the order they are tried. */
function candidates() {
  const named = process.env.NOVI_TEST_POSTGRES;
  if (named) return [join(named, "bin"), named];
  const homebrew = [process.env.HOMEBREW_PREFIX, "/opt/homebrew", "/usr/local"].filter(Boolean);
  return [
    ...homebrew.flatMap((prefix) =>
      ["17", "16"].map((version) => join(prefix, `opt/postgresql@${version}/bin`)),
    ),
    ...["17", "16"].map((version) => `/usr/lib/postgresql/${version}/bin`),
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
  ];
}

/** The programs of the first folder that holds them all, and that folder, or null. */
function programs() {
  for (const folder of candidates()) {
    const found = {
      initdb: join(folder, "initdb"),
      server: join(folder, "postgres"),
    };
    if (Object.values(found).every((path) => existsSync(path))) return { ...found, folder };
  }
  return null;
}

/** A free TCP port on the loopback address. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

/** Runs `program` with `args`; rejects with its output when it fails. */
function runProgram(program, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve(output) : reject(new Error(`${program} failed: ${output}`)),
    );
  });
}

/** Whether a process with this id is alive. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Deletes the folders of earlier runs whose watcher is gone (a machine that
 * stopped mid-run): a folder whose watcher still runs belongs to a suite
 * running now, here or in another process, and is left alone.
 */
function removeAbandoned() {
  if (!existsSync(SCRATCH)) return;
  for (const name of readdirSync(SCRATCH)) {
    if (!name.startsWith(PREFIX)) continue;
    const folder = join(SCRATCH, name);
    let watcher = null;
    try {
      watcher = Number(readFileSync(join(folder, "watcher.pid"), "utf8"));
    } catch {
      // Not written yet: its run is starting now.
      continue;
    }
    if (Number.isInteger(watcher) && watcher > 0 && !alive(watcher)) {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}

/**
 * A certificate authority and a certificate for 127.0.0.1 it signed, made
 * with `openssl` in `dir`, so the server offers TLS that a client can
 * verify; null where `openssl` cannot make them (the server then offers
 * none).
 */
async function certificates(dir) {
  const at = (name) => join(dir, name);
  const subject = (name) => ["-subj", `/CN=${name}`];
  try {
    await writeFile(at("san.cnf"), "subjectAltName=IP:127.0.0.1,DNS:localhost\n");
    await runProgram("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-keyout",
      at("ca.key"),
      "-out",
      at("ca.pem"),
      ...subject("Novi test CA"),
    ]);
    await runProgram("openssl", [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      at("server.key"),
      "-out",
      at("server.csr"),
      ...subject("127.0.0.1"),
    ]);
    await runProgram("openssl", [
      "x509",
      "-req",
      "-days",
      "2",
      "-in",
      at("server.csr"),
      "-CA",
      at("ca.pem"),
      "-CAkey",
      at("ca.key"),
      "-CAcreateserial",
      "-extfile",
      at("san.cnf"),
      "-out",
      at("server.pem"),
    ]);
    // PostgreSQL refuses a key that others may read.
    await chmod(at("server.key"), 0o600);
    return {
      settings: ["ssl=on", `ssl_cert_file=${at("server.pem")}`, `ssl_key_file=${at("server.key")}`],
      ca: readFileSync(at("ca.pem"), "utf8"),
    };
  } catch {
    return null;
  }
}

/** Makes the cluster in `dir/data`, in the first locale this system has; returns that locale. */
async function makeCluster(initdb, dir, password) {
  await writeFile(join(dir, "password"), `${password}\n`, { mode: 0o600 });
  let failure = null;
  for (const locale of LOCALES) {
    try {
      await runProgram(initdb, [
        "-D",
        join(dir, "data"),
        "-U",
        ADMIN,
        `--pwfile=${join(dir, "password")}`,
        "--auth=scram-sha-256",
        "-E",
        "UTF8",
        `--locale=${locale}`,
        "--no-sync",
        "--no-instructions",
      ]);
      return locale;
    } catch (error) {
      failure = error;
      rmSync(join(dir, "data"), { recursive: true, force: true });
      if (!/locale|encoding/i.test(String(error))) break;
    }
  }
  throw failure;
}

/** How long the watcher waits for the server to start, and to stop. */
const START_MS = 60_000;
const STOP_MS = 15_000;

/**
 * Starts the watcher, which starts the server on `port`; resolves once the
 * server accepts connections, with the watcher, or rejects with what the
 * server said (`taken` when the port was) once the watcher has ended.
 */
function startWatched(dir, server, port, settings) {
  const child = spawn(
    process.execPath,
    [SCRIPT, "--watch", JSON.stringify({ dir, server, port, settings })],
    // Its own process group, so the terminal's Ctrl-C reaches the tests, not it: it stops
    // the server when the tests' end of its standard input closes, however they ended.
    { stdio: ["pipe", "pipe", "inherit"], detached: true },
  );
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("READY\n")) resolve(child);
    });
    child.on("error", reject);
    child.on("exit", () => {
      const failed = /FAILED (.*)\n/.exec(output)?.[1] ?? "its watcher ended";
      const error = new Error(`The PostgreSQL server did not start: ${failed}`);
      reject(Object.assign(error, { taken: /could not bind|in use/i.test(failed) }));
    });
  });
}

/** Starts a server; resolves to its address and a function that stops it. */
async function start(found) {
  await mkdir(SCRATCH, { recursive: true });
  removeAbandoned();
  const dir = await mkdtemp(join(SCRATCH, PREFIX));
  // Written now, so a run starting meanwhile knows the folder is taken; the watcher writes its own.
  await writeFile(join(dir, "watcher.pid"), String(process.pid));
  const password = randomBytes(18).toString("base64url");
  try {
    const [locale, tls] = await Promise.all([
      makeCluster(found.initdb, dir, password),
      certificates(dir),
    ]);
    const settings = [
      "listen_addresses=127.0.0.1",
      "unix_socket_directories=",
      "max_connections=300",
      `timezone=${SERVER_ZONE}`,
      // A scratch cluster: nothing written needs to survive a crash.
      "fsync=off",
      "synchronous_commit=off",
      "full_page_writes=off",
      "shared_buffers=32MB",
      ...(tls?.settings ?? []),
    ];
    // Another run may take the port between finding it and the server binding it: then another.
    for (let attempt = 1; ; attempt++) {
      const port = await freePort();
      try {
        const watcher = await startWatched(dir, found.server, port, settings);
        const version = execFileSync(found.server, ["--version"], { encoding: "utf8" }).trim();
        return {
          server: {
            url: `postgres://${ADMIN}:${password}@127.0.0.1:${port}/postgres`,
            host: "127.0.0.1",
            port,
            user: ADMIN,
            password,
            // The authority that signed the server's certificate; null without TLS.
            ca: tls?.ca ?? null,
            version,
            locale,
          },
          stop: () => stopWatched(watcher),
        };
      } catch (error) {
        if (!error.taken || attempt === 3) throw error;
      }
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Closes the watcher's input, so it stops the server and deletes the folder; resolves once it has. */
function stopWatched(watcher) {
  return new Promise((resolve) => {
    if (watcher.exitCode !== null || watcher.signalCode !== null) {
      resolve();
      return;
    }
    watcher.on("exit", () => resolve());
    watcher.stdin.end();
  });
}

/**
 * The watcher (`--watch <json>`): starts `postgres` in its folder and says
 * `READY` once it accepts connections. From then the folder is its own:
 * when its standard input closes, it stops the server (fast, then
 * immediate, then killed) and deletes the folder. A server that does not
 * start is stopped, `FAILED <why>` is said, and the folder is left to the
 * tests, which may try another port in it.
 */
async function watch({ dir, server, port, settings }) {
  const log = createWriteStream(join(dir, "server.log"), { flags: "a" });
  const child = spawn(
    server,
    ["-D", join(dir, "data"), "-p", String(port), ...settings.flatMap((s) => ["-c", s])],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let exited = false;
  const ended = new Promise((resolve) => child.on("exit", resolve));
  child.on("exit", () => {
    exited = true;
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const signal = async (name, waitMs) => {
    if (exited) return;
    try {
      process.kill(child.pid, name);
    } catch {
      return;
    }
    await Promise.race([ended, sleep(waitMs)]);
  };
  const halt = async () => {
    await signal("SIGINT", STOP_MS);
    await signal("SIGQUIT", 2_000);
    await signal("SIGKILL", 2_000);
    await new Promise((resolve) => log.end(resolve));
  };
  let ready = false;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await halt();
    // Before it was ready, the folder is the tests' (they may try another port in it), unless
    // they are gone.
    if (ready || process.stdin.readableEnded) rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  };
  const fail = async (why) => {
    if (stopping) return;
    stopping = true;
    process.stdout.write(`FAILED ${why.replace(/\s+/g, " ").trim()}\n`);
    await halt();
    process.exit(1);
  };
  let output = "";
  const read = (chunk) => {
    log.write(chunk);
    if (ready || stopping) return;
    output += chunk;
    if (/database system is ready to accept connections/.test(output)) {
      ready = true;
      void writeFile(join(dir, "watcher.pid"), String(process.pid)).then(() =>
        process.stdout.write("READY\n"),
      );
    } else if (/could not bind|FATAL/.test(output)) {
      void fail(output.split("\n").find((line) => /could not bind|FATAL/.test(line)) ?? output);
    }
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  child.on("exit", () => {
    if (!ready) void fail(`the server ended: ${output}`);
  });
  setTimeout(() => {
    if (!ready) void fail("the server did not start in time");
  }, START_MS).unref();
  // The tests' end, however they ended; and Ctrl-C or a stop aimed at the watcher itself.
  process.stdin.on("end", stop);
  process.stdin.on("close", stop);
  process.stdin.resume();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

let running;

const NO_PROGRAMS =
  "no initdb and postgres found. Install PostgreSQL 16 or 17 (brew install postgresql@17; apt install postgresql)";

/**
 * Starts a server of the caller's own, never the one
 * NOVI_TEST_POSTGRES_URL names, for a script that makes databases by names
 * of its own and leaves nothing: its address, and what stops it and
 * deletes it whole. Rejects, saying why, without PostgreSQL's programs.
 */
export async function ownServer() {
  const found = programs();
  if (found === null) {
    throw new Error(
      `There is ${NO_PROGRAMS}, or set NOVI_TEST_POSTGRES to its installation; docs/running.md says how.`,
    );
  }
  const { server, stop } = await start(found);
  return { url: server.url, stop };
}

/** The drivers' and the compiler's tests, and the server's of several servers and real sessions. */
export const startedFor = ["packages/sql", "packages/connectors", "apps/server"];

/** Starts it, and provides `postgres` to the tests. */
export async function setup(project) {
  const named = process.env.NOVI_TEST_POSTGRES_URL;
  const found = programs();
  if (named) {
    project.provide("postgres", {
      url: named,
      programs: found?.folder ?? null,
      ca: null,
      version: null,
      locale: null,
      reason: null,
    });
    return;
  }
  if (found === null) {
    project.provide("postgres", {
      url: null,
      programs: null,
      ca: null,
      version: null,
      locale: null,
      reason: `PostgreSQL server tests skipped: ${NO_PROGRAMS}, set NOVI_TEST_POSTGRES to its installation, or set NOVI_TEST_POSTGRES_URL to a server the tests may create databases on; docs/running.md says how.`,
    });
    return;
  }
  running = await start(found);
  const { url, ca, version, locale } = running.server;
  project.provide("postgres", {
    url,
    programs: found.folder,
    ca,
    version,
    locale,
    reason: null,
  });
}

export async function teardown() {
  await running?.stop();
  running = undefined;
}

if (process.argv[1] === SCRIPT && process.argv[2] === "--watch") {
  await watch(JSON.parse(process.argv[3]));
} else if (process.argv[1] === SCRIPT) {
  // Run on its own (`node scripts/postgres-test-server.mjs`), it starts a server, prints its
  // address, and stops it on Ctrl-C: for trying statements by hand.
  const provided = {};
  await setup({ provide: (key, value) => Object.assign(provided, { [key]: value }) });
  const { url, reason, version, locale } = provided.postgres;
  if (url === null) {
    console.error(reason);
    process.exit(1);
  }
  console.log(url);
  if (version) console.log(`${version}, locale ${locale}`);
  const end = () => teardown().then(() => process.exit(0));
  process.on("SIGINT", end);
  process.on("SIGTERM", end);
}
