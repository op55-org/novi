#!/usr/bin/env node
// Prepares a running Novi for the large tables walkthroughs
// (large-tables.steps, large-pivots.steps and opening-small.steps): writes a SQLite file
// of 300,000 events into the data directory's `files` folder, adds it as
// the data source "Shop events", with 12,000 tickets whose ids are past
// 2^53, and saves in the administrator's own collection "Every event", a
// question that shows its table whole; "Every ticket", the same of the
// tickets; "Tickets by subject" and "Tickets by hundred", pivots of them, the second of 121
// keys across; and "Shop floor", a dashboard with a card of "Every event". Prints the data source, the questions and the dashboard
// as `export NAME=value` lines for the steps.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/large-tables-prepare.mjs --base <url> --data-dir <dir>
//
//   --base <url>       the running app, as the browser opens it
//   --data-dir <dir>   the server's NOVI_DATA_DIR
//
// Running it again keeps the file, the data source, the questions and the
// dashboard, and waits for a sync the walkthrough started to end.

import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { everyItem } from "./every-item.mjs";

const SOURCE = "Shop events";
const QUESTION = "Every event";
const DASHBOARD = "Shop floor";
const TICKETS_QUESTION = "Every ticket";
const TABLE = "events";
const ROWS = 300_000;
const TICKETS = "tickets";
/** More tickets than a run keeps, so the table reads on past them. */
const TICKET_ROWS = 12_000;
/**
 * 2^53: ticket n's id is this and n, a whole number no double holds, and
 * neighbouring ids share one.
 */
const PAST_DOUBLES = 9_007_199_254_740_992n;
/** How long the new data source's first sync may take, in milliseconds. */
const SYNC_TIMEOUT_MS = 60_000;

function parseArgs(argv) {
  const options = { base: null, dataDir: null };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === "--base" && value) options.base = value.replace(/\/$/, "");
    else if (argv[i] === "--data-dir" && value) options.dataDir = resolve(value);
    else throw new Error(`Unknown or incomplete option ${argv[i]}.`);
    i++;
  }
  if (!options.base || !options.dataDir) throw new Error("Give --base and --data-dir.");
  return options;
}

/**
 * The same 300,000 events on every run, a few seconds apart through 2025,
 * written to a file beside the one asked and moved into place once whole,
 * so a run stopped halfway never leaves a short table behind.
 */
function writeFile(path) {
  if (existsSync(path)) return;
  const partial = `${path}.partial`;
  rmSync(partial, { force: true });
  const db = new DatabaseSync(partial);
  db.exec(`CREATE TABLE ${TABLE} (
    id INTEGER PRIMARY KEY,
    happened_at DATETIME NOT NULL,
    kind TEXT NOT NULL,
    region TEXT NOT NULL,
    amount REAL NOT NULL
  )`);
  // Mulberry32, in 32-bit integer arithmetic: a generator whose products pass 2^53 in doubles
  // repeats itself within a few thousand rows, and a sort would show the same row over and over.
  let seed = 11;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const kinds = ["order", "refund", "visit", "signup", "review"];
  // The first group by region spans two jumps of the table's scrollbar.
  const coast = 200_123;
  const regions = ["North", "South", "East", "West", "Islands"];
  const insert = db.prepare(
    `INSERT INTO ${TABLE} (id, happened_at, kind, region, amount) VALUES (?, ?, ?, ?, ?)`,
  );
  let at = Date.parse("2025-01-01T00:00:00Z");
  db.exec("BEGIN");
  for (let id = 1; id <= ROWS; id++) {
    at += 1_000 + Math.floor(random() * 200_000);
    const happenedAt = new Date(at).toISOString().slice(0, 19).replace("T", " ");
    const amount = Math.round((1 + random() * 499) * 100) / 100;
    insert.run(
      id,
      happenedAt,
      kinds[Math.floor(random() * kinds.length)],
      id <= coast ? "Coast" : regions[Math.floor(random() * regions.length)],
      amount,
    );
  }
  db.exec(`CREATE TABLE ${TICKETS} (
    id INTEGER PRIMARY KEY,
    position INTEGER NOT NULL,
    subject TEXT NOT NULL
  )`);
  const ticket = db.prepare(`INSERT INTO ${TICKETS} (id, position, subject) VALUES (?, ?, ?)`);
  for (let position = 1; position <= TICKET_ROWS; position++) {
    ticket.run(PAST_DOUBLES + BigInt(position), position, kinds[position % kinds.length]);
  }
  db.exec("COMMIT");
  // Statistics, as a database someone keeps has: the engine's estimate of the table's rows.
  db.exec(`CREATE INDEX events_happened_at ON ${TABLE} (happened_at)`);
  db.exec("ANALYZE");
  db.close();
  renameSync(partial, path);
}

