#!/usr/bin/env node
// How much memory a server in embedded mode needs: one real server on an
// empty data directory, with the sample data every new installation has,
// put to the use a trial makes of it. It prints the resident memory of the
// server's process and of its engine hosts (`docs/running.md`, "Engine
// hosts") in each phase, for the figure the guide gives.
//
//   node scripts/embedded-memory.mjs [--idle <s>] [--use <s>] [--people <n>] [--file-mb <n>]
//
//   --idle <s>      how long each idle phase lasts (default 60)
//   --use <s>       how long people ask questions (default 60)
//   --people <n>    how many ask at once, each the next as soon as one is answered (default 4)
//   --file-mb <n>   the size of the file uploaded (default 50)
//
// | Phase    | From, to |
// | -------- | -------- |
// | starting | The process starts; the sample's tables are read. |
// | idle     | Nobody asks anything. |
// | in use   | `--people` people run questions on the sample's orders, none answered from a cache. |
// | a file   | A CSV file is uploaded and read into a table, and a question asked of it. |
// | after    | Nobody asks anything: what is kept. Engine hosts end after 30 seconds unused. |
//
// Resident memory is what `ps` says, read five times a second. The system
// decides how much of it a process keeps, so a figure holds for the system
// it was taken on: take the guide's on Linux, where a container's limit
// counts it. The server listens on a free port of the loopback address, and
// its folder in `tmp/` is removed.

import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { arch, platform, release, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { UPLOAD_PART_BYTES } from "../packages/core/src/index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "apps/server");
const SCRATCH = join(ROOT, "tmp/embedded-memory");
const SAMPLE_MS = 200;

const { values: options } = parseArgs({
  options: {
    idle: { type: "string", default: "60" },
    use: { type: "string", default: "60" },
    people: { type: "string", default: "4" },
    "file-mb": { type: "string", default: "50" },
  },
});
const [idleSeconds, useSeconds, people, fileMb] = [
  options.idle,
  options.use,
  options.people,
  options["file-mb"],
].map((text) => {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) throw new Error(`Not a whole number: ${text}`);
  return value;
});

const run = promisify(execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

/** Asks `ask` until it answers something, for at most `ms`. */
async function until(what, ms, ask) {
  const end = Date.now() + ms;
  for (;;) {
    const answer = await ask();
    if (answer) return answer;
    if (Date.now() > end) throw new Error(`${what} took longer than ${ms / 1000} seconds.`);
    await sleep(100);
  }
}

/** Resident megabytes of the process `pid`, and of everything it started, directly or not. */
async function resident(pid) {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss="], { maxBuffer: 16 * 1024 * 1024 });
  const children = new Map();
  let server = 0;
  for (const line of stdout.trim().split("\n")) {
    const [id, parent, kilobytes] = line.trim().split(/\s+/).map(Number);
    if (id === pid) server = kilobytes / 1024;
    const list = children.get(parent) ?? [];
    list.push({ id, mb: kilobytes / 1024 });
    children.set(parent, list);
  }
  let hosts = 0;
  const next = [pid];
  while (next.length > 0) {
    for (const child of children.get(next.pop()) ?? []) {
      // `ps` is a child of this script, not of the server, so it is not counted.
      hosts += child.mb;
      next.push(child.id);
    }
  }
  return { server, hosts, all: server + hosts };
}

mkdirSync(SCRATCH, { recursive: true });
const folder = mkdtempSync(join(SCRATCH, "run-"));
const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const samples = [];
let phase = "starting";
let output = "";
let sampling = true;

const child = spawn(process.execPath, [join(SERVER, "src/main.ts")], {
  cwd: SERVER,
  env: {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("NOVI_")),
    ),
    NOVI_HOST: "127.0.0.1",
    NOVI_PORT: String(port),
    NOVI_SITE_URL: origin,
    NOVI_DATA_DIR: join(folder, "data"),
    NOVI_LOG_LEVEL: "info",
    NOVI_STOP_NOT_READY_SECONDS: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const ended = new Promise((done) => child.on("exit", done));
for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", (chunk) => {
    output += chunk;
  });
}
process.on("SIGINT", () => {
  child.kill("SIGKILL");
  rmSync(folder, { recursive: true, force: true });
  process.exit(130);
});

const sampler = (async () => {
  while (sampling) {
    const at = phase;
    const read = await resident(child.pid);
    if (read.server > 0) samples.push({ phase: at, ...read });
    await sleep(SAMPLE_MS);
  }
})();

