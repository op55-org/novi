#!/usr/bin/env node
// Prepares a running Novi for the InfluxQL walkthrough (influxdb-sql.steps):
// an InfluxDB data source, "Sensors", on the InfluxDB 3 Core that
// scripts/influxdb-walkthrough-serve.mjs serves (its port and token are
// given by the walkthrough runner as that program printed them), synced.
// A source of that name left by an earlier run is removed first, since the
// InfluxDB it pointed at is gone.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//   NOVI_WALKTHROUGH_INFLUXDB_PORT=... NOVI_WALKTHROUGH_INFLUXDB_TOKEN=... \
//     node scripts/walkthroughs/influxdb-sql-prepare.mjs --base <url>

const NAME = "Sensors";
/** How long its first sync may take, in milliseconds. */
const SYNC_TIMEOUT_MS = 60_000;

function parseArgs(argv) {
  const options = { base: null };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === "--base" && value) options.base = value.replace(/\/$/, "");
    else throw new Error(`Unknown or incomplete option ${argv[i]}.`);
    i++;
  }
  if (!options.base) throw new Error("Give --base.");
  return options;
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
  const { base } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  const port = Number(process.env.NOVI_WALKTHROUGH_INFLUXDB_PORT);
  const token = process.env.NOVI_WALKTHROUGH_INFLUXDB_TOKEN;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  if (!Number.isInteger(port) || !token)
    throw new Error("Set NOVI_WALKTHROUGH_INFLUXDB_PORT and NOVI_WALKTHROUGH_INFLUXDB_TOKEN.");
  const admin = client(base);
  must(await admin("POST", "/api/v1/auth/sign-in", { email, password }), "Signing in");

  const listed = must(await admin("GET", "/api/v1/datasources"), "Listing data sources");
  for (const old of listed.datasources.filter((source) => source.name === NAME)) {
    must(await admin("DELETE", `/api/v1/datasources/${old.id}`), "Removing the old source");
  }
  const added = must(
    await admin("POST", "/api/v1/datasources", {
      name: NAME,
      engine: "influxdb",
      settings: { host: "127.0.0.1", port, database: "sensors", token, tls: "disable" },
      profiling: false,
      access: "query",
    }),
    "Adding the InfluxDB source",
  );

  const deadline = Date.now() + SYNC_TIMEOUT_MS;
  for (;;) {
    const read = must(await admin("GET", `/api/v1/datasources/${added.id}`), "Reading it");
    if (read.sync.status === "ok") break;
    if (read.sync.status === "failed") throw new Error(`Its sync failed: ${read.sync.lastError}`);
    if (Date.now() > deadline) throw new Error(`Its sync did not finish: ${read.sync.status}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.log(`export INFLUXDB_SOURCE_ID=${added.id}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
