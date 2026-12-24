// A real ClickHouse server for the tests that run SQL on it, a global setup
// of the suites `startedFor` names (engine-test-servers.mjs). It starts
// `clickhouse server` from the binary in NOVI_TEST_CLICKHOUSE (or
// tmp/engines/clickhouse of this checkout, or of the main checkout when this
// one is a worktree of it) on ports of its own, with its data and
// configuration in a temporary directory, hands the tests its address, and
// stops it by its process id and deletes the directory when they end.
//
// Without the binary, tests are given the reason instead and skip.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where the binary is looked for when NOVI_TEST_CLICKHOUSE is not set: this
 * checkout's scratch folder, which git ignores, then the main checkout's
 * when this one is a worktree of it, so one download serves every worktree.
 */
function defaultBinary() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const own = join(root, "tmp/engines/clickhouse");
  if (existsSync(own)) return own;
  try {
    // The directory worktrees share is the main checkout's `.git`.
    const shared = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const main = join(dirname(shared), "tmp/engines/clickhouse");
    if (existsSync(main)) return main;
  } catch {
    // Not a git checkout: only this folder is looked in.
  }
  return own;
}

/**
 * The server's own zone: not UTC, so a statement whose answer depends on the
 * server's zone shows it.
 */
const SERVER_ZONE = "America/New_York";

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

/** Starts a server; resolves to its URL and a function that stops it. */
async function start(binary) {
  const dir = await mkdtemp(join(tmpdir(), "novi-clickhouse-"));
  const [http, tcp] = [await freePort(), await freePort()];
  await writeFile(
    join(dir, "config.xml"),
    `<clickhouse>
  <logger><level>warning</level><console>0</console><log>${dir}/log/server.log</log><errorlog>${dir}/log/error.log</errorlog><size>10M</size><count>1</count></logger>
  <http_port>${http}</http_port>
  <tcp_port>${tcp}</tcp_port>
  <listen_host>127.0.0.1</listen_host>
  <path>${dir}/data/</path>
  <tmp_path>${dir}/tmp/</tmp_path>
  <user_files_path>${dir}/user_files/</user_files_path>
  <format_schema_path>${dir}/format_schemas/</format_schema_path>
  <mark_cache_size>268435456</mark_cache_size>
  <max_server_memory_usage_to_ram_ratio>0.5</max_server_memory_usage_to_ram_ratio>
  <user_directories>
    <users_xml><path>${dir}/users.xml</path></users_xml>
    <local_directory><path>${dir}/access/</path></local_directory>
  </user_directories>
  <query_log><database>system</database><table>query_log</table><flush_interval_milliseconds>500</flush_interval_milliseconds></query_log>
  <timezone>${SERVER_ZONE}</timezone>
</clickhouse>
`,
  );
  await writeFile(
    join(dir, "users.xml"),
    `<clickhouse>
  <profiles><default><max_threads>4</max_threads></default></profiles>
  <users>
    <default>
      <password></password>
      <networks><ip>127.0.0.1</ip></networks>
      <profile>default</profile>
      <quota>default</quota>
      <access_management>1</access_management>
    </default>
  </users>
  <quotas><default/></quotas>
</clickhouse>
`,
  );
  const child = spawn(binary, ["server", `--config-file=${join(dir, "config.xml")}`], {
    cwd: dir,
    stdio: "ignore",
  });
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  const url = `http://127.0.0.1:${http}`;
  const stop = async () => {
    if (!exited && child.pid !== undefined) {
      process.kill(child.pid, "SIGTERM");
      for (let waited = 0; !exited && waited < 15_000; waited += 100) await sleep(100);
      if (!exited) process.kill(child.pid, "SIGKILL");
    }
    await rm(dir, { recursive: true, force: true });
  };
  for (let waited = 0; waited < 60_000; waited += 200) {
    if (exited) break;
    try {
      const response = await fetch(`${url}/ping`);
      if (response.ok) return { url, stop };
    } catch {
      // Not listening yet.
    }
    await sleep(200);
  }
  await stop();
  throw new Error(`The ClickHouse server at ${binary} did not start.`);
}

let running;

/** The drivers' and the compiler's tests, and the server's that put engines side by side. */
export const startedFor = ["packages/sql", "packages/connectors", "apps/server:engines"];

/** Vitest's global setup: provides `clickhouse` to the tests. */
export async function setup(project) {
  const binary = process.env.NOVI_TEST_CLICKHOUSE || defaultBinary();
  if (!existsSync(binary)) {
    project.provide("clickhouse", {
      url: null,
      reason: `ClickHouse tests skipped: no binary at ${binary}. Download the single-file ClickHouse binary (https://clickhouse.com/docs/install) and set NOVI_TEST_CLICKHOUSE to its path.`,
    });
    return;
  }
  running = await start(binary);
  project.provide("clickhouse", { url: running.url, reason: null });
}

export async function teardown() {
  await running?.stop();
  running = undefined;
}
