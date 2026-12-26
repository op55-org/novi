#!/usr/bin/env node
// Prepares a running Novi for the time and place charts walkthrough
// (time-and-place-charts.mjs): writes a small SQLite file into the data
// directory's `files` folder, adds it as the data source "Workshop", and
// saves in the administrator's own collection six questions, each still a
// table, for the walkthrough to draw as a calendar (twice, one for each
// layout), a timeline, a before and after of two numbers and of one number
// in two years, and a map of countries. It also saves "Time and place", a
// dashboard with a card of each at the least size a chart's card has.
// Prints the questions and the dashboard as `export NAME=value` lines.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/time-and-place-charts-prepare.mjs --base <url> --data-dir <dir>
//
//   --base <url>       the running app, as the browser opens it
//   --data-dir <dir>   the server's NOVI_DATA_DIR
//
// Running it again keeps the file and the data source, and saves the
// questions and the dashboard anew, as tables again.

import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SOURCE = "Workshop";
/** How long the new data source's first sync may take, in milliseconds. */
const SYNC_TIMEOUT_MS = 60_000;
/** The least size a chart's card has on a dashboard of 24 columns. */
const LEAST = { w: 4, h: 3 };

/** The day of 2025 with no orders, which a calendar leaves empty. */
const CLOSED = "2025-12-25";
/** A number for each day of 2025 but one: `[day, orders]`, more of them on some weekdays. */
export const DAYS = Array.from({ length: 365 }, (_, n) => {
  const day = new Date(Date.UTC(2025, 0, 1 + n));
  return [
    day.toISOString().slice(0, 10),
    30 + ((n * 37) % 41) + 12 * day.getUTCDay() + Math.floor(n / 9),
  ];
}).filter(([day]) => day !== CLOSED);
/** `[task, team, state, starts on, ends on]`; two of Build's pieces overlap. */
export const WORK = [
  ["Interviews", "Research", "Done", "2025-01-06", "2025-02-14"],
  ["Survey", "Research", "Done", "2025-03-03", "2025-04-11"],
  ["Prices", "Research", "Under way", "2025-07-01", "2025-09-12"],
  ["Sketches", "Design", "Done", "2025-02-03", "2025-03-21"],
  ["Wireframes", "Design", "Done", "2025-03-24", "2025-06-06"],
  ["Pictures", "Design", "Planned", "2025-08-18", "2025-11-07"],
  ["Checkout", "Build", "Under way", "2025-04-14", "2025-08-29"],
  ["Search", "Build", "Under way", "2025-06-09", "2025-10-03"],
  ["Payments", "Build", "Planned", "2025-10-13", "2025-12-19"],
];
/** `[shop, last year, this year]`: rises, falls, and one that stayed. */
export const SHOPS = [
  ["Bergen", 41000, 52000],
  ["Oslo", 88000, 79500],
  ["Lund", 23500, 31250],
  ["Turku", 36000, 36000],
  ["Aarhus", 64000, 47000],
  ["Tartu", 12000, 18500],
];
/** `[category, revenue in 2024, revenue in 2025]`. */
export const CATEGORIES = [
  ["Books", 48000, 61000],
  ["Games", 72000, 58000],
  ["Garden", 31000, 45500],
  ["Kitchen", 90000, 97250],
  ["Music", 27000, 19000],
  ["Toys", 54000, 66000],
];
/** `[country, orders, revenue]`; the last is no country a map knows. */
export const COUNTRIES = [
  ["Germany", 812, 96400],
  ["France", 640, 88120],
  ["United Kingdom", 590, 71904],
  ["Netherlands", 415, 63870],
  ["Poland", 380, 30455],
  ["Spain", 352, 41020],
  ["Italy", 301, 37310],
  ["Sweden", 288, 58640],
  ["Austria", 140, 24215],
  ["Belgium", 126, 19330],
  ["Atlantis", 9, 510],
];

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

