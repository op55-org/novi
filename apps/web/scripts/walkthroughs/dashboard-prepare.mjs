#!/usr/bin/env node
// Prepares a running Novi for the dashboard walkthroughs: saves nine
// questions on the sample data source in the administrator's personal
// collection, for dashboard.steps to put on a dashboard it makes.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/dashboard-prepare.mjs --base <url>
//
//   --base <url>   the running app, as the browser opens it
//
// Running it again reuses the questions it made before.

import { everyItem } from "./every-item.mjs";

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

/** Sends one request with the headers a change needs; returns the JSON answer or throws. */
async function send(base, cookie, method, path, body) {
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
  const json = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(json)}`);
  return { json, response };
}

const column = (name, via) =>
  via ? { type: "column", name, via: [via] } : { type: "column", name };
const call = (fn, args, options) =>
  options ? { type: "call", fn, args, options } : { type: "call", fn, args };

/** The questions, each a structured query on one table of the sample data. */
function questions(datasourceId) {
  const query = (table, stage) => ({
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "table", schema: null, table },
    stages: [stage],
  });
  const count = { name: "count", expr: call("count", []) };
  return [
    { name: "Orders", query: query("orders", { aggregations: [count] }) },
    {
      name: "Revenue",
      query: query("orders", {
        aggregations: [{ name: "sum", expr: call("sum", [column("total")]) }],
      }),
    },
    {
      name: "Orders by month",
      query: query("orders", {
        breakouts: [
          {
            name: "created_at",
            expr: call("time-bucket", [column("created_at")], { unit: "month" }),
          },
        ],
        aggregations: [count],
      }),
    },
    {
      name: "Revenue by channel",
      query: query("orders", {
        breakouts: [{ name: "channel", expr: column("channel") }],
        aggregations: [{ name: "sum", expr: call("sum", [column("total")]) }],
      }),
    },
    {
      name: "Orders by status",
      query: query("orders", {
        breakouts: [{ name: "status", expr: column("status") }],
        aggregations: [count],
      }),
    },
    {
      name: "Items sold by category",
      query: query("order_items", {
        breakouts: [{ name: "category", expr: column("category", "product_id") }],
        aggregations: [{ name: "sum", expr: call("sum", [column("quantity")]) }],
      }),
    },
    {
      name: "Customers by country",
      query: query("customers", {
        breakouts: [{ name: "country", expr: column("country") }],
        aggregations: [count],
      }),
    },
    {
      name: "Average rating by category",
      query: query("reviews", {
        breakouts: [{ name: "category", expr: column("category", "product_id") }],
        aggregations: [{ name: "avg", expr: call("avg", [column("rating")]) }],
      }),
    },
    {
      name: "Latest orders",
      query: query("orders", {
        fields: [
          column("id"),
          column("created_at"),
          column("status"),
          column("channel"),
          column("total"),
        ],
        orderBy: [{ by: column("created_at"), direction: "desc" }],
        limit: 200,
      }),
    },
  ];
}

async function main() {
  const { base } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  const signIn = await send(base, null, "POST", "/api/v1/auth/sign-in", { email, password });
  const cookie = signIn.response.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  const me = (await send(base, cookie, "GET", "/api/v1/me")).json;
  const collectionId = me.user.personalCollectionId;
  const sources = (await send(base, cookie, "GET", "/api/v1/datasources")).json.datasources;
  const sample = sources.find((source) => source.name === "Sample data") ?? sources[0];
  if (!sample)
    throw new Error("There is no data source: start the server on a new data directory.");

  const existing = await everyItem(
    async (path) => (await send(base, cookie, "GET", path)).json,
    collectionId,
  );
  for (const question of questions(sample.id)) {
    if (
      existing.some(
        (item) => item.type === "question" && item.name === question.name && !item.archived,
      )
    )
      continue;
    await send(base, cookie, "POST", "/api/v1/questions", { ...question, collectionId });
  }
  console.log("The questions are ready.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
