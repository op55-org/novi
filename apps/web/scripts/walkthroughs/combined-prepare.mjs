#!/usr/bin/env node
// Prepares a running Novi for the walkthrough of a question over two data
// sources (combined.steps): writes a CSV file of the shop's sales channels
// and the marketing team that runs each into the data directory's `files`
// folder, adds a DuckDB data source "Marketing" that reads it, beside the
// sample data, which everyone may query as they may the sample, and waits
// until its tables are read.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/combined-prepare.mjs --base <url> --data-dir <dir>
//
//   --base <url>       the running app, as the browser opens it
//   --data-dir <dir>   the server's NOVI_DATA_DIR
//
// Running it again rewrites the file and keeps the data source added.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SOURCE = "Marketing";
/** How long the data source's tables may take to be read, in milliseconds. */
const READ_TIMEOUT_MS = 60_000;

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

/** The sample shop's sales channels, as its orders name them, with the team and budget of each. */
function writeChannels(folder) {
  const rows = [
    "channel,team,monthly_budget_eur",
    "Website,Growth,12000.00",
    "Mobile app,Product,8000.00",
    "Marketplace,Partnerships,5000.00",
    "Social,Brand,6500.00",
  ];
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "channels.csv");
  writeFileSync(path, `${rows.join("\n")}\n`);
  return path;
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
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = response.headers.getSetCookie();
    if (set.length > 0) cookie = set.map((line) => line.split(";")[0]).join("; ");
    const json = await response.json().catch(() => ({}));
    return { response, json };
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password) {
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  }
  const file = writeChannels(join(options.dataDir, "files", "marketing"));
  const send = client(options.base);
  const signIn = await send("POST", "/api/v1/auth/sign-in", { email, password });
  if (!signIn.response.ok) throw new Error(`Signing in failed: ${JSON.stringify(signIn.json)}`);

  const listed = async () => {
    const { response, json } = await send("GET", "/api/v1/datasources");
    if (!response.ok) throw new Error(`Listing data sources failed: ${JSON.stringify(json)}`);
    return json.datasources.find((source) => source.name === SOURCE);
  };
  if ((await listed()) === undefined) {
    const created = await send("POST", "/api/v1/datasources", {
      name: SOURCE,
      engine: "duckdb",
      settings: { dataFiles: file },
      // Everyone may query it, as the sample data.
      access: "query",
    });
    if (!created.response.ok) {
      throw new Error(`Adding ${SOURCE} failed: ${JSON.stringify(created.json)}`);
    }
  }
  const until = Date.now() + READ_TIMEOUT_MS;
  for (;;) {
    const source = await listed();
    const status = source?.sync.status;
    if (status === "ok") break;
    if (status === "failed") throw new Error(`Reading ${SOURCE}'s tables failed.`);
    if (Date.now() > until) throw new Error(`${SOURCE}'s tables were not read in time.`);
    await new Promise((done) => setTimeout(done, 500));
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