function writeFile(path) {
  rmSync(path, { force: true });
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE days (day DATE NOT NULL, orders INTEGER NOT NULL);
    CREATE TABLE work (task TEXT NOT NULL, team TEXT NOT NULL, state TEXT NOT NULL,
      starts_on DATE NOT NULL, ends_on DATE NOT NULL);
    CREATE TABLE shops (shop TEXT NOT NULL, last_year INTEGER NOT NULL, this_year INTEGER NOT NULL);
    CREATE TABLE sales (category TEXT NOT NULL, year TEXT NOT NULL, revenue INTEGER NOT NULL);
    CREATE TABLE exports (country TEXT NOT NULL, orders INTEGER NOT NULL, revenue INTEGER NOT NULL);
    BEGIN`);
  const fill = (table, rows) => {
    const places = rows[0].map(() => "?").join(", ");
    const insert = db.prepare(`INSERT INTO ${table} VALUES (${places})`);
    for (const row of rows) insert.run(...row);
  };
  fill("days", DAYS);
  fill("work", WORK);
  fill("shops", SHOPS);
  fill(
    "sales",
    CATEGORIES.flatMap(([category, before, after]) => [
      [category, "2024", before],
      [category, "2025", after],
    ]),
  );
  fill("exports", COUNTRIES);
  db.exec("COMMIT");
  db.close();
}

/** A client of the API that keeps its session cookie and sends the headers a change needs. */
function client(base) {
  let cookie = "";
  return async function send(method, path, body) {
    const response = await fetch(`${base}/api/v1/${path}`, {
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
    if (!response.ok) throw new Error(`${method} ${path} failed: ${JSON.stringify(json)}`);
    return json;
  };
}

async function main() {
  const { base, dataDir } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password) {
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  }
  const send = client(base);
  await send("POST", "auth/sign-in", { email, password });

  const listed = await send("GET", "datasources");
  let source = listed.datasources.find((each) => each.name === SOURCE);
  if (!source) {
    const folder = join(dataDir, "files", "workshop");
    mkdirSync(folder, { recursive: true });
    const path = join(folder, "workshop.sqlite");
    writeFile(path);
    source = await send("POST", "datasources", {
      name: SOURCE,
      engine: "sqlite",
      settings: { path },
      access: "query",
    });
  }
  const deadline = Date.now() + SYNC_TIMEOUT_MS;
  for (;;) {
    const { sync } = await send("GET", `datasources/${source.id}`);
    if (sync.status === "ok") break;
    if (sync.status === "failed") throw new Error(`Its sync failed: ${sync.lastError}`);
    if (Date.now() > deadline) throw new Error(`Its sync did not finish: ${sync.status}`);
    await new Promise((done) => setTimeout(done, 500));
  }

  const collectionId = (await send("GET", "me")).user.personalCollectionId;
  const column = (name) => ({ type: "column", name });
  const by = (...names) => names.map((name) => ({ name, expr: column(name) }));
  const sum = (name, of) => ({ name, expr: { type: "call", fn: "sum", args: [column(of)] } });
  const save = async (name, table, stage) => {
    const { id } = await send("POST", "questions", {
      name,
      collectionId,
      query: {
        type: "structured",
        version: 1,
        datasourceId: source.id,
        source: { type: "table", schema: null, table },
        stages: [stage],
      },
      visualization: { type: "table", settings: {} },
    });
    return id;
  };
  const daily = { breakouts: by("day"), aggregations: [sum("Orders", "orders")] };
  const questions = {
    WEEKS: await save("Orders a day", "days", daily),
    MONTHS: await save("Orders a day by month", "days", daily),
    WORK: await save("Work by team", "work", {}),
    SHOPS: await save("Shops, last year and this", "shops", {}),
    YEARS: await save("Revenue in two years", "sales", {
      breakouts: by("category", "year"),
      aggregations: [sum("Revenue", "revenue")],
    }),
    COUNTRIES: await save("Orders by country", "exports", {
      breakouts: by("country"),
      aggregations: [sum("Orders", "orders"), sum("Revenue", "revenue")],
    }),
  };

  const name = "Time and place";
  const board = await send("POST", "dashboards", { name, collectionId });
  await send("PUT", `dashboards/${board.id}`, {
    revision: board.revision,
    name,
    description: null,
    parameters: [],
    tabs: [],
    cards: Object.values(questions).map((questionId, n) => ({
      kind: "question",
      id: randomUUID(),
      tabId: null,
      questionId,
      x: n * LEAST.w,
      y: 0,
      ...LEAST,
    })),
  });
  for (const [key, id] of Object.entries(questions)) console.log(`export PLACE_${key}=${id}`);
  console.log(`export PLACE_BOARD=${board.id}`);
}

// The walkthrough reads the rows above from here; only a run of this file prepares anything.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
