#!/usr/bin/env node
// Several Novi servers as real processes on one PostgreSQL database: what
// the test suites cannot check in one process. Each check makes an
// installation of its own (an application database, a data source database
// on the same server, and server processes on free ports), and removes it
// afterwards.
//
//   node scripts/several-servers.mjs [--only <list>] [--lanes <n>] [--keep]
//
//   --only <list>   checks by name, comma-separated (default: all)
//   --lanes <n>     checks run at the same time (default: 4), the last named
//                   first, which is the longest: most of a check is waiting
//                   (for a lease, a suspension, a slow statement), and each
//                   has databases and servers of its own
//   --keep          leave each installation's logs in tmp/several-servers
//
// | Check           | Holds |
// | --------------- | ----- |
// | subscriptions   | A crossed due time, a handoff interrupted by shutdown, death or suspension, unanswered DATA, and the last place in the shared minute. |
// | upload         | Three servers receive, confirm and query one file. |
// | upload-recovery | A successor completes a part, assembly and publication interrupted by process death, leaving one input and one copy. |
// | engine-admission | An unanswered stop on a suspended DuckDB host and the first usable release for older waiters across servers. |
// | limit           | Three servers never run more statements on a source than its limit, counted by the source itself, at limits 1 and 2, and refuse none. |
// | takeover-term   | A run that waited 20 s on another server's statement takes it over when that server stops (SIGTERM), and answers; never two at once. |
// | takeover-kill   | The same when that server is killed (SIGKILL): the taker waits out the lease. The dead server's statement ends within seconds where PostgreSQL checks for dead clients (14 and later), so never two at once there. |
// | suspension      | A server stopped (SIGSTOP) for 15 s with statements running survives, joins again, and answers; the limit is passed only by the stopped server's own statements, which the others no longer count (the stated exception). |
// | lifetime        | Changing a source's cache lifetime again and again while two servers replace its cached results: every change and every run is answered. |
// | combined        | A question over two data sources on two servers. Server 0 is stopped (SIGTERM) 20 s into an input of 30 s that server 1's same question waits on: server 1 takes the input over, never two at once, and answers. Then server 0 is stopped (SIGTERM), and later killed (SIGKILL), a few seconds into combining a step that takes several times that alone: it ends at once, and server 1 answers the question after it. |
// | wide            | One server with a 1 GB heap runs sixteen statements of 64 rows of 1 MiB at once over four PostgreSQL sources, four people asking four each: at least the four it has room for are answered at once, one it refuses is refused for memory, has waited its 15 s for room, and is answered when asked again, as its refusal says, in as many rounds as four at a time take; it is alive after, and its heap after collection rises by no more than the results it may hold and one result's limit (main rises by about as much as it may hold). |
// | rerun           | A statement asked three times by a person whose share is held by two results read slowly, then once by another person: it runs at most twice at the source, the person's three are refused together for their share, and the other is answered. |
// | learned         | A statement that cannot grow on server 0, whose memory other people's results hold: its run is refused and the claim it gives up keeps what it learned. Asked again there, it holds the claim while it waits for its whole limit, and server 1's same statement waits on it. Server 0 is killed (SIGKILL): server 1 takes the lapsed claim over, which still says what was learned, starts with its whole limit, and answers; the statement ran twice at the source in all. |
// | synced          | A synced source on two servers sharing a folder of copies: the server syncing it is suspended (SIGSTOP) just before publishing, the other takes the sync over when its lease runs out, and the first, resumed, publishes nothing and leaves the published copy as it was; questions on both servers are answered. Then the server syncing it is suspended after publishing, before reading the copy's tables: resumed after the other took the sync over, it writes nothing of the source's state. About six minutes: a job's lease is two. |
// | own-disks       | A synced source on two servers, each making its copies on a disk of its own. A pass is stopped half way and the server that has its copy suspended (SIGSTOP), for 7 s and then for 15 s, past its lease as a member, while the sync is asked for again: the other, seen to look for jobs meanwhile (it is given syncs asked for later), leaves it, and the first, resumed, goes on with it. Then the server putting a finished copy in the shared folder is suspended with half a piece of it written: for 15 s, and publishes it once resumed; past its job's lease, and the other is given the job and makes the copy again while the first, resumed, publishes nothing; and then killed there (SIGKILL), and the other makes the copy again. Every generation is published once and every job publishes one at most, both servers have the service's work items exactly, and once old, nothing is left of a copy cut short on either disk or in the shared folder. About eight minutes. |
//
// PostgreSQL is the server NOVI_TEST_POSTGRES_URL names (an administrator
// who may create databases), else one started from the programs
// scripts/postgres-test-server.mjs finds, stopped when this ends. Without
// either, the checks are skipped and it says how to get one. It exits with
// 1 when a check fails, after running the rest.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { loadavg } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COLLECTION_TREE_LOCK } from "../apps/server/src/db/transactions.ts";
import { smtpServer } from "../apps/server/test/support/smtp.ts";
import { REPORT_LIMITS, ROOT_COLLECTION_ID } from "../packages/core/src/index.ts";
import { setup as startPostgres, teardown as stopPostgres } from "./postgres-test-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "apps/server");
const SCRATCH = join(ROOT, "tmp/several-servers");
const pg = createRequire(join(SERVER, "package.json"))("pg");

const ADMIN = { email: "ada@example.com", password: "several-servers-admin", name: "Ada Admin" };
/** The group every person is in. */
const EVERYONE = "00000000-0000-7000-8000-000000000001";
const MiB = 1024 * 1024;
/** How long a server may take to say it is listening, in milliseconds. */
const START_MS = 60_000;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const load = () =>
  loadavg()
    .map((value) => value.toFixed(1))
    .join(" ");

/** A free TCP port on the loopback address. */
function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

/** Every process this script started, so that however it ends, none is left. */
const started = new Set();

/**
 * An installation on the PostgreSQL server at `url`: its databases, and
 * servers started on it with `start`. Its data source is a PostgreSQL
 * database whose `probe` statements say how many of their kind were running
 * on it as each began, themselves included.
 */
