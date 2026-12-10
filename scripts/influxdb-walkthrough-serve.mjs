#!/usr/bin/env node
// Serves a real InfluxDB 3 Core for the InfluxDB walkthrough
// (apps/web/scripts/walkthroughs/admin-influxdb.steps), with a `sensors`
// database holding a `cpu` table: started from the binary the tests use
// (influxdb-test-server.mjs, which says where it is looked for), on a port
// of its own, its data in a folder under `tmp/` that is removed when it
// stops.
//
//   node scripts/influxdb-walkthrough-serve.mjs --base <url>
//
// It prints the `export NAME=value` lines the steps read, then `ready`; it
// stops the server by its process id when it is stopped itself. Without the
// binary it prints `skip` and why, and the walkthrough is skipped, as the
// tests are.

import { setup, teardown } from "./influxdb-test-server.mjs";

const provided = {};
await setup({ provide: (key, value) => Object.assign(provided, { [key]: value }) });
const { url, token, reason } = provided.influxdb;
if (url === null) {
  console.log(`skip ${reason}`);
  process.exit(0);
}

const stop = () => teardown().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

/** Sends one request to the server's API as its administrator. */
async function api(method, path, body) {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
}

try {
  await api("POST", "/api/v3/configure/database", { db: "sensors" });
  await api("POST", "/api/v3/configure/table", {
    db: "sensors",
    table: "cpu",
    tags: ["host"],
    fields: [{ name: "usage", type: "float64" }],
  });
  // A day of readings from three hosts, one an hour.
  const start = Date.parse("2026-03-01T00:00:00Z");
  const lines = [];
  for (let hour = 0; hour < 24; hour++) {
    for (const [index, host] of ["alpha", "beta", "gamma"].entries()) {
      const usage = 20 + index * 15 + (hour % 6) * 3.5;
      lines.push(`cpu,host=${host} usage=${usage} ${(start + hour * 3_600_000) * 1_000_000}`);
    }
  }
  await api("POST", "/api/v3/write_lp?db=sensors&precision=nanosecond", lines.join("\n"));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  await teardown();
  process.exit(1);
}

console.log(`export NOVI_WALKTHROUGH_INFLUXDB_PORT=${new URL(url).port}`);
console.log(`export NOVI_WALKTHROUGH_INFLUXDB_TOKEN=${token}`);
console.log("ready");
