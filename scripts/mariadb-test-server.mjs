// A real MariaDB server for the tests that run SQL on it (`startedFor`),
// started by engine-test-servers.mjs. It starts `mariadbd` from the
// installation in NOVI_TEST_MARIADB (or tmp/engines/mariadb of this
// checkout, or of the main checkout when this one is a worktree of it) on a
// port of its own, with a new data directory in the system's temporary
// folder and the time zone tables loaded, hands the tests an
// administrator's address, and stops it by its process id and deletes the
// directory when they end.
//
// An installation is a folder holding `bin/mariadbd` (or `sbin/mariadbd`),
// `mariadb-install-db` (in `scripts/` or `bin/`), `bin/mariadb`, and
// `bin/mariadb-tzinfo-to-sql`, as a MariaDB binary tarball or a Homebrew
// bottle unpacks. Without one, tests are given the reason instead and skip.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * Where the installation is looked for when NOVI_TEST_MARIADB is not set:
 * this checkout's scratch folder, which git ignores, then the main
 * checkout's when this one is a worktree of it, so one copy serves every
 * worktree.
 */
function defaultInstallation() {
  const own = join(ROOT, "tmp/engines/mariadb");
  if (existsSync(own)) return own;
  try {
    // The directory worktrees share is the main checkout's `.git`.
    const shared = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const main = join(dirname(shared), "tmp/engines/mariadb");
    if (existsSync(main)) return main;
  } catch {
    // Not a git checkout: only this folder is looked in.
  }
  return own;
}

/** The first of `paths` (relative to `base`) that exists, or null. */
function first(base, paths) {
  for (const path of paths) {
    const full = join(base, path);
    if (existsSync(full)) return full;
  }
  return null;
}

/** The programs of an installation, or null where one is missing. */
function programs(base) {
  const found = {
    server: first(base, ["bin/mariadbd", "sbin/mariadbd", "libexec/mariadbd"]),
    install: first(base, ["scripts/mariadb-install-db", "bin/mariadb-install-db"]),
    client: first(base, ["bin/mariadb"]),
    zones: first(base, ["bin/mariadb-tzinfo-to-sql"]),
  };
  return Object.values(found).every((path) => path !== null) ? found : null;
}

/**
 * The server's own zone: not UTC, so a statement whose answer depends on the
 * server's zone shows it. The driver sets every session to UTC.
 */
const SERVER_ZONE = "America/New_York";

/** The administrator the tests use; the server listens on the loopback address only. */
const ADMIN = { user: "novi_admin", password: "novi-admin-password" };

/** Where the zone tables are read from. */
const ZONEINFO = "/usr/share/zoneinfo";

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `program` with `args`, `input` on its standard input; rejects with its output when it fails. */
function runProgram(program, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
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
    if (typeof input === "string") child.stdin.end(input);
    else if (input !== undefined) input.pipe(child.stdin);
    else child.stdin.end();
  });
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
    return {
      args: [
        `--ssl-ca=${at("ca.pem")}`,
        `--ssl-cert=${at("server.pem")}`,
        `--ssl-key=${at("server.key")}`,
      ],
      ca: await readFile(at("ca.pem"), "utf8"),
    };
  } catch {
    return null;
  }
}