async function installation(url, name) {
  const id = `novi_ss_${randomBytes(4).toString("hex")}`;
  const source = `${id}_src`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  // Names made here of letters, digits, and underscores; quoted all the same.
  await admin.query(`create database "${id}"`);
  await admin.query(`create database "${source}"`);
  const appUrl = new URL(url);
  appUrl.pathname = `/${id}`;
  const sourceUrl = new URL(url);
  sourceUrl.pathname = `/${source}`;
  const db = new pg.Client({
    connectionString: appUrl.toString(),
    application_name: "several-servers",
  });
  await db.connect();
  const dir = join(SCRATCH, `${name}-${id}`);
  mkdirSync(dir, { recursive: true });
  const key = randomBytes(32).toString("base64");
  const ports = [];
  const servers = [];
  const state = { cookie: "", source: "", site: "", revision: 0 };

  const self = {
    servers,
    sourceName: source,
    dir,
    /** Starts server `index`, with `env` added and `nodeArgs` before its program. */
    async start(index, { env = {}, nodeArgs = [] } = {}) {
      ports[index] ??= await freePort();
      state.site ||= `http://127.0.0.1:${ports[0] ?? ports[index]}`;
      const log = join(dir, `server-${index}-${Date.now()}.log`);
      const out = openSync(log, "a");
      const child = spawn(process.execPath, [...nodeArgs, join(SERVER, "src/main.ts")], {
        cwd: SERVER,
        env: {
          ...process.env,
          NOVI_PORT: String(ports[index]),
          NOVI_HOST: "127.0.0.1",
          NOVI_SITE_URL: state.site,
          NOVI_DATA_DIR: join(dir, "data"),
          NOVI_DATABASE_URL: appUrl.toString(),
          NOVI_SECRET_KEY: key,
          NOVI_LOG_LEVEL: "info",
          NOVI_STOP_NOT_READY_SECONDS: "0",
          ...env,
        },
        stdio: ["ignore", out, out],
      });
      started.add(child);
      const server = { index, pid: child.pid, child, log, exited: null };
      child.on("exit", (code, signal) => {
        server.exited = { code, signal, at: Date.now() };
        started.delete(child);
      });
      servers[index] = server;
      const until = Date.now() + START_MS;
      while (!readFileSync(log, "utf8").includes("is listening")) {
        if (server.exited) throw new Error(`Server ${index} ended as it started:\n${tail(log)}`);
        if (Date.now() > until) throw new Error(`Server ${index} did not start:\n${tail(log)}`);
        await sleep(100);
      }
      return server;
    },
    logOf: (index) => readFileSync(servers[index].log, "utf8"),
    /** The warnings and errors server `index` logged, by message, once each. */
    warnings(index) {
      const said = new Set();
      for (const line of self.logOf(index).split("\n")) {
        if (!line.startsWith("{")) continue;
        const entry = JSON.parse(line);
        if ((entry.level === "warn" || entry.level === "error") && !entry.setupUrl) {
          said.add(`${entry.level}: ${entry.msg}`);
        }
      }
      return [...said];
    },
    request(index, method, path, body) {
      return self.requestAs(index, state.cookie, method, path, body);
    },
    /** Sends a request to server `index` as the person signed in with `cookie`. */
    requestAs(index, cookie, method, path, body) {
      return fetch(`http://127.0.0.1:${ports[index]}${path}`, {
        method,
        headers: {
          origin: state.site,
          "x-novi-request": "1",
          "content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json",
          cookie,
        },
        ...(body === undefined
          ? {}
          : { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }),
      });
    },
    /** Where server `index` listens, and the site requests come from. */
    addressOf: (index) => ({ port: ports[index], site: state.site }),
    /** Adds `count` people in no group but Everyone, each signed in: their cookies. */
    async people(count) {
      const cookies = [];
      for (let n = 0; n < count; n++) {
        const made = await self.request(0, "POST", "/api/v1/users", {
          email: `person${n}@example.com`,
          name: `Person ${n}`,
          groupIds: [],
        });
        const body = await made.json();
        const token = body.invitation?.url.split("#token=")[1];
        if (made.status !== 200 || !token) {
          throw new Error(`Adding a person answered ${made.status}: ${JSON.stringify(body)}`);
        }
        const done = await self.requestAs(0, "", "POST", "/api/v1/auth/link/complete", {
          token,
          password: "several-servers-person",
        });
        if (done.status !== 200) throw new Error(`Signing in answered ${done.status}.`);
        cookies.push(
          done.headers
            .getSetCookie()
            .map((cookie) => cookie.split(";")[0])
            .join("; "),
        );
      }
      return cookies;
    },
    /** Lets Everyone write SQL on data source `id`. */
    async grantSql(id) {
      const current = await (await self.request(0, "GET", `/api/v1/permissions/data/${id}`)).json();
      const granted = await self.request(0, "PUT", `/api/v1/permissions/data/${id}`, {
        revision: current.revision,
        grants: [
          {
            groupId: EVERYONE,
            datasourceId: id,
            scope: { kind: "source" },
            level: "query",
            native: true,
          },
        ],
      });
      if (granted.status !== 200) throw new Error(`Granting SQL answered ${granted.status}.`);
    },
    /** The application database, for a check that reads what the servers keep. */
    db,
    /** Sets up the first administrator. */
    async setUpAdmin() {
      const token = /setup#token=([A-Za-z0-9_-]+)/.exec(self.logOf(0))?.[1];
      if (!token) throw new Error("No setup link in the first server's log.");
      const setUp = await self.request(0, "POST", "/api/v1/setup", { token, ...ADMIN });
      if (setUp.status !== 200)
        throw new Error(`Setting up answered ${setUp.status}: ${await setUp.text()}`);
      state.cookie = setUp.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; ");
    },
    /**
     * Adds a data source with `body` as the first administrator; it is the one checks run on.
     * What a check counts is asked of it: its results are kept only where `body` says so.
     */
    async addSource(body) {
      const created = await self.request(0, "POST", "/api/v1/datasources", {
        cacheTtlSeconds: null,
        ...body,
      });
      const answer = await created.json();
      if (created.status !== 200) {
        throw new Error(
          `Adding the data source answered ${created.status}: ${JSON.stringify(answer)}`,
        );
      }
      state.source = answer.id;
      state.revision = answer.revision;
      return answer.id;
    },
    /** The settings of a PostgreSQL data source on the installation's source database. */
    sourceSettings: () => ({
      host: sourceUrl.hostname,
      port: Number(sourceUrl.port),
      database: source,
      user: decodeURIComponent(sourceUrl.username),
      password: decodeURIComponent(sourceUrl.password),
      tls: "disable",
      maxConnections: 10,
    }),
    /** Runs `text` on the source database, as its owner. */
    async sourceSql(text) {
      const client = new pg.Client({ connectionString: sourceUrl.toString() });
      await client.connect();
      try {
        return await client.query(text);
      } finally {
        await client.end();
      }
    },
    /** How many statements run on the source database now whose text holds `fragment`. */
    async activeWith(fragment) {
      const { rows } = await admin.query(
        `select count(*)::int as n from pg_stat_activity
          where datname = $1 and state = 'active' and strpos(query, $2) > 0
            and pid <> pg_backend_pid()`,
        [source, fragment],
      );
      return rows[0].n;
    },
    /** Waits until data source `id` lists each of `names` as a table. */
    async tablesOf(id, names) {
      await until(
        async () => {
          const response = await self.request(
            0,
            "GET",
            `/api/v1/datasources/${id}/table-list?limit=100`,
          );
          if (response.status !== 200) return false;
          const listed = new Set((await response.json()).tables.map((table) => table.name));
          return names.every((name) => listed.has(name));
        },
        60_000,
        `Data source ${id} did not list ${names.join(", ")} within a minute.`,
      );
    },
    /** Sets up the first administrator, and adds the data source with these settings. */
    async setUp(settings) {
      await self.setUpAdmin();
      const created = await self.request(0, "POST", "/api/v1/datasources", {
        name: "Counting source",
        engine: "postgres",
        settings: self.sourceSettings(),
        profiling: false,
        access: "query",
        cacheTtlSeconds: null,
        ...settings,
      });
      const body = await created.json();
      if (created.status !== 200) {
        throw new Error(
          `Adding the data source answered ${created.status}: ${JSON.stringify(body)}`,
        );
      }
      state.source = body.id;
      state.revision = body.revision;
    },
    /**
     * Changes the data source's properties, based on the revision of them
     * last seen (a change based on an older one is refused); answers the
     * status.
     */
    async patchSource(index, changes) {
      const response = await self.request(index, "PATCH", `/api/v1/datasources/${state.source}`, {
        ...changes,
        revision: state.revision,
      });
      const body = await response.json().catch(() => null);
      if (response.status === 200 && typeof body?.revision === "number") {
        state.revision = body.revision;
      }
      return response.status;
    },
    /**
     * A statement of `seconds` answering how many probe statements were
     * running on the source as it began, itself included. `tag` is in its
     * text: a different tag is a different statement.
     */
    probe: (seconds, tag) =>
      `select (select count(*) from pg_stat_activity where datname = current_database() and state = 'active' and query like '%novi' || '-probe%')::int as running, pg_sleep(${seconds}) is null as slept, 'novi-probe ${tag}' as tag`,
    /** Runs `text` on server `index`; resolves with the stream's error, or how many were running. */
    run(index, text, options = {}) {
      return self.ask(
        index,
        { type: "native", version: 1, datasourceId: state.source, text, tags: [] },
        options,
      );
    },
    /** Runs `query` on server `index`; resolves with the stream's error, or its first value. */
    async ask(index, query, options = {}) {
      const asked = Date.now();
      let body = "";
      try {
        const response = await self.request(index, "POST", "/api/v1/queries/run", {
          query,
          ...(options.fresh ? { fresh: true } : {}),
        });
        body = await response.text();
      } catch (error) {
        return {
          ms: Date.now() - asked,
          error: { code: "connection", message: String(error?.cause?.code ?? error) },
        };
      }
      const events = body
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return { type: "unparsed" };
          }
        });
      const failed = events.find((event) => event.type === "error");
      const result = events.find((event) => event.type === "result");
      return {
        ms: Date.now() - asked,
        error: failed
          ? failed.error
          : result
            ? null
            : { code: "no-result", message: body.slice(0, 200) },
        running: result?.result?.data?.[0]?.[0] ?? null,
        value: result?.result?.data?.[0]?.[0] ?? null,
      };
    },
    /** What runs on the source now: each probe statement's tag, its process, and when it began. */
    async active() {
      const { rows } = await admin.query(
        `select substring(query from 'novi-probe ([^'']+)') as tag, pid, query_start
           from pg_stat_activity
          where datname = $1 and state = 'active' and query like '%novi' || '-probe%'
            and pid <> pg_backend_pid()`,
        [source],
      );
      return rows;
    },
    async current() {
      const { rows } = await db.query(
        "select count(*)::int as n from servers where expires_at > now()",
      );
      return rows[0].n;
    },
    /** The statements claimed now: whose, their state, and whether a run learned it needs its whole limit. */
    async claims() {
      const { rows } = await db.query(
        "select server_id, status, reserved from shared_executions order by server_id",
      );
      return rows;
    },
    /** How many servers have runs waiting on a statement another server claimed. */
    async waiters() {
      const { rows } = await db.query("select count(*)::int as n from execution_waiters");
      return rows[0].n;
    },
    /** Sends `signal` to server `index`; for one that ends, resolves once it has. */
    async signal(index, signal) {
      const server = servers[index];
      const sent = Date.now();
      process.kill(server.pid, signal);
      if (signal !== "SIGTERM" && signal !== "SIGKILL") return null;
      while (!server.exited && Date.now() - sent < 30_000) await sleep(10);
      return { ...server.exited, tookMs: server.exited ? server.exited.at - sent : null };
    },
    async close(keep) {
      for (const server of servers) {
        if (server && !server.exited) {
          try {
            process.kill(server.pid, "SIGCONT");
            process.kill(server.pid, "SIGKILL");
          } catch {
            // Already ended.
          }
        }
      }
      await sleep(300);
      await db.end().catch(() => undefined);
      await admin.query(`drop database if exists "${id}" with (force)`);
      await admin.query(`drop database if exists "${source}" with (force)`);
      await admin.end();
      if (!keep) rmSync(dir, { recursive: true, force: true });
    },
  };
  return self;
}

function tail(log) {
  return readFileSync(log, "utf8").split("\n").slice(-15).join("\n");
}

/** Runs `people` askers on each of `servers` for `seconds`: what they were answered. */
async function ask(on, { servers, people, seconds, statementSeconds, tagged = "" }) {
  const until = Date.now() + seconds * 1000;
  let next = 0;
  const answers = [];
  const asker = async (server) => {
    while (Date.now() < until) {
      const asked = Date.now();
      const answer = await on.run(
        server,
        on.probe(statementSeconds, `${server}-${tagged}${next++}`),
      );
      answers.push({ server, asked, ...answer });
    }
  };
  await Promise.all(Array.from({ length: servers * people }, (_, index) => asker(index % servers)));
  return answers;
}

const describeError = (error) => `${error.code}: ${String(error.message).slice(0, 110)}`;

/** A question in SQL on data source `datasourceId`. */
const native = (datasourceId, text) => ({
  type: "native",
  version: 1,
  datasourceId,
  language: "sql",
  text,
  tags: [],
});

/**
 * Runs `query` on server `index` as `cookie`'s person and reads the answer
 * as it arrives, keeping only how it ended: lines of values are skipped
 * unread, so a large result is never held here.
 */
async function answerOf(on, index, cookie, query) {
  const asked = Date.now();
  let end = { error: { code: "no-result", message: "The answer ended without a result." } };
  const ended = (line) => {
    if (line.trim() === "" || line.startsWith('{"type":"result-values"')) return;
    const event = JSON.parse(line);
    if (event.type === "error") end = { error: event.error };
    if (event.type === "result") {
      end = { error: null, rows: event.result?.rowCount, truncated: event.result?.truncated };
    }
  };
  try {
    const response = await on.requestAs(index, cookie, "POST", "/api/v1/queries/run", { query });
    if (response.status !== 200) {
      const body = await response.json().catch(() => null);
      return { ms: Date.now() - asked, error: body?.error ?? { code: `http-${response.status}` } };
    }
    const decoder = new TextDecoder();
    let carry = "";
    let skipping = false;
    for await (const piece of response.body) {
      let text = decoder.decode(piece, { stream: true });
      for (;;) {
        const at = text.indexOf("\n");
        if (at < 0) {
          if (!skipping) carry += text;
          if (carry.startsWith('{"type":"result-values"')) {
            skipping = true;
            carry = "";
          }
          break;
        }
        const line = carry + text.slice(0, at);
        text = text.slice(at + 1);
        carry = "";
        if (skipping) skipping = false;
        else ended(line);
      }
    }
    if (!skipping) ended(carry);
  } catch (error) {
    end = { error: { code: "connection", message: String(error?.cause?.code ?? error) } };
  }
  return { ms: Date.now() - asked, ...end };
}

/**
 * Runs `query` on server `index` as `cookie`'s person and reads its answer
 * one piece of 64 kB every `intervalMs`, through a small receive buffer, as
 * a slow client does; until `signal` aborts or the answer ends.
 */
async function readSlowly(on, index, cookie, query, intervalMs, signal) {
  const http = await import("node:http");
  const { port, site } = on.addressOf(index);
  const body = JSON.stringify({ query });
  return new Promise((done) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/v1/queries/run",
        method: "POST",
        headers: {
          origin: site,
          "x-novi-request": "1",
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          cookie,
        },
      },
      (response) => {
        response.pause();
        const timer = setInterval(() => response.read(64 * 1024), intervalMs);
        const end = (how) => {
          clearInterval(timer);
          done(how);
        };
        response.on("end", () => end("ended"));
        response.on("close", () => end("closed"));
        signal.addEventListener("abort", () => {
          request.destroy();
          end("stopped");
        });
      },
    );
    request.on("error", () => done("failed"));
    request.on("socket", (socket) => socket.setRecvBufferSize?.(16 * 1024));
    request.end(body);
  });
}

/** Makes `mb (id, v)` on the installation's source: `rows` rows of 1 MiB, stored as they are. */
async function megabyteRows(on, rows) {
  await on.sourceSql(
    `create table mb (id int, v text); alter table mb alter column v set storage external; insert into mb select g, repeat('x', ${MiB}) from generate_series(1, ${rows}) g`,
  );
}