/** A client of the API that keeps its session cookie and sends the headers a change needs. */
function client(base) {
  let cookie = "";
  return async function send(method, path, body) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        Origin: base,
        "X-Novi-Request": "1",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = response.headers.getSetCookie();
    if (set.length > 0) cookie = set.map((line) => line.split(";")[0]).join("; ");
    const json = await response.json().catch(() => ({}));
    return { status: response.status, ok: response.ok, json };
  };
}

function must(result, what) {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.json)}`);
  return result.json;
}

async function main() {
  const { base, dataDir } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");

  const folder = join(dataDir, "files", "large");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "shop.sqlite");
  writeFile(path);

  const admin = client(base);
  must(await admin("POST", "/api/v1/auth/sign-in", { email, password }), "Signing in");
  const listed = must(await admin("GET", "/api/v1/datasources"), "Listing data sources");
  const source =
    listed.datasources.find((each) => each.name === SOURCE) ??
    must(
      await admin("POST", "/api/v1/datasources", {
        name: SOURCE,
        engine: "sqlite",
        settings: { path },
        access: "query",
        // Off: what the walkthrough reads is read then, and says when the table was opened.
        cacheTtlSeconds: null,
      }),
      `Adding ${SOURCE}`,
    );

  const deadline = Date.now() + SYNC_TIMEOUT_MS;
  for (;;) {
    const read = must(await admin("GET", `/api/v1/datasources/${source.id}`), "Reading it");
    if (read.sync.status === "ok") break;
    if (read.sync.status === "failed") throw new Error(`Its sync failed: ${read.sync.lastError}`);
    if (Date.now() > deadline) throw new Error(`Its sync did not finish: ${read.sync.status}`);
    await new Promise((done) => setTimeout(done, 500));
  }

  const me = must(await admin("GET", "/api/v1/me"), "Reading who is signed in");
  const collectionId = me.user.personalCollectionId;
  const items = await everyItem(
    async (path) => must(await admin("GET", path), "Listing the collection"),
    collectionId,
  );
  const find = (type, name) =>
    items.find((item) => item.type === type && item.name === name && !item.archived);
  const query = (stage, table) => ({
    type: "structured",
    version: 1,
    datasourceId: source.id,
    source: { type: "table", schema: null, table },
    stages: [stage],
  });
  const save = async (name, stage, settings, table = TABLE, type = "table") =>
    find("question", name) ??
    must(
      await admin("POST", "/api/v1/questions", {
        name,
        collectionId,
        query: query(stage, table),
        visualization: { type, settings },
      }),
      `Saving ${name}`,
    );

  const question = await save(QUESTION, {}, {});
  const tickets = await save(TICKETS_QUESTION, {}, {}, TICKETS);
  const column = (name) => ({ type: "column", name });
  /** A pivot of the tickets, each on its own row, by `expr`. */
  const pivoted = (title, name, expr) =>
    save(
      title,
      {
        breakouts: [
          { name: "position", expr: column("position") },
          { name, expr },
        ],
        aggregations: [
          { name: "amount", expr: { type: "call", fn: "sum", args: [column("position")] } },
        ],
      },
      { rows: "position", pivot: name, measures: ["amount"], totals: true },
      TICKETS,
      "pivot",
    );
  const pivot = await pivoted("Tickets by subject", "subject", column("subject"));
  const hundreds = await pivoted("Tickets by hundred", "hundred", {
    type: "call",
    fn: "bin",
    args: [column("position")],
    options: { width: 100 },
  });

  async function card(name, questionId) {
    let dashboard = find("dashboard", name);
    if (!dashboard) {
      const made = must(
        await admin("POST", "/api/v1/dashboards", { name, collectionId }),
        `Making ${name}`,
      );
      must(
        await admin("PUT", `/api/v1/dashboards/${made.id}`, {
          revision: made.revision,
          name: made.name,
          description: null,
          parameters: [],
          tabs: [],
          cards: [
            {
              kind: "question",
              id: crypto.randomUUID(),
              tabId: null,
              questionId,
              x: 0,
              y: 0,
              w: 24,
              h: 8,
            },
          ],
        }),
        `Putting ${questionId} on ${name}`,
      );
      dashboard = made;
    }

    return dashboard;
  }
  const dashboard = await card(DASHBOARD, question.id);
  const board = await card("Tickets", pivot.id);
  console.log(`export LARGE_PIVOT=${pivot.id}`);
  console.log(`export WIDE_PIVOT=${hundreds.id}`);
  console.log(`export PIVOT_BOARD=${board.id}`);
  console.log(`export LARGE_SOURCE=${source.id}`);
  console.log(`export LARGE_QUESTION=${question.id}`);
  console.log(`export LARGE_TICKETS=${tickets.id}`);
  console.log(`export LARGE_DASHBOARD=${dashboard.id}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