/** Starts a server; resolves to its address and a function that stops it. */
async function start(base, found) {
  // Its socket lies in it, whose path the system bounds at about 100 characters: a checkout's
  // own folder may be longer than that.
  const dir = await mkdtemp(join(tmpdir(), "novi-mariadb-"));
  const data = join(dir, "data");
  const port = await freePort();
  const tls = await certificates(dir);
  // Temporary tables of its own: servers started at once by other suites
  // would otherwise share the system's directory, and one removing its
  // files fails the other.
  const temporary = join(dir, "tmp");
  await mkdir(temporary);
  // A small log file: the default is 96 MB, of a disk the tests share.
  const common = [
    "--no-defaults",
    `--basedir=${base}`,
    `--datadir=${data}`,
    `--tmpdir=${temporary}`,
  ];
  await runProgram(found.install, [
    ...common,
    "--auth-root-authentication-method=normal",
    "--skip-test-db",
    "--innodb-log-file-size=8M",
  ]);
  const child = spawn(
    found.server,
    [
      ...common,
      `--port=${port}`,
      "--bind-address=127.0.0.1",
      `--socket=${join(dir, "sock")}`,
      `--pid-file=${join(dir, "pid")}`,
      `--log-error=${join(dir, "error.log")}`,
      "--innodb-log-file-size=8M",
      "--innodb-buffer-pool-size=256M",
      "--skip-name-resolve",
      "--max-connections=500",
      // Room for the 16 MB values the drivers' tests read.
      "--max-allowed-packet=64M",
      ...(tls?.args ?? []),
    ],
    { cwd: dir, stdio: "ignore", env: { ...process.env, TZ: SERVER_ZONE } },
  );
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  const stop = async () => {
    if (!exited && child.pid !== undefined) {
      process.kill(child.pid, "SIGTERM");
      for (let waited = 0; !exited && waited < 15_000; waited += 100) await sleep(100);
      if (!exited) process.kill(child.pid, "SIGKILL");
    }
    await rm(dir, { recursive: true, force: true });
  };
  // The installer's root signs in without a password from this machine, over TCP.
  const root = ["--no-defaults", "--protocol=TCP", "-h127.0.0.1", `-P${port}`, "-uroot"];
  for (let waited = 0; waited < 60_000; waited += 200) {
    if (exited) break;
    try {
      await runProgram(found.client, [...root, "-e", "SELECT 1"]);
      const zones = spawn(found.zones, [ZONEINFO], { stdio: ["ignore", "pipe", "ignore"] });
      await runProgram(found.client, [...root, "mysql"], zones.stdout);
      await runProgram(found.client, [
        ...root,
        "-e",
        `CREATE USER '${ADMIN.user}'@'127.0.0.1' IDENTIFIED BY '${ADMIN.password}';
         GRANT ALL PRIVILEGES ON *.* TO '${ADMIN.user}'@'127.0.0.1' WITH GRANT OPTION;`,
      ]);
      return {
        server: {
          host: "127.0.0.1",
          port,
          user: ADMIN.user,
          password: ADMIN.password,
          // The authority that signed the server's certificate; null without TLS.
          ca: tls?.ca ?? null,
        },
        stop,
      };
    } catch (error) {
      if (exited) break;
      if (!/Can't connect|Lost connection|Connection refused/i.test(String(error))) {
        await stop();
        throw error;
      }
    }
    await sleep(200);
  }
  await stop();
  throw new Error(`The MariaDB server at ${base} did not start.`);
}

let running;

/** The drivers' and the compiler's tests, and the server's that put engines side by side. */
export const startedFor = ["packages/sql", "packages/connectors", "apps/server:engines"];

/** Starts it, and provides `mariadb` to the tests. */
export async function setup(project) {
  const base = process.env.NOVI_TEST_MARIADB || defaultInstallation();
  const found = existsSync(base) ? programs(base) : null;
  if (found === null) {
    project.provide("mariadb", {
      server: null,
      reason: `MariaDB tests skipped: no MariaDB installation at ${base}. Unpack a MariaDB binary tarball (https://mariadb.org/download/) or a Homebrew bottle (brew fetch --force-bottle mariadb@10.6) there, or set NOVI_TEST_MARIADB to a folder holding bin/mariadbd; docs/running.md says how.`,
    });
    return;
  }
  running = await start(base, found);
  project.provide("mariadb", { server: running.server, reason: null });
}

export async function teardown() {
  await running?.stop();
  running = undefined;
}

// Run on its own (`node scripts/mariadb-test-server.mjs`), it starts a server,
// prints its address, and stops it on Ctrl-C: for trying statements by hand.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const provided = {};
  await setup({ provide: (key, value) => Object.assign(provided, { [key]: value }) });
  const { server, reason } = provided.mariadb;
  if (server === null) {
    console.error(reason);
    process.exit(1);
  }
  console.log(`mysql://${server.user}:${server.password}@${server.host}:${server.port}`);
  const end = () => teardown().then(() => process.exit(0));
  process.on("SIGINT", end);
  process.on("SIGTERM", end);
}