/** Stop a child of this installation and count actual dispatches through the two servers. */
async function engineAdmission(url, keep) {
  const on = await installation(url, "engine-admission");
  const lines = [];
  const file = (i) => join(on.dir, `events-${i}`);
  const events = (i, kind) =>
    readFileSync(file(i), "utf8")
      .split("\n")
      .filter((line) => line.startsWith(kind + " "))
      .map((line) => Number(line.split(" ")[1]));
  const sent = (i) => events(i, "run").length;
  const returned = (i) => events(i, "returned").length;
  const round = async (ready, what) => {
    for (let n = 0; n < 3000; n++) {
      if (await ready()) return;
      await sleep(5);
    }
    throw Error(`Missing ${what}. Dispatches ${sent(0)}, ${sent(1)}.`);
  };
  const path = join(on.dir, "data.csv");
  writeFileSync(path, "n\n1\n");
  let suspended;
  let tag = 0;
  try {
    for (const i of [0, 1]) {
      writeFileSync(file(i), "");
      await on.start(i, {
        env: { NOVI_FILE_ROOTS: on.dir, NOVI_ENGINE_EVENTS: file(i) },
        nodeArgs: ["--import", join(ROOT, "scripts/several-servers/hold-engine.mjs")],
      });
      if (!i) await on.setUpAdmin();
    }
    const id = await on.addSource({
      name: "Readings",
      engine: "duckdb",
      settings: { dataFiles: path, maxConnections: 4, memoryLimitMb: 128 },
      profiling: false,
      statementLimit: 5,
      access: "query",
    });
    await on.grantSql(id);
    const people = await on.people(6);
    const query = () => ({
      version: 1,
      type: "native",
      language: "sql",
      datasourceId: id,
      text: `select 1 as marker_${++tag}`,
      tags: [],
    });
    const ask = (i, person) => answerOf(on, i, people[person], query());
    const check = async (result) => {
      const answer = await result;
      if (answer.error || answer.rows !== 1)
        throw Error(`Expected a row. ${JSON.stringify(answer)}`);
    };
    await check(ask(0, 3));
    suspended = events(0, "run").at(-1);
    if (!suspended) throw Error("No DuckDB process.");
    process.kill(suspended, "SIGSTOP");
    const before = sent(0);
    const neighbours = [ask(0, 0), ask(0, 1)];
    await round(() => sent(0) === before + 2, "both neighbours");
    const response = await on.requestAs(0, people[2], "POST", "/api/v1/queries/run", {
      query: query(),
    });
    await round(() => sent(0) === before + 3, "third statement");
    const stops = events(0, "stop").length;
    await response.body.cancel();
    await round(() => events(0, "stop").length > stops, "client stop");
    const back = returned(0);
    const arrival = ask(0, 3);
    await round(() => returned(0) > back, "an arrival waiting during the stop");
    if (sent(0) !== before + 3) throw Error("Sent work to a stopped process.");
    for (const result of await Promise.all(neighbours)) {
      if (
        result.error?.code !== "query-failed" ||
        !result.error.message.includes("engine was restarted")
      )
        throw Error("Missing restart");
    }
    await check(arrival);
    if (events(0, "run").at(-1) === suspended) throw Error("No replacement");
    suspended = undefined;
    const warning = on
      .logOf(0)
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line))
      .find((line) => line.datasourceId === id && line.cause === "unresponsive");
    if (warning?.people !== 3 || warning.apart !== false) throw Error("Unexpected bystander count");
    lines.push(
      "Three readers in one suspended process. One cancelled, two lost their statements, the arrival ran on the replacement.",
    );

    // A later arrival is always queued when the first usable turn is
    // released. Hold the winner, so a second release cannot hide a pass.
    for (const owner of [0, 1]) {
      const other = 1 - owner;
      const turns = owner === 0 ? 2 : 4;
      if ((await on.patchSource(0, { statementLimit: turns + 1 })) !== 200)
        throw Error("Changing the limit failed.");
      const releases = [];
      const running = [];
      let supplying = true;
      let arrivals = [];
      const hold = (i, person) => {
        const mark = `${file(i)}-hold-${sent(i) + 1}`;
        writeFileSync(mark, "");
        const done = ask(i, person);
        running.push(done);
        const release = () => rmSync(mark, { force: true });
        releases.push(release);
        return release;
      };
      try {
        for (let n = 0; n < turns; n++) {
          const count = sent(owner);
          hold(owner, n);
          await round(() => events(owner, "held").includes(count + 1), "an occupied turn");
        }
        const given = returned(owner);
        const own = sent(owner);
        hold(owner, turns);
        await round(() => returned(owner) > given, "the oldest reader returning its place");
        const theirs = sent(other);
        hold(other, 5);
        await round(() => sent(other) === theirs + 1, "a borrowed place");
        // Keep the queue supplied even if a later arrival goes through.
        arrivals = Array.from({ length: 3 }, async (_, n) => {
          do {
            await check(ask(other, n));
          } while (supplying);
        });
        await round(async () => {
          const { rows } = await on.db.query(
            "select sum(wanted)::int as n from source_shares where datasource_id=$1",
            [id],
          );
          return rows[0]?.n === turns + 4;
        }, "the later queue");
        releases[0]();
        await round(() => sent(owner) > own || sent(other) > theirs + 1, "first release");
        if (sent(owner) !== own + 1 || sent(other) !== theirs + 1)
          throw Error(`A later arrival passed the oldest on server ${owner}`);
        lines.push(
          `Server ${owner}, ${owner ? "pool turn" : "host apart"}: first eligible release, zero of three later arrivals passed.`,
        );
      } finally {
        supplying = false;
        for (const release of releases) release();
        await Promise.all([...running.map(check), ...arrivals]);
      }
    }
    return { ok: true, lines };
  } finally {
    if (suspended) {
      try {
        process.kill(suspended, "SIGCONT");
      } catch {}
    }
    await on.close(keep);
  }
}

/** How long a run may wait for room before it is refused, as the server has it (`queueWaitMs`). */
const WAIT_FOR_ROOM_MS = 15_000;
/** How many results at their limit (64 MB) a server holds at once (256 MB on a 1 GB heap). */
const WIDE_AT_ONCE = 4;
/** The words of a refusal for want of memory: the server's, or the person's share of it (`pipeline/memory.ts`). */
const NO_MEMORY =
  /busy holding other large results|as much of this server's memory as one person may/;

