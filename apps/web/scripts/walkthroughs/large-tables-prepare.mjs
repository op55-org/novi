#!/usr/bin/env node
// Prepares a running Novi for the large tables walkthrough
// (large-tables.steps and large-tables-phone.steps): writes a SQLite file
// of 300,000 events into the data directory's `files` folder, adds it as
// the data source "Shop events", and saves "Every event", a question that
// shows its table whole, in the administrator's own collection. Prints the
// question as an `export NAME=value` line for the steps.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/large-tables-prepare.mjs --base <url> --data-dir <dir>
//
//   --base <url>       the running app, as the browser opens it
//   --data-dir <dir>   the server's NOVI_DATA_DIR
//
// Running it again keeps the file, the data source and the question.

import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SOURCE = "Shop events";
const QUESTION = "Every event";
const TABLE = "events";
const ROWS = 300_000;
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
  const regions = ["North", "South", "East", "West", "Coast", "Islands"];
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
      regions[Math.floor(random() * regions.length)],
      amount,
    );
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
  const items = must(
    await admin("GET", `/api/v1/collections/${collectionId}/items`),
    "Listing the collection",
  ).items;
  const saved = items.find(
    (item) => item.type === "question" && item.name === QUESTION && !item.archived,
  );
  const question =
    saved ??
    must(
      await admin("POST", "/api/v1/questions", {
        name: QUESTION,
        collectionId,
        query: {
          type: "structured",
          version: 1,
          datasourceId: source.id,
          source: { type: "table", schema: null, table: TABLE },
          stages: [{}],
        },
        visualization: { type: "table", settings: {} },
      }),
      `Saving ${QUESTION}`,
    );
  console.log(`export LARGE_QUESTION=${question.id}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