let cookie = "";
/** Sends a request as the administrator; answers its body, or throws what it says. */
async function request(method, path, body) {
  const binary = Buffer.isBuffer(body);
  const response = await fetch(`${origin}/api/v1${path}`, {
    method,
    headers: {
      origin,
      "x-novi-request": "1",
      "content-type": binary ? "application/octet-stream" : "application/json",
      cookie,
    },
    ...(body === undefined ? {} : { body: binary ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  const set = response.headers.getSetCookie();
  if (set.length > 0) cookie = set.map((each) => each.split(";")[0]).join("; ");
  return text;
}
const json = async (...args) => JSON.parse(await request(...args));

/** Runs a query and throws unless it is answered. */
async function answered(query) {
  const body = await request("POST", "/queries/run", { query, fresh: true });
  const events = body
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
  const failed = events.find((event) => event.type === "error");
  if (failed) throw new Error(`A question failed: ${failed.error.message}`);
  if (!events.some((event) => event.type === "result")) {
    throw new Error("A question had no result.");
  }
}

/** The questions a trial asks of the sample: grouped, over time, through a key, and rows. */
function questions(datasourceId) {
  const native = (text) => ({
    type: "native",
    version: 1,
    language: "sql",
    datasourceId,
    text,
    tags: [],
  });
  return [
    native("SELECT status, count(*) AS orders, sum(total) AS total FROM orders GROUP BY status"),
    native("SELECT substr(created_at, 1, 7) AS month, count(*) AS n FROM orders GROUP BY 1"),
    native(
      "SELECT c.country, count(*) AS n FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY 1",
    ),
    native("SELECT * FROM orders LIMIT 10000"),
  ];
}

const middle = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const cell = (value) => String(Math.round(value)).padStart(7);

let failure = null;
try {
  await until("Starting", 120_000, () => {
    if (child.exitCode !== null) throw new Error(`The server ended:\n${output}`);
    return output.includes("Novi is listening on");
  });
  const token = /setup#token=([A-Za-z0-9_-]+)/.exec(output)?.[1];
  if (!token) throw new Error("The server printed no setup link.");
  await request("POST", "/setup", {
    token,
    email: "ada@example.com",
    name: "Ada",
    password: "embedded-memory-admin",
  });
  const sample = await until("Reading the sample's tables", 120_000, async () => {
    const { datasources } = await json("GET", "/datasources");
    return datasources.find(({ sync }) => sync.status === "ok");
  });

  phase = "idle";
  await sleep(idleSeconds * 1000);

  phase = "in use";
  const asked = questions(sample.id);
  const end = Date.now() + useSeconds * 1000;
  let count = 0;
  await Promise.all(
    Array.from({ length: people }, async (_, person) => {
      for (let turn = person; Date.now() < end; turn++) {
        await answered(asked[turn % asked.length]);
        count++;
      }
    }),
  );

  phase = "a file";
  const row = "2026-03-02,Oslo,46.50,station\n";
  const file = Buffer.from(
    `day,city,fare,kind\n${row.repeat(Math.ceil((fileMb * 1024 * 1024) / row.length))}`,
  );
  const upload = await json("POST", "/uploads", { fileName: "fares.csv", size: file.length });
  for (let part = 0; part * UPLOAD_PART_BYTES < file.length; part++) {
    await request(
      "PUT",
      `/uploads/${upload.id}/parts/${part}`,
      file.subarray(part * UPLOAD_PART_BYTES, (part + 1) * UPLOAD_PART_BYTES),
    );
  }
  await request("POST", `/uploads/${upload.id}/finish`);
  const review = await json("POST", `/uploads/${upload.id}/preview`, {});
  await request("POST", `/uploads/${upload.id}/confirm`, { name: "Fares", token: review.token });
  const table = await until("Reading the file", 600_000, async () => {
    const status = await json("GET", `/uploads/${upload.id}`);
    if (status.stage === "failed") throw new Error(`The file was not read: ${status.error}`);
    return status.table;
  });
  await answered({
    type: "structured",
    version: 1,
    datasourceId: table.source,
    source: { type: "table", schema: null, table: table.name },
    stages: [{ aggregations: [{ name: "n", expr: { type: "call", fn: "count", args: [] } }] }],
  });

  phase = "after";
  await sleep(Math.max(idleSeconds, 45) * 1000);

  console.log(
    `Embedded mode on ${platform()} ${release()} ${arch()}, Node ${process.version}, a machine of ${Math.round(totalmem() / 1024 ** 3)} GB. ${count} questions by ${people} people in ${useSeconds} s; a file of ${fileMb} MB.`,
  );
  console.log("Resident memory in MB: the middle of each phase's readings, and the highest.\n");
  console.log("| Phase    |  Server | highest |   Hosts | highest | Together, highest |");
  console.log("| -------- | ------- | ------- | ------- | ------- | ----------------- |");
  for (const name of ["starting", "idle", "in use", "a file", "after"]) {
    const of = samples.filter((each) => each.phase === name);
    const column = (key) => of.map((each) => each[key]);
    const cells = [
      middle(column("server")),
      Math.max(0, ...column("server")),
      middle(column("hosts")),
      Math.max(0, ...column("hosts")),
      Math.max(0, ...column("all")),
    ];
    console.log(`| ${name.padEnd(8)} | ${cells.map(cell).join(" | ")}           |`);
  }
} catch (error) {
  failure = error;
} finally {
  sampling = false;
  await sampler.catch(() => undefined);
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  await ended;
  clearTimeout(timer);
  rmSync(folder, { recursive: true, force: true });
}
if (failure !== null) {
  console.error(failure.message);
  process.exit(1);
}