const CHECKS = {
  async subscriptions(url, keep) {
    const on = await installation(url, "subscriptions");
    const options = { port: 3207 };
    const relay = await smtpServer(options);
    const lines = [];
    try {
      let leader = 0;
      await on.start(leader);
      await on.setUpAdmin();
      const { db } = on;
      const call = async (path, body) => {
        const response = await on.request(leader, body ? "POST" : "GET", `/api/v1/${path}`, body);
        if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
        return response.json();
      };
      const source = await on.addSource({
        name: "Reports",
        engine: "postgres",
        settings: on.sourceSettings(),
        profiling: false,
        access: "query",
      });
      const { user } = await call("me");
      const [channel] = await call("channels");
      const settings = {
        id: channel.id,
        revision: 0,
        value: {
          host: "127.0.0.1",
          port: relay.port,
          security: "plain",
          from: "sender@example.org",
        },
      };
      await call("channels/test", settings);
      const question = await call("questions", {
        name: "Orders",
        collectionId: ROOT_COLLECTION_ID,
        query: native(source, "select 7 as orders"),
        visualization: { type: "table", settings: {} },
      });
      const hour = (new Date().getUTCHours() + 3) % 24;
      const schedule = { frequency: "daily", hour, minute: 0 };
      const { nextAt, due } = await call("subscriptions/preview", { schedule, edit: null });
      const { id } = await call("subscriptions", {
        edit: null,
        expected: { nextAt, due },
        spec: {
          version: 1,
          channel: channel.id,
          item: { kind: "question", id: question.id },
          tabId: null,
          parameters: {},
          csv: false,
          groups: [],
          people: [user.id],
          schedule,
        },
      });
      const send = () => call(`subscriptions/${id}/change`, { action: "send", revision: 1 });
      const finished = async () =>
        until(
          async () => {
            const { rows } = await db.query(
              "select job_id, result from subscriptions where id=$1",
              [id],
            );
            return !rows[0].job_id && rows[0].result;
          },
          120000,
          "The sending did not finish.",
        );
      const hold = async () => {
        const gate = Promise.withResolvers();
        options.received = () => gate.promise;
        const before = relay.messages.length;
        await send();
        await until(() => relay.messages.length > before, 60000, "The relay received no message.");
        options.received = undefined;
        return gate.resolve;
      };
      // Put the boundary inside the handoff and release it before another periodic sweep.
      const release = await hold();
      await db.query("update subscriptions set next_at=now() where id=$1", [id]);
      release();
      await finished();
      const skipped = await db.query(
        "select count(*)::int as n from audit_events where action='subscription.send' and details->>'result' like 'Skipped%'",
      );
      assert.equal(skipped.rows[0].n, 1);
      assert.equal(relay.messages.length, 2);
      lines.push("One acceptance and one recorded skip when a due time crossed the handoff.");
      for (const signal of ["SIGTERM", "SIGKILL", "SIGSTOP"]) {
        const before = relay.messages.length;
        const unlock = await hold();
        const previous = leader;
        const exit = await on.signal(previous, signal);
        if (signal !== "SIGSTOP") assert.ok(exit?.at);
        // A suspended server cannot renew. Advance only the database lease, keeping all other clocks real.
        await db.query(
          "update jobs set lease_expires_at=now()-interval '1 second', run_at=now() where kind='subscription' and status in ('queued','running')",
        );
        leader = 1 - previous;
        await on.start(leader);
        assert.match(await finished(), /^0 of 1 sent\. 1 not confirmed/);
        unlock();
        if (signal === "SIGSTOP") {
          await on.signal(previous, "SIGCONT");
          await until(() => relay.open === 0, 30000, "The old handoff stayed open.");
        }
        // The relay may have taken it, and the server that did not hear so wrote nothing down.
        assert.equal(relay.messages.length, before + 1);
        lines.push(`${signal} after DATA, one copy, told as not confirmed, and no second one.`);
      }
      const before = relay.messages.length;
      options.holdAnswer = true;
      await send();
      assert.match(await finished(), /may have arrived/i);
      options.holdAnswer = false;
      const ids = relay.messages.slice(before).map((m) => /^Message-ID: (.+)$/im.exec(m)?.[1]);
      assert.equal(ids.length, 2);
      assert.ok(ids[0]);
      assert.equal(ids[1], ids[0]);
      lines.push("Two replies held past the silence limit left one unknown delivery.");
      await db.query(
        "update rate_limits set count=$1,window_start=now() where key like 'outgoing-message:%'",
        [REPORT_LIMITS.perMinute - 1],
      );
      const start = relay.messages.length;
      const results = await Promise.all(
        [0, 1].map((i) =>
          on.request(i, "POST", "/api/v1/channels/test", { ...settings, revision: 1 }),
        ),
      );
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 429]);
      assert.equal(relay.messages.length, start + 1);
      const { rows } = await db.query("select outcome from deliveries");
      assert.equal(rows.length, 5);
      assert.equal(rows.filter((r) => r.outcome === "sent").length, 1);
      assert.equal(rows.filter((r) => r.outcome === "unknown").length, 4);
      lines.push("Two processes contending for the last place in the minute made one handoff.");
      return { ok: true, lines };
    } finally {
      relay.close();
      await on.close(keep);
    }
  },

  "engine-admission": engineAdmission,
  async "upload-recovery"(url, keep) {
    const on = await installation(url, "upload-recovery");
    const start = () =>
      on.start(0, {
        env: { NOVI_HOLD_UPLOAD: on.dir },
        nodeArgs: ["--import", join(ROOT, "scripts/several-servers/hold-upload.mjs")],
      });
    const call = async (method, path, body) => {
      const res = await on.request(0, method, "/api/v1/uploads" + path, body);
      if (!res.ok) throw new Error(await res.text());
      return res.json();
    };
    async function interrupt(point, action) {
      const flag = join(on.dir, point);
      const marker = join(on.dir, `held-${on.servers[0].pid}`);
      writeFileSync(flag, "");
      const response = action().catch(() => null);
      await until(() => existsSync(marker), 60000, `Did not reach ${point}`);
      const file = readFileSync(marker, "utf8");
      await on.signal(0, "SIGKILL");
      await response;
      rmSync(flag);
      if (!existsSync(file)) throw Error(`No interrupted file at ${point}`);
      return file;
    }
    try {
      await start();
      await on.setUpAdmin();
      const data = Buffer.from("team,n\nEast,1\nWest,2");
      const { id } = await call("POST", "", { fileName: "Teams.csv", size: data.length });
      const part = () => call("PUT", `/${id}/parts/0`, data);
      const finish = () => call("POST", `/${id}/finish`);
      const status = () => call("GET", `/${id}`);
      const partial = await interrupt("write", part);
      await start();
      if ((await status()).received !== 0) throw Error("A partial part counted.");
      await part();
      const assembly = await interrupt("write", finish);
      await start();
      if ((await status()).stage !== "sending") throw Error("A partial assembly counted.");
      await finish();
      const { token } = await call("POST", `/${id}/preview`, { header: true });
      const copy = await interrupt("publish", () =>
        call("POST", `/${id}/confirm`, { token, name: "Teams" }),
      );
      // No live server owns the job. Advance just its lease and the
      // abandoned copy's age so the next server can reclaim them on startup.
      await on.db.query(
        "update jobs set lease_expires_at=now()-interval '1 second' where kind='sync' and status='running'",
      );
      utimesSync(copy, 1, 1);
      await start();
      await until(
        async () => {
          const row = await status();
          if (row.error) throw Error(row.error);
          return row.stage === "done" && !!row.table;
        },
        120000,
        "No successor published the file.",
      );
      const { table } = await status();
      const answer = await on.ask(0, {
        type: "native",
        version: 1,
        datasourceId: table.source,
        text: 'SELECT sum(n) FROM "Teams"',
        tags: [],
      });
      const input = join(dirname(partial), "data");
      const folder = dirname(copy);
      const copies = readdirSync(folder).filter((file) => file.endsWith(".duckdb"));
      return {
        ok:
          !answer.error &&
          Number(answer.value) === 3 &&
          readFileSync(input).equals(data) &&
          [partial, assembly, copy].every((file) => !existsSync(file)) &&
          copies.length === 1 &&
          readdirSync(dirname(partial)).length === 1,
        lines: [
          `Killed during a part, assembly and publication. Sum after takeover: ${answer.value}. Copies: ${copies.length}, inputs: ${readdirSync(dirname(partial)).length}.`,
        ],
      };
    } finally {
      await on.close(keep);
    }
  },
  async upload(url, keep) {
    const on = await installation(url, "upload");
    try {
      for (const index of [0, 1, 2]) await on.start(index);
      await on.setUpAdmin();
      const call = async (index, method, path, body) => {
        const answer = await on.request(index, method, "/api/v1/uploads" + path, body);
        if (!answer.ok) throw new Error(await answer.text());
        return answer.json();
      };
      const bytes = 4 * 1024 * 1024;
      const first = Buffer.from("value,n\n" + "station,12\n".repeat(Math.ceil(bytes / 11)));
      const { id } = await call(0, "POST", "", { fileName: "stations.csv", size: first.length });
      await call(0, "PUT", `/${id}/parts/0`, first.subarray(0, bytes));
      await call(1, "PUT", `/${id}/parts/1`, first.subarray(bytes));
      await call(1, "POST", `/${id}/finish`);
      const { token, reading } = await call(2, "POST", `/${id}/preview`, {});
      await call(2, "POST", `/${id}/confirm`, { token, name: "Stations" });
      let table;
      await until(
        async () => {
          const status = await call(0, "GET", `/${id}`);
          if (status.error) throw new Error(status.error);
          table = status.table;
          return !!table;
        },
        120000,
        "The upload did not publish.",
      );
      const answer = await on.ask(0, {
        type: "native",
        version: 1,
        datasourceId: table.source,
        text: 'SELECT count(*) FROM "Stations"',
        tags: [],
      });
      await on.grantSql(table.source);
      const people = await on.people(3);
      const results = await Promise.all(
        people.map((cookie, index) =>
          answerOf(
            on,
            index,
            cookie,
            native(
              table.source,
              [
                'SELECT value,n FROM "Stations"',
                'SELECT n,value FROM "Stations"',
                'SELECT n*2 AS doubled,value FROM "Stations"',
              ][index],
            ),
          ),
        ),
      );
      const list = await (await on.request(0, "GET", "/api/v1/uploaded-tables")).json();
      const more = Buffer.from("value,n,place\nstation,12,North");
      const draft = await call(1, "POST", "", {
        fileName: "new.csv",
        size: more.length,
        target: { id: list.tables[0].id, mode: "replace", revision: 1 },
      });
      await call(2, "PUT", `/${draft.id}/parts/0`, more);
      await call(0, "POST", `/${draft.id}/finish`);
      const preview = await call(0, "POST", `/${draft.id}/preview`, { header: true });
      // A content writer has the shared side. The backend that publishes
      // must wait for it even if the only change is one added field.
      const lock = [COLLECTION_TREE_LOCK];
      await on.db.query("select pg_advisory_lock_shared($1::bigint)", lock);
      try {
        await call(1, "POST", `/${draft.id}/confirm`, { token: preview.token, name: "Stations" });
        await until(
          async () => {
            const state = await call(0, "GET", `/${draft.id}`);
            if (state.stage !== "reading")
              throw Error(state.error ?? "Added a column without waiting for the content writer.");
            const { rows } = await on.db.query(
              "select 1 from pg_locks where locktype='advisory' and not granted and mode='ExclusiveLock' and pg_backend_pid()=any(pg_blocking_pids(pid))",
            );
            return rows.length > 0;
          },
          120000,
          "Publication never waited for the content writer.",
        );
      } finally {
        await on.db.query("select pg_advisory_unlock_shared($1::bigint)", lock);
      }
      await until(
        async () => {
          const state = await call(0, "GET", `/${draft.id}`);
          if (state.error) throw Error(state.error);
          return state.stage === "done";
        },
        120000,
        "The added column did not publish.",
      );
      return {
        ok:
          !answer.error &&
          Number(answer.value) === reading.rows &&
          reading.rows === Math.ceil(bytes / 11) &&
          results.every((r) => !r.error && r.rows === 10000 && r.truncated),
        lines: [
          `Three simultaneous readers, rows returned at the limit: ${results.map((r) => (r.error ? describeError(r.error) : r.rows)).join(", ")}. Adding a column waited for the content writer.`,
          `Parts on 0 and 1, confirmed on 2. Preview saw ${reading.rows} rows, server 0 answered ${answer.error ? describeError(answer.error) : answer.value}.`,
        ],
      };
    } finally {
      await on.close(keep);
    }
  },
  async limit(url, keep) {
    const lines = [];
    let ok = true;
    for (const limit of [1, 2]) {
      const on = await installation(url, `limit-${limit}`);
      try {
        for (const index of [0, 1, 2]) await on.start(index);
        await on.setUp({ statementLimit: limit });
        const answers = await ask(on, {
          servers: 3,
          people: 2,
          seconds: 15,
          statementSeconds: 0.02,
        });
        const answered = answers.filter((answer) => answer.error === null);
        const refused = answers.filter((answer) => answer.error !== null);
        const most = Math.max(0, ...answered.map((answer) => answer.running));
        const passed = most <= limit && refused.length === 0 && answered.length > 0;
        ok &&= passed;
        lines.push(
          `limit ${limit}, three servers, two asking on each for 15 s (load ${load()}): ${answered.length} answered, ${refused.length} refused; the most running at once, as the source counted: ${most}`,
        );
        for (const answer of refused.slice(0, 3))
          lines.push(`  refused: ${describeError(answer.error)}`);
      } finally {
        await on.close(keep);
      }
    }
    return { ok, lines };
  },

  async "takeover-term"(url, keep) {
    return takeover(url, keep, "SIGTERM");
  },

  async "takeover-kill"(url, keep) {
    return takeover(url, keep, "SIGKILL");
  },

  async suspension(url, keep) {
    const on = await installation(url, "suspension");
    const lines = [];
    try {
      for (const index of [0, 1, 2]) await on.start(index);
      const LIMIT = 2;
      await on.setUp({ statementLimit: LIMIT });
      let stoppedAt = Number.POSITIVE_INFINITY;
      let resumedAt = Number.POSITIVE_INFINITY;
      const over = [];
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          const active = await on.active();
          if (active.length > LIMIT) over.push({ at: Date.now(), active });
          await sleep(20);
        }
      })();
      const asking = ask(on, { servers: 3, people: 2, seconds: 30, statementSeconds: 0.05 });
      await sleep(5_000);
      stoppedAt = Date.now();
      await on.signal(0, "SIGSTOP");
      await sleep(15_000);
      resumedAt = Date.now();
      await on.signal(0, "SIGCONT");
      const answers = await asking;
      sampling = false;
      await sampler;
      // Over the limit only with a statement the stopped server began before it stopped.
      const unexplained = over.filter(
        (sample) =>
          !sample.active.some(
            (row) => row.tag.startsWith("0-") && row.query_start.getTime() <= stoppedAt,
          ),
      );
      const after = answers.filter((answer) => answer.asked >= resumedAt + 2_000);
      const refusedAfter = after.filter((answer) => answer.error !== null);
      const alive = on.servers[0].exited === null;
      const current = await on.current();
      const ok = alive && current === 3 && refusedAfter.length === 0 && unexplained.length === 0;
      lines.push(
        `server 0 of three stopped for 15 s, limit ${LIMIT} (load ${load()}): it ${alive ? "is running" : `ended ${JSON.stringify(on.servers[0].exited)}`}; ${current} servers current at the end`,
      );
      lines.push(
        `  over the limit in ${over.length} samples, each with a statement server 0 began before it stopped: ${unexplained.length === 0 ? "yes" : `no, ${unexplained.length} without`}`,
      );
      lines.push(
        `  asked from 2 s after it resumed: ${after.length - refusedAfter.length} answered, ${refusedAfter.length} refused`,
      );
      for (const answer of refusedAfter.slice(0, 3))
        lines.push(`  refused: ${describeError(answer.error)}`);
      lines.push(`  server 0 logged: ${JSON.stringify(on.warnings(0))}`);
      return { ok, lines };
    } finally {
      await on.close(keep);
    }
  },

  combined,

  synced,

  "own-disks": ownDisks,

  async wide(url, keep) {
    const on = await installation(url, "wide");
    try {
      const samples = join(on.dir, "heap.json");
      const sampler = pathToFileURL(join(ROOT, "scripts/several-servers-heap.mjs")).href;
      await on.start(0, {
        nodeArgs: ["--max-old-space-size=1024", "--expose-gc", "--import", sampler],
        env: { NOVI_SS_HEAP: samples },
      });
      await on.setUpAdmin();
      await megabyteRows(on, 64);
      const sources = [];
      for (let n = 1; n <= 4; n++) {
        const id = await on.addSource({
          name: `Wide ${n}`,
          engine: "postgres",
          settings: on.sourceSettings(),
          profiling: false,
          access: "none",
        });
        await on.grantSql(id);
        sources.push(id);
      }
      const people = await on.people(4);
      const measured = () => JSON.parse(readFileSync(samples, "utf8"));
      await until(() => existsSync(samples), 10_000, "The server wrote no heap samples.");
      // Its peaks from here.
      process.kill(on.servers[0].pid, "SIGUSR2");
      await sleep(500);
      const before = measured().now;
      // Each statement its own text, so none shares another's execution; all sleep a second,
      // then send their rows together. How many of them fit in a run's wait for room is the
      // machine's to say, so those refused for memory after that wait are asked again, together;
      // the server's own is that it refuses none sooner or for anything else, and answers those
      // it has room for.
      const rounds = [];
      let asking = Array.from({ length: 16 }, (_, n) => n);
      while (asking.length > 0 && rounds.length < 16 / WIDE_AT_ONCE) {
        const answers = await Promise.all(
          asking.map(async (n) => ({
            n,
            ...(await answerOf(
              on,
              0,
              people[Math.floor(n / 4)],
              native(sources[n % 4], `select v, ${n} as n from mb, pg_sleep(1) s`),
            )),
          })),
        );
        rounds.push(answers);
        asking = answers
          .filter((answer) => answer.error !== null && NO_MEMORY.test(answer.error.message))
          .map(({ n }) => n);
      }
      await sleep(1_000);
      const { peak } = measured();
      const live = await on.request(0, "GET", "/api/v1/health/live").catch(() => null);
      const alive = on.servers[0].exited === null && live?.status === 200;
      const answered = rounds.flat().filter((answer) => answer.error === null);
      const refused = rounds.flat().filter((answer) => answer.error !== null);
      const wrong = refused.filter(
        (answer) => !NO_MEMORY.test(answer.error.message) || answer.ms < WAIT_FOR_ROOM_MS,
      );
      const few = rounds.some(
        (answers) =>
          answers.filter((answer) => answer.error === null).length <
          Math.min(WIDE_AT_ONCE, answers.length),
      );
      const cut = answered.filter((answer) => answer.truncated).length;
      // What may be held (256 MB), and one result's limit for what is read or written beside it;
      // main, which reserves each result's limit before it runs, rises by about 260 MB.
      const bound = 256 + 64;
      const risen = peak.heapMb - before.heapMb;
      const ok = alive && answered.length === 16 && wrong.length === 0 && !few && risen <= bound;
      return {
        ok,
        lines: [
          `sixteen statements of 64 rows of 1 MiB at once over four PostgreSQL sources, on a 1 GB heap (load ${load()}): ${answered.length} answered (${cut} cut at the result's limit) by round (${rounds.map((answers) => `${answers.filter((answer) => answer.error === null).length} of ${answers.length}`).join(", ")}), ${wrong.length} refused wrongly; the server ${alive ? "is alive" : `is not: ${JSON.stringify(on.servers[0].exited)}`}`,
          `  after collection, the heap peaked at ${peak.heapMb} MB, ${risen} MB above its ${before.heapMb} MB before (at most ${bound}); memory outside it at ${peak.externalMb} MB; resident at ${peak.rssMb} MB`,
          ...(wrong.length > 0 ? wrong : refused)
            .slice(0, 3)
            .map((answer) => `  refused after ${answer.ms} ms: ${describeError(answer.error)}`),
        ],
      };
    } finally {
      await on.close(keep);
    }
  },

  async rerun(url, keep) {
    const on = await installation(url, "rerun");
    try {
      await on.start(0);
      await on.setUpAdmin();
      await megabyteRows(on, 20);
      const id = await on.addSource({
        name: "Rerun",
        engine: "postgres",
        settings: on.sourceSettings(),
        profiling: false,
        access: "none",
      });
      await on.grantSql(id);
      const [a, b] = await on.people(2);
      // A's share (128 MB): two results of about 63 MB each, read a piece every five seconds.
      const slow = new AbortController();
      const held = [1, 2].map((n) =>
        readSlowly(
          on,
          0,
          a,
          native(
            id,
            `select repeat(md5(g::text), 1875) as v, g, ${n} as n from generate_series(1, 1050) g`,
          ),
          5_000,
          slow.signal,
        ),
      );
      await sleep(4_000);
      // Twenty rows of 1 MiB after two seconds, the same for everyone; its runs at the source
      // are told apart by their process and when they began.
      const shared = native(
        id,
        "select v, 'novi-probe rerun' as tag from mb, pg_sleep(2) s where id <= 20",
      );
      const ran = new Set();
      let watching = true;
      const watcher = (async () => {
        while (watching) {
          for (const row of await on.active()) ran.add(`${row.pid}@${row.query_start.getTime()}`);
          await sleep(100);
        }
      })();
      const began = Date.now();
      const asked = (who, cookie) =>
        answerOf(on, 0, cookie, shared).then((answer) => ({
          who,
          at: Date.now() - began,
          ...answer,
        }));
      const runs = [asked("A1", a)];
      for (const [who, cookie] of [
        ["A2", a],
        ["A3", a],
        ["B", b],
      ]) {
        await sleep(300);
        runs.push(asked(who, cookie));
      }
      const answers = await Promise.all(runs);
      watching = false;
      await watcher;
      slow.abort();
      await Promise.all(held);
      const theirs = answers.filter((answer) => answer.who !== "B");
      const other = answers.find((answer) => answer.who === "B");
      const ownShare = theirs.every(
        (answer) =>
          answer.error?.code === "rate-limited" &&
          /as much of this server's memory as one person may/.test(answer.error.message),
      );
      const together = Math.max(...theirs.map((x) => x.at)) - Math.min(...theirs.map((x) => x.at));
      const ok = ran.size <= 2 && ownShare && other?.error === null;
      return {
        ok,
        lines: [
          `a statement asked three times by a person at their share, then by another (load ${load()}): it ran ${ran.size} times at the source (at most 2)`,
          `  ${answers.map((answer) => `${answer.who} ${answer.error ? answer.error.code : "answered"} at ${Math.round(answer.at / 100) / 10} s`).join(", ")}; the person's three ${ownShare ? `refused for their share within ${together} ms of each other` : "not all refused for their share"}`,
        ],
      };
    } finally {
      await on.close(keep);
    }
  },

  async learned(url, keep) {
    const on = await installation(url, "learned");
    let watching = true;
    let sampling = true;
    const slow = new AbortController();
    try {
      await on.start(0);
      await on.start(1);
      await on.setUpAdmin();
      await megabyteRows(on, 20);
      const id = await on.addSource({
        name: "Learned",
        engine: "postgres",
        settings: on.sourceSettings(),
        profiling: false,
        access: "none",
      });
      await on.grantSql(id);
      const [a, b, c, d] = await on.people(4);
      // On server 0 two other people hold about 246 MB of its 256 with results read slowly:
      // a statement there gets its first room and cannot grow.
      const readers = [
        [c, 1050],
        [c, 1050],
        [d, 1000],
        [d, 1000],
      ].map(([cookie, rows], n) =>
        readSlowly(
          on,
          0,
          cookie,
          native(
            id,
            `select repeat(md5(g::text), 1875) as v, g, ${n} as n from generate_series(1, ${rows}) g`,
          ),
          5_000,
          slow.signal,
        ),
      );
      await sleep(5_000);
      // Twenty rows of 1 MiB after two seconds; its runs at the source are told apart by their
      // process and when they began.
      const shared = native(
        id,
        "select v, 'novi-probe learned' as tag from mb, pg_sleep(2) s where id <= 20",
      );
      const ran = new Set();
      const watcher = (async () => {
        while (watching) {
          for (const row of await on.active()) ran.add(`${row.pid}@${row.query_start.getTime()}`);
          await sleep(100);
        }
      })();
      // A person's run starts it on server 0 and waits to grow until its waits run out: it is
      // refused, and the claim it gives up keeps what it learned.
      const first = await answerOf(on, 0, a, shared);
      const givenUp = await until(
        async () => (await on.claims()).find((claim) => claim.status === "abandoned"),
        10_000,
        "The claim server 0 gave up was not kept.",
      );
      // Asked again there, it starts from that: it holds the claim while it waits, with nothing
      // running at the source, for its whole limit.
      const again = answerOf(on, 0, a, shared);
      await until(
        async () =>
          (await on.claims()).some(
            (claim) => claim.server_id === givenUp.server_id && claim.status !== "abandoned",
          ),
        10_000,
        "Server 0 never claimed the statement again.",
      );
      const ranBefore = ran.size;
      // The same statement on server 1, for another person: it waits on server 0's claim.
      const other = answerOf(on, 1, b, shared);
      await until(
        async () => (await on.waiters()) === 1,
        10_000,
        "Server 1's run never waited on server 0's claim.",
      );
      const whileWaiting = (await on.claims()).map(
        (claim) => `${claim.status}, reserved ${claim.reserved}`,
      );
      const exit = await on.signal(0, "SIGKILL");
      // Server 1 takes the lapsed claim over: what the claim says while server 1 holds it.
      const seen = new Map();
      const sampler = (async () => {
        while (sampling) {
          for (const claim of await on.claims()) {
            if (claim.server_id !== givenUp.server_id) {
              seen.set(`${claim.status}, reserved ${claim.reserved}`, claim.reserved);
            }
          }
          await sleep(50);
        }
      })();
      const answer = await other;
      sampling = false;
      watching = false;
      slow.abort();
      await Promise.all([sampler, watcher, again, ...readers]);
      const taken = [...seen.keys()];
      const carried = taken.length > 0 && [...seen.values()].every((reserved) => reserved === true);
      const ok =
        first.error?.code === "rate-limited" &&
        givenUp.reserved === true &&
        ranBefore === 1 &&
        answer.error === null &&
        answer.rows === 20 &&
        carried &&
        ran.size === 2;
      return {
        ok,
        lines: [
          `a statement that could not grow on a server whose memory others hold (load ${load()}): its first run was ${first.error ? `refused (${first.error.code}) after ${first.ms} ms` : "answered"}, and the claim it gave up was kept, reserved ${givenUp.reserved}`,
          `  asked again there it held the claim (${whileWaiting.join("; ")}) with the statement run ${ranBefore} time at the source so far; that server was then killed (${JSON.stringify({ signal: exit?.signal })})`,
          `  the server that took the lapsed claim over held it as ${taken.length === 0 ? "nothing seen" : taken.join("; ")}, and was ${answer.error ? `refused: ${describeError(answer.error)}` : `answered ${answer.rows} rows after ${answer.ms} ms`}; the statement ran ${ran.size} times at the source in all (2: once growing, once with its whole limit)`,
        ],
      };
    } finally {
      sampling = false;
      watching = false;
      slow.abort();
      await sleep(300);
      await on.close(keep);
    }
  },

  async lifetime(url, keep) {
    const on = await installation(url, "lifetime");
    try {
      await on.start(0);
      await on.start(1);
      await on.setUp({ statementLimit: 4, cacheTtlSeconds: 600 });
      const until = Date.now() + 12_000;
      const changes = [];
      const changer = (async () => {
        for (let turn = 0; Date.now() < until; turn++) {
          changes.push(
            await on.patchSource(turn % 2, { cacheTtlSeconds: turn % 2 === 0 ? 300 : 600 }),
          );
          await sleep(50);
        }
      })();
      const runs = [];
      const replacer = async (server) => {
        for (let turn = 0; Date.now() < until; turn++) {
          // A few statements, each run fresh, so each answer replaces its cached result.
          runs.push(await on.run(server, on.probe(0.01, `cached-${turn % 3}`), { fresh: true }));
        }
      };
      await Promise.all([changer, replacer(0), replacer(1), replacer(0), replacer(1)]);
      const failedChanges = changes.filter((status) => status !== 200);
      const failedRuns = runs.filter((answer) => answer.error !== null);
      const errors = [0, 1].flatMap((index) =>
        on.warnings(index).filter((said) => said.startsWith("error")),
      );
      return {
        ok: failedChanges.length === 0 && failedRuns.length === 0 && errors.length === 0,
        lines: [
          `a source's cache lifetime changed ${changes.length} times while two servers replaced its results ${runs.length} times (load ${load()}): changes answered ${failedChanges.length === 0 ? "200 each" : `otherwise ${failedChanges.length} times (${[...new Set(failedChanges)].join(", ")})`}; runs refused ${failedRuns.length}; errors logged ${errors.length}`,
          ...failedRuns.slice(0, 3).map((answer) => `  refused: ${describeError(answer.error)}`),
          ...errors.slice(0, 3).map((said) => `  ${said}`),
        ],
      };
    } finally {
      await on.close(keep);
    }
  },
};

/** Waits until `ready()` answers something truthy, for at most `ms`; throws `said` past it. */
async function until(ready, ms, said) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await ready();
    if (value) return value;
    if (Date.now() > end) throw new Error(said);
    await sleep(250);
  }
}

/** An Azure DevOps organization, and the Analytics stand-in serving it on a port from 3241 to 3249. */
async function startBoards() {
  const { AnalyticsStandIn, Organization } = await import(
    "../packages/connectors/test/support/analytics-standin.ts"
  );
  const DAY = 86_400_000;
  const now = Date.now();
  const organization = new Organization({
    projects: 2,
    itemsPerProject: 40,
    revisionsPerItem: 3,
    users: 6,
    start: now - 60 * DAY,
    now,
    boardDays: 30,
  });
  for (let port = 3241; port <= 3249; port++) {
    const candidate = new AnalyticsStandIn(organization, {
      collection: ["tfs", "DefaultCollection"],
      pageSize: 50,
    });
    const standIn = await candidate.start(port).catch(() => null);
    if (standIn !== null) return { organization, standIn };
  }
  throw new Error("No port from 3241 to 3249 was free for the Analytics stand-in.");
}

/** The data source that copies what `standIn` serves. */
const boardsSource = (standIn) => ({
  name: "Boards",
  engine: "azure-devops-boards",
  settings: {
    where: "server",
    serverUrl: `${standIn.origin}/tfs/DefaultCollection`,
    projects: "all",
    signIn: "pat",
    token: standIn.options.token,
  },
  profiling: false,
  access: "query",
});

/**
 * A synced source (Azure DevOps Boards, from the Analytics stand-in on a
 * loopback port from 3241 to 3249) on two servers sharing the folder of
 * copies. Server 0 makes the first copy alone; on the next sync it is held
 * just before publishing (`several-servers/hold-publish.mjs`) and suspended
 * there. Server 1 takes the sync over once server 0's job lease has run out
 * and reads the service slowly; server 0 is resumed meanwhile. It must
 * publish nothing and leave the published copy as it was; server 1 then
 * publishes, and both answer questions from its copy. Then server 0
 * publishes the next copy and is held and suspended before it reads the
 * copy's tables; server 1 takes the sync over, and server 0, resumed while
 * server 1 reads the service, must write nothing of the source's state
 * (its status and its round stay server 1's).
 */
async function synced(url, keep) {
  const { organization, standIn } = await startBoards();
  const on = await installation(url, "synced");
  const hold = join(on.dir, "hold");
  mkdirSync(hold, { recursive: true });
  const loopback = { NOVI_SYNC_LOOPBACK_HTTP: `127.0.0.1:${new URL(standIn.origin).port}` };
  const lines = [];
  try {
    await on.start(0, {
      env: { ...loopback, NOVI_SEVERAL_SERVERS_HOLD: hold },
      nodeArgs: ["--import", join(ROOT, "scripts/several-servers/hold-publish.mjs")],
    });
    await on.setUpAdmin();
    const id = await on.addSource(boardsSource(standIn));
    const copyRow = async () =>
      (
        await on.db.query(
          "select generation, file, claim from synced_copies where datasource_id = $1",
          [id],
        )
      ).rows[0] ?? null;
    const status = async () => {
      const answer = await on.request(0, "GET", `/api/v1/datasources/${id}`);
      return (await answer.json()).sync?.status;
    };
    const publishedBy = (index) =>
      on
        .logOf(index)
        .split("\n")
        .filter((line) => line.includes("Published a synced source's copy.")).length;
    const copyFile = (file) => join(on.dir, "data", "synced", id, file);
    const digest = (file) =>
      createHash("sha256")
        .update(readFileSync(copyFile(file)))
        .digest("hex");
    const count = async (index) => {
      const answer = await on.run(index, "SELECT count(*) AS n FROM work_items");
      return answer.error === null ? Number(answer.running) : describeError(answer.error);
    };

    // The first copy, by server 0 alone, and its tables read.
    await until(async () => (await copyRow())?.file, 120_000, "The first sync did not publish.");
    await until(async () => (await status()) === "ok", 120_000, "The first sync did not end.");
    const first = await copyRow();
    const firstDigest = digest(first.file);

    // The next sync: server 0 finishes its working copy and is suspended before publishing it.
    writeFileSync(join(hold, "hold"), "");
    await on.request(0, "POST", `/api/v1/datasources/${id}/sync`);
    const held = join(hold, `held-${on.servers[0].pid}`);
    await until(() => existsSync(held), 120_000, "Server 0 never came to publish.");
    await on.signal(0, "SIGSTOP");
    const stoppedAt = Date.now();

    // Server 1 takes the sync over when server 0's lease has run out, and reads slowly.
    standIn.options.delayMs = 500;
    await on.start(1, { env: loopback });
    await until(
      async () =>
        (
          await on.db.query(
            "select 1 from jobs where kind = 'sync' and status = 'running' and locked_by like $1",
            [`%:${on.servers[1].pid}:%`],
          )
        ).rows.length > 0,
      240_000,
      "Server 1 never took the sync over.",
    );
    const tookOverAfter = Math.round((Date.now() - stoppedAt) / 1000);
    const sentBefore = standIn.requests.length;
    await until(() => standIn.requests.length >= sentBefore + 3, 60_000, "Server 1 read nothing.");

    // Server 0 wakes while server 1 reads: it publishes nothing, and the copy stays as it was.
    rmSync(join(hold, "hold"));
    await on.signal(0, "SIGCONT");
    await sleep(8_000);
    const zeroPublished = publishedBy(0);
    const untouched = digest(first.file) === firstDigest;

    // Server 1 publishes the next copy, and both servers answer from it.
    standIn.options.delayMs = 0;
    const next = await until(
      async () => {
        const row = await copyRow();
        return row && row.generation === first.generation + 1 ? row : null;
      },
      180_000,
      "Server 1 did not publish the next copy.",
    );
    const counts = [await count(0), await count(1)];
    const items = organization.items.size;
    // One copy published after the first, server 1's: had server 0 published too, there would be two.
    await sleep(2_000);
    const last = await copyRow();
    const ok =
      zeroPublished === 1 &&
      untouched &&
      publishedBy(1) === 1 &&
      last.generation === first.generation + 1 &&
      last.file === next.file &&
      next.file !== first.file &&
      counts.every((n) => n === items) &&
      on.servers[0].exited === null;
    lines.push(
      `server 0 held before publishing and suspended; server 1 took the sync over after ${tookOverAfter} s (load ${load()})`,
    );
    lines.push(
      `  server 0, resumed while server 1 read: published ${zeroPublished - 1} more copies; the copy it would have replaced ${untouched ? "is unchanged" : "CHANGED"}`,
    );
    lines.push(
      `  server 1 published ${publishedBy(1)} copy, generation ${next.generation}; the copy questions read is generation ${last.generation}; work items counted on servers 0 and 1: ${counts.join(", ")} (the service has ${items})`,
    );
    lines.push(`  server 0 logged: ${JSON.stringify(on.warnings(0))}`);

    // The sync after: server 0 publishes, and is suspended before it reads the copy's tables.
    await on.signal(1, "SIGTERM");
    writeFileSync(join(hold, "hold-tables"), "");
    await on.request(0, "POST", `/api/v1/datasources/${id}/sync`);
    const heldTables = join(hold, `held-tables-${on.servers[0].pid}`);
    await until(
      () => existsSync(heldTables),
      120_000,
      "Server 0 never came to read the copy's tables.",
    );
    await on.signal(0, "SIGSTOP");
    const published = await copyRow();
    const suspendedAt = Date.now();
    // Server 1 takes the sync over once server 0's lease has run out, and reads slowly.
    standIn.options.delayMs = 500;
    await on.start(1, { env: loopback });
    await until(
      async () =>
        (
          await on.db.query(
            "select 1 from jobs where kind = 'sync' and status = 'running' and locked_by like $1",
            [`%:${on.servers[1].pid}:%`],
          )
        ).rows.length > 0,
      240_000,
      "Server 1 never took the sync over after server 0 published.",
    );
    const tookTablesAfter = Math.round((Date.now() - suspendedAt) / 1000);
    const sentAgain = standIn.requests.length;
    await until(() => standIn.requests.length >= sentAgain + 3, 60_000, "Server 1 read nothing.");
    const source = async () =>
      (
        await on.db.query(
          "select sync_status as status, sync_round as round from data_sources where id = $1",
          [id],
        )
      ).rows[0];
    const whileOneReads = await source();
    // Server 0 wakes and reads the copy's tables: under a claim it no longer holds, it writes nothing.
    rmSync(join(hold, "hold-tables"));
    await on.signal(0, "SIGCONT");
    await sleep(8_000);
    const afterZero = await source();
    standIn.options.delayMs = 0;
    const third = await until(
      async () => {
        const row = await copyRow();
        return row && row.generation === published.generation + 1 ? row : null;
      },
      180_000,
      "Server 1 did not publish after taking the sync over.",
    );
    await until(
      async () => (await source()).status === "ok",
      120_000,
      "Server 1 did not read the copy's tables.",
    );
    const zeroWroteNothing =
      whileOneReads.status === "running" &&
      afterZero.status === "running" &&
      afterZero.round === whileOneReads.round;
    const zeroSaid = on.logOf(0).includes("another sync of it took over");
    lines.push(
      `server 0 published generation ${published.generation} and was suspended before reading its tables; server 1 took the sync over after ${tookTablesAfter} s (load ${load()})`,
    );
    lines.push(
      `  server 0, resumed while server 1 read: the source's status ${afterZero.status} (was ${whileOneReads.status}), its round ${afterZero.round} (was ${whileOneReads.round}); server 0 ${zeroSaid ? "logged that another sync took over" : "DID NOT LOG that another sync took over"}`,
    );
    lines.push(
      `  server 1 published generation ${third.generation} and read its tables; the source is ${(await source()).status}`,
    );
    return { ok: ok && zeroWroteNothing && zeroSaid, lines };
  } finally {
    await on.close(keep);
    await standIn.stop();
  }
}

/**
 * A synced source on two servers that share the folder of copies and make
 * their next copies each on a disk of its own (`NOVI_SYNC_WORK_DIR`). What
 * only processes show: a server suspended between two passes of a round, or
 * while it puts a finished copy in the shared folder
 * (`several-servers/hold-transfer.mjs`), is still the one that has the
 * copy, though it lapsed as a member meanwhile; one suspended there past
 * its job's lease, or killed, is not, and the first of these wakes while
 * the other server makes the copy again, and publishes nothing.
 *
 * A second data source's syncs show that the other server looked for jobs:
 * it is given a sync asked for later than the one it leaves alone, and
 * jobs are given in the order they were asked for.
 */
async function ownDisks(url, keep) {
  const { organization, standIn } = await startBoards();
  const on = await installation(url, "own-disks");
  const hold = join(on.dir, "hold");
  mkdirSync(hold, { recursive: true });
  const holding = join(hold, "hold-transfer");
  const disk = (index) => join(on.dir, `disk-${index}`);
  const start = (index) =>
    on.start(index, {
      env: {
        NOVI_SYNC_LOOPBACK_HTTP: `127.0.0.1:${new URL(standIn.origin).port}`,
        NOVI_SEVERAL_SERVERS_HOLD: hold,
        NOVI_SYNC_WORK_DIR: disk(index),
      },
      nodeArgs: ["--import", join(ROOT, "scripts/several-servers/hold-transfer.mjs")],
    });
  const lines = [];
  const failures = [];
  const check = (holds, said) => {
    if (!holds) failures.push(said);
  };
  const filesIn = (folder) =>
    existsSync(folder)
      ? readdirSync(folder, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
      : [];
  try {
    await start(0);
    await on.setUpAdmin();
    const plain = await on.addSource({
      name: "Tables",
      engine: "postgres",
      settings: on.sourceSettings(),
      profiling: false,
      access: "query",
    });
    // Added last: the source `on.run` asks.
    const id = await on.addSource(boardsSource(standIn));
    const copy = async () =>
      (
        await on.db.query(
          "select generation, file, claim, working, superseded, last_run from synced_copies where datasource_id = $1",
          [id],
        )
      ).rows[0] ?? null;
    /** Waits for `generation`, published and its tables read. */
    const published = (generation, ms) =>
      until(
        async () => {
          const row = await copy();
          return row?.generation === generation && row.claim === null ? row : null;
        },
        ms,
        `Generation ${generation} was not published.`,
      );
    const post = async (index, path, source = id) => {
      const answer = await on.request(index, "POST", `/api/v1/datasources/${source}/${path}`);
      if (answer.status !== 200) throw new Error(`${path} answered ${answer.status}.`);
      return answer.json();
    };
    const job = async (jobId) =>
      (
        await on.db.query("select status, attempts, locked_by from jobs where id = $1::uuid", [
          jobId,
        ])
      ).rows[0] ?? null;
    let added = 0;
    /** An item more in the service, and one it had changed. */
    const changeItems = () => {
      organization.advance(60 * 60_000);
      organization.add(0, `Added ${++added}`);
      organization.change(added, { title: `Changed ${added}` });
      organization.advance(60 * 60_000);
    };
    /** Every work item as the service has it now, in the order of their ids, as one digest. */
    const servedItems = () =>
      createHash("md5")
        .update(
          [...organization.items.values()]
            .sort((a, b) => a.id - b.id)
            .map((item) => {
              const last = item.revisions.at(-1);
              return `${item.id}/${last.title}/${last.changed}`;
            })
            .join("|"),
        )
        .digest("hex");
    /** The same of a server's copy. */
    const copiedItems = async (index) => {
      const answer = await on.run(
        index,
        "SELECT md5(string_agg(concat_ws('/', id, title, epoch_ms(changed_date)), '|' ORDER BY id)) AS items FROM work_items",
      );
      return answer.error === null ? answer.value : describeError(answer.error);
    };
    const whole = async (after) => {
      const served = servedItems();
      for (const index of [0, 1]) {
        const copied = await copiedItems(index);
        check(
          copied === served,
          `${after}, server ${index} had other work items than the service's ${organization.items.size}: ${copied}, not ${served}`,
        );
      }
    };
    /** Every publication logged by every process there was: its generation, its job, and the log. */
    const publications = () =>
      readdirSync(on.dir)
        .filter((name) => name.endsWith(".log"))
        .flatMap((log) =>
          readFileSync(join(on.dir, log), "utf8")
            .split("\n")
            .filter((line) => line.includes("Published a synced source's copy."))
            .map((line) => {
              const { generation, jobId } = JSON.parse(line);
              return { generation, jobId, log };
            }),
        );
    /** Whether server `index`, as it runs now, published `generation` for the job `jobId`. */
    const publishedBy = (index, generation, jobId) =>
      publications().some(
        (each) =>
          each.generation === generation &&
          each.jobId === jobId &&
          join(on.dir, each.log) === on.servers[index].log,
      );
    /**
     * Has server `index` run a sync of the second data source, asked for now
     * while the other server is suspended: it looked for jobs, and was given
     * this one past `left`, which was asked for earlier.
     */
    const looksForJobs = async (index, left) => {
      const { jobId } = await post(index, "sync", plain);
      await until(
        async () => (await job(jobId))?.status === "done",
        60_000,
        `Server ${index} ran no sync asked for after the one it leaves alone.`,
      );
      const { status, attempts } = await job(left);
      return status === "queued" && attempts === 0;
    };

    await published(1, 120_000);
    await start(1);
    await whole("After the first sync");
    let generation = 1;

    // A round's next pass is the server's that has its copy, though it does not look for it yet.
    for (const pausedMs of [7_000, 15_000]) {
      changeItems();
      standIn.options.delayMs = 400;
      const sent = standIn.requests.length;
      const { jobId: stopped } = await post(0, "sync");
      await until(
        async () => (await copy()).working !== null && standIn.requests.length >= sent + 3,
        60_000,
        "The pass to stop never began.",
      );
      await post(0, "sync/stop");
      const left = await until(
        async () => {
          const row = await copy();
          return row.claim === null && row.working !== null ? row : null;
        },
        60_000,
        "The stopped pass kept no copy to go on with.",
      );
      // Its job's end is written after: until then a sync asked for is the one that ends.
      await until(
        async () => (await job(stopped)).status !== "running",
        60_000,
        "The stopped pass's job never ended.",
      );
      standIn.options.delayMs = 0;
      const holder = on.servers.findIndex(({ pid }) => left.working.server.includes(`:${pid}:`));
      const other = 1 - holder;
      await on.signal(holder, "SIGSTOP");
      const { jobId } = await post(other, "sync");
      const leftAtOnce = await looksForJobs(other, jobId);
      await sleep(pausedMs);
      const members = await on.current();
      const leftAfter = await looksForJobs(other, jobId);
      const meanwhile = await copy();
      check(
        leftAtOnce &&
          leftAfter &&
          meanwhile.generation === generation &&
          meanwhile.claim === null &&
          meanwhile.working?.file === left.working.file,
        `Server ${other} took the round of server ${holder}, suspended for ${pausedMs / 1000} s`,
      );
      await on.signal(holder, "SIGCONT");
      generation++;
      const row = await published(generation, 120_000);
      check(
        publishedBy(holder, generation, jobId) && row.last_run.note === undefined,
        `Generation ${generation} was not gone on with on server ${holder}: ${JSON.stringify(row.last_run)}`,
      );
      await whole(`After generation ${generation}`);
      lines.push(
        `server ${holder} had half a copy and was suspended for ${pausedMs / 1000} s (${members} of 2 servers up as it woke, load ${load()}), while server ${other} ran two syncs asked for later and ${leftAtOnce && leftAfter ? "left this one" : "TOOK this one"}; generation ${generation} was published by server ${publishedBy(holder, generation, jobId) ? holder : other}${row.last_run.note ? `, which said: ${row.last_run.note}` : ", going on with it"}`,
      );
    }

    /**
     * Starts a sync and waits for the server that puts its copy in the
     * shared folder, half way: which server, the sync's job, the file, and
     * how much of it is there.
     */
    const transfer = async () => {
      changeItems();
      writeFileSync(holding, "");
      const { jobId } = await post(0, "sync");
      const found = await until(
        () => {
          for (const [index, { pid }] of on.servers.entries()) {
            const held = join(hold, `held-transfer-${pid}`);
            if (existsSync(held)) return { index, held, file: readFileSync(held, "utf8") };
          }
          return null;
        },
        120_000,
        "No server came to put its copy in the shared folder.",
      );
      const made = filesIn(disk(found.index)).find(
        (path) => basename(path) === basename(found.file),
      );
      const [there, all] = [found.file, made].map((path) =>
        path !== undefined && existsSync(path) ? statSync(path).size : 0,
      );
      check(there > 0 && there < all, `A copy held half way had ${there} of its ${all} bytes`);
      return { ...found, jobId, there, all };
    };
    /** Ends the hold; the server suspended or killed in it does not see it go. */
    const letTransfersGo = (held) => {
      rmSync(holding);
      rmSync(held);
    };

    // Suspended there past its lease as a member, not past its job's: it publishes once it wakes.
    const paused = await transfer();
    await on.signal(paused.index, "SIGSTOP");
    letTransfersGo(paused.held);
    await sleep(15_000);
    check((await copy()).generation === generation, "A copy was published by no one's hand");
    await on.signal(paused.index, "SIGCONT");
    generation++;
    await published(generation, 120_000);
    check(
      publishedBy(paused.index, generation, paused.jobId),
      `Generation ${generation} was not published by server ${paused.index}, which had it`,
    );
    await whole(`After generation ${generation}`);
    lines.push(
      `server ${paused.index} was suspended for 15 s with ${paused.there} of a copy's ${paused.all} bytes in the shared folder; generation ${generation} was published by server ${publishedBy(paused.index, generation, paused.jobId) ? paused.index : 1 - paused.index}`,
    );

    // Suspended there past its job's lease: the other server is given the job and makes the copy
    // again, slowly, and the first wakes meanwhile.
    const late = await transfer();
    const taker = 1 - late.index;
    await on.signal(late.index, "SIGSTOP");
    const lateAt = Date.now();
    letTransfersGo(late.held);
    standIn.options.delayMs = 500;
    await until(
      async () => {
        const row = await job(late.jobId);
        return row.status === "running" && row.locked_by.includes(`:${on.servers[taker].pid}:`);
      },
      240_000,
      `Server ${taker} never took the sync over.`,
    );
    const tookOverAfter = Math.round((Date.now() - lateAt) / 1000);
    const sentBefore = standIn.requests.length;
    await until(
      () => standIn.requests.length >= sentBefore + 3,
      60_000,
      `Server ${taker} read nothing.`,
    );
    const whileItReads = await copy();
    await on.signal(late.index, "SIGCONT");
    const saidLost = await until(
      () => on.logOf(late.index).includes("another sync took it over"),
      60_000,
      "",
    ).catch(() => false);
    const [asItWoke, stillRuns] = [await copy(), await job(late.jobId)];
    check(
      saidLost &&
        stillRuns.status === "running" &&
        asItWoke.generation === generation &&
        asItWoke.claim === whileItReads.claim,
      `Server ${late.index}, awake while server ${taker} read: ${saidLost ? "said" : "DID NOT SAY"} that its sync was taken over, the job ${stillRuns.status}, generation ${asItWoke.generation}, the claim ${asItWoke.claim === whileItReads.claim ? "as it was" : "changed"}`,
    );
    standIn.options.delayMs = 0;
    generation++;
    const taken = await published(generation, 180_000);
    check(
      publishedBy(taker, generation, late.jobId) && typeof taken.last_run.note === "string",
      `Generation ${generation} was not begun again by server ${taker}: ${JSON.stringify(taken.last_run)}`,
    );
    await whole(`After generation ${generation}`);
    lines.push(
      `server ${late.index} was suspended with ${late.there} of a copy's ${late.all} bytes in the shared folder; server ${taker} was given its job after ${tookOverAfter} s (load ${load()}); server ${late.index}, awake while server ${taker} read, published nothing; generation ${generation} was published by server ${taker} for the same job, which said: ${taken.last_run.note}`,
    );

    // Killed there: the other begins the copy again once the job's lease has run out.
    const killed = await transfer();
    await on.signal(killed.index, "SIGKILL");
    const killedAt = Date.now();
    letTransfersGo(killed.held);
    check(existsSync(killed.file), "The killed server left no copy cut short");
    generation++;
    const again = await published(generation, 300_000);
    check(
      publishedBy(1 - killed.index, generation, killed.jobId) &&
        typeof again.last_run.note === "string",
      `Generation ${generation} was not begun again by server ${1 - killed.index}: ${JSON.stringify(again.last_run)}`,
    );
    lines.push(
      `server ${killed.index} was killed with ${killed.there} of a copy's ${killed.all} bytes in the shared folder; generation ${generation} was published by server ${1 - killed.index} ${Math.round((Date.now() - killedAt) / 1000)} s later, which said: ${again.last_run.note}`,
    );

    // Everything is made old, and each server tidies the shared folder and its own disk as it starts.
    await on.signal(1 - killed.index, "SIGTERM");
    const shared = join(on.dir, "data", "synced", id);
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    for (const path of [shared, disk(0), disk(1)].flatMap(filesIn)) utimesSync(path, old, old);
    await start(0);
    await start(1);
    await whole(`After generation ${generation}`);
    const { file, superseded } = await copy();
    const named = new Set(
      [file, ...superseded.files.map((each) => each.file)].flatMap((each) => [
        join(shared, each),
        join(shared, `${each}.json`),
      ]),
    );
    const strays = () => [
      ...filesIn(shared).filter((path) => !named.has(path)),
      ...filesIn(disk(0)),
      ...filesIn(disk(1)),
    ];
    await until(() => strays().length === 0, 60_000, "").catch(() => undefined);
    check(strays().length === 0, `Left behind: ${strays().join(", ")}`);
    const all = publications();
    const [generations, jobs] = [
      new Set(all.map((each) => each.generation)),
      new Set(all.map((each) => each.jobId)),
    ];
    const onceEach =
      all.length === generation && generations.size === generation && jobs.size === generation;
    check(onceEach, `Published: ${JSON.stringify(all)}`);
    lines.push(
      `${generations.size} generations by ${jobs.size} jobs, ${onceEach ? "each published once, one a job" : `published as ${JSON.stringify(all)}`}; the service's ${organization.items.size} work items on server 0 (${await copiedItems(0)}) and server 1 (${await copiedItems(1)}), as the service has them (${servedItems()}); ${strays().length} files left that nothing names`,
    );
    return { ok: failures.length === 0, lines: [...lines, ...failures.map((each) => `  ${each}`)] };
  } finally {
    await on.close(keep);
    await standIn.stop();
  }
}

/** Rows a side of the combining step that takes several seconds alone (two threads). */
const COMBINED_ROWS = 100_000;

/**
 * A question over two data sources (two PostgreSQL data sources on the
 * installation's source database) on two servers, each server stopped in
 * the middle of it: while an input runs at its source, which the other
 * server's same question waits on, and while it combines.
 */
async function combined(url, keep) {
  const on = await installation(url, "combined");
  const lines = [];
  let ok = true;
  // Room for both inputs of the combining step below.
  const env = { NOVI_COMBINE_MAX_VALUES: String(4 * COMBINED_ROWS) };
  try {
    await on.sourceSql(`
      create table orders (id int primary key, customer_id int not null);
      insert into orders select i, i from generate_series(1, ${COMBINED_ROWS}) i;
      create table customers (id int primary key);
      insert into customers select i from generate_series(1, ${COMBINED_ROWS}) i;
      create function pause(seconds double precision) returns boolean
        language plpgsql volatile as $$ begin perform pg_sleep(seconds); return true; end $$;
      -- Its statement runs 30 s, once, whatever reads it.
      create view slow_orders as
        with paused as materialized (select pause(30) as paused)
        select o.id, o.customer_id from orders o, paused where o.id <= 100;
    `);
    await on.start(0, { env });
    await on.start(1, { env });
    await on.setUpAdmin();
    const sources = {};
    for (const name of ["Orders", "Customers"]) {
      sources[name] = await on.addSource({
        name,
        engine: "postgres",
        settings: on.sourceSettings(),
        statementLimit: 4,
        cacheTtlSeconds: 600,
        profiling: false,
        access: "query",
      });
    }
    await on.tablesOf(sources.Orders, ["orders", "slow_orders"]);
    await on.tablesOf(sources.Customers, ["customers"]);
    const column = (name, join) => ({ type: "column", name, ...(join ? { join } : {}) });
    const call = (fn, args) => ({ type: "call", fn, args });
    const question = (table, on) => ({
      type: "structured",
      version: 1,
      datasourceId: sources.Orders,
      source: { type: "table", schema: "public", table },
      stages: [
        {
          joins: [
            {
              alias: "c",
              strategy: "inner",
              source: {
                type: "table",
                datasourceId: sources.Customers,
                schema: "public",
                table: "customers",
              },
              on,
            },
          ],
          aggregations: [{ name: "n", expr: call("count", []) }],
        },
      ],
    });
    const same = call("=", [column("customer_id"), column("id", "c")]);
    const answered = (answer) =>
      answer.error
        ? `refused: ${describeError(answer.error)}`
        : `answered ${answer.value} after ${answer.ms} ms`;

    // 1. Stopped while an input runs: the other server, waiting on that input, takes it over.
    {
      const slow = question("slow_orders", same);
      const began = Date.now();
      const runner = on.ask(0, slow);
      await until(
        async () => (await on.activeWith("slow_orders")) === 1,
        10_000,
        "The slow input did not start.",
      );
      await sleep(1_000);
      const waiter = on.ask(1, slow);
      await sleep(19_000);
      const exit = await on.signal(0, "SIGTERM");
      let most = 0;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          most = Math.max(most, await on.activeWith("slow_orders"));
          await sleep(100);
        }
      })();
      const answer = await waiter;
      sampling = false;
      await sampler;
      const ran = await runner;
      const passed = answer.error === null && Number(answer.value) === 100 && most <= 1;
      ok &&= passed;
      lines.push(
        `SIGTERM to a server 20 s into an input of 30 s that the other server's same question waits on (load ${load()}): it ended ${JSON.stringify({ code: exit?.code, signal: exit?.signal })} in ${exit?.tookMs} ms; its client was told ${ran.error ? describeError(ran.error) : "the answer"}`,
        `  the waiter, ${Math.round((Date.now() - began) / 1000)} s old, was ${answered(answer)}; the most of that input's statements running at once after the signal: ${most} (at most 1)`,
        `  the waiter's server logged: ${JSON.stringify(on.warnings(1))}`,
      );
    }

    // 2. Stopped, then killed, while it combines: it ends at once; the other server answers.
    const heavy = question(
      "orders",
      call("or", [
        same,
        call("=", [
          call("+", [column("customer_id"), { type: "literal", value: 1 }]),
          column("id", "c"),
        ]),
      ]),
    );
    const expected = 2 * COMBINED_ROWS - 1;
    // Alone, on the other server: its inputs run and are kept, so the runs below read them kept.
    const alone = await on.ask(1, heavy);
    const aloneOk = alone.error === null && Number(alone.value) === expected;
    ok &&= aloneOk;
    lines.push(
      `the question combining ${COMBINED_ROWS} rows a side, alone on server 1: ${answered(alone)}`,
    );
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      if (on.servers[0].exited) await on.start(0, { env });
      const runner = on.ask(0, heavy);
      // Its inputs are read kept in well under a second; past three, it combines.
      await sleep(3_000);
      const atSignal = await on.activeWith('"orders"');
      const exit = await on.signal(0, signal);
      const ran = await runner;
      const after = await on.ask(1, heavy);
      const logged = signal === "SIGTERM" ? on.warnings(0) : [];
      // Ended well before the combining step could have: it was stopped, not finished.
      const passed =
        aloneOk &&
        exit?.tookMs !== null &&
        exit.tookMs < Math.max(1_000, alone.ms - 3_000) / 2 &&
        ran.error !== null &&
        atSignal === 0 &&
        logged.length === 0 &&
        after.error === null &&
        Number(after.value) === expected;
      ok &&= passed;
      lines.push(
        `${signal} to server 0 three seconds into the same question, its inputs read kept and none running at its source (${atSignal}) (load ${load()}): it ended ${JSON.stringify({ code: exit?.code, signal: exit?.signal })} in ${exit?.tookMs} ms; its client was told ${ran.error ? describeError(ran.error) : "the answer"}`,
        ...(signal === "SIGTERM" ? [`  server 0 logged: ${JSON.stringify(logged)}`] : []),
        `  server 1, asked after: ${answered(after)}`,
      );
    }
    return { ok, lines };
  } finally {
    await on.close(keep);
  }
}

/**
 * Server 0 runs a statement of 30 s and server 1 waits on it; 20 s in,
 * server 0 gets `signal`. The waiter takes the statement over and answers.
 */
async function takeover(url, keep, signal) {
  const on = await installation(url, `takeover-${signal.toLowerCase()}`);
  try {
    await on.start(0);
    await on.start(1);
    await on.setUp({ statementLimit: 2 });
    const checks = await new pg.Client({ connectionString: url });
    await checks.connect();
    const { rows } = await checks.query(
      "select current_setting('server_version_num')::int >= 140000 as checks from pg_settings limit 1",
    );
    await checks.end();
    const checksClients = rows[0]?.checks === true;
    const text = on.probe(30, `takeover-${signal}`);
    const began = Date.now();
    const runner = on.run(0, text);
    await sleep(1_000);
    const waiter = on.run(1, text);
    await sleep(19_000);
    const exit = await on.signal(0, signal);
    let most = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        most = Math.max(most, (await on.active()).length);
        await sleep(100);
      }
    })();
    const answer = await waiter;
    sampling = false;
    await sampler;
    const ran = await runner;
    // Two at once only where a killed server's statement runs on in an engine that does not
    // check for dead clients.
    const allowed = signal === "SIGKILL" && !checksClients ? 2 : 1;
    const ok = answer.error === null && most <= allowed;
    return {
      ok,
      lines: [
        `${signal} to a server 20 s into a statement of 30 s that another server waits on (load ${load()}): it ended ${JSON.stringify({ code: exit?.code, signal: exit?.signal })} in ${exit?.tookMs} ms; its client was told ${ran.error ? describeError(ran.error) : "the answer"}`,
        `  the waiter, ${Math.round((Date.now() - began) / 1000)} s old, was ${answer.error ? `refused: ${describeError(answer.error)}` : `answered after ${answer.ms} ms`}; the most such statements running at once after the signal: ${most} (at most ${allowed}${checksClients ? "; PostgreSQL ends a dead client's statement" : ""})`,
        `  the waiter's server logged: ${JSON.stringify(on.warnings(1))}`,
      ],
    };
  } finally {
    await on.close(keep);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const keep = args.includes("--keep");
  const onlyAt = args.indexOf("--only");
  const names =
    onlyAt >= 0 ? (args[onlyAt + 1] ?? "").split(",").filter(Boolean) : Object.keys(CHECKS);
  const unknown = names.filter((name) => !(name in CHECKS));
  if (unknown.length > 0) {
    console.error(
      `No such check: ${unknown.join(", ")}. Checks: ${Object.keys(CHECKS).join(", ")}.`,
    );
    process.exit(2);
  }
  const lanesAt = args.indexOf("--lanes");
  const lanes = lanesAt >= 0 ? Number(args[lanesAt + 1]) : 4;
  if (!Number.isInteger(lanes) || lanes < 1) {
    console.error("--lanes takes how many checks run at the same time: 1 or more.");
    process.exit(2);
  }
  const provided = {};
  await startPostgres({ provide: (key, value) => Object.assign(provided, { [key]: value }) });
  const { url, reason, version } = provided.postgres;
  if (url === null) {
    console.log(`Skipped: ${reason}`);
    return 0;
  }
  console.log(`On ${version ?? "the PostgreSQL server NOVI_TEST_POSTGRES_URL names"}.`);
  let failed = 0;
  try {
    const waiting = lanes > 1 ? names.toReversed() : [...names];
    const lane = async () => {
      const name = waiting.shift();
      if (name === undefined) return;
      const began = Date.now();
      let outcome;
      try {
        outcome = await CHECKS[name](url, keep);
      } catch (error) {
        outcome = { ok: false, lines: [String(error?.stack ?? error)] };
      }
      if (!outcome.ok) failed++;
      console.log(
        `${outcome.ok ? "ok  " : "FAIL"} ${name} (${Math.round((Date.now() - began) / 1000)} s)`,
      );
      for (const line of outcome.lines) console.log(`     ${line}`);
      await lane();
    };
    await Promise.all(Array.from({ length: lanes }, lane));
  } finally {
    await stopPostgres();
  }
  return failed === 0 ? 0 : 1;
}

const ending = () => {
  for (const child of started) {
    try {
      process.kill(child.pid, "SIGCONT");
      process.kill(child.pid, "SIGKILL");
    } catch {
      // Already ended.
    }
  }
};
process.on("exit", ending);
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]) {
  process.on(signal, () => {
    ending();
    stopPostgres().finally(() => process.exit(code));
  });
}

process.exitCode = await main();
