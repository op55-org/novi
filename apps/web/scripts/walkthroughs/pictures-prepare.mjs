#!/usr/bin/env node
// Prepares a running Novi for pictures.steps: saves a question drawn as
// bars split by a grouping (so its picture has a legend) with a setting
// saved as the wrong kind (so it says a notice), and a dashboard showing
// it on a card with a title of its own. Prints their ids for the steps.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/pictures-prepare.mjs --base <url>
//
//   --base <url>   the running app, as the browser opens it

import { randomUUID } from "node:crypto";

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

/** The question: orders by status, split by channel, drawn as bars. */
function question(datasourceId, collectionId) {
  return {
    name: "Orders by status and channel",
    collectionId,
    query: {
      type: "structured",
      version: 1,
      datasourceId,
      source: { type: "table", schema: null, table: "orders" },
      stages: [
        {
          breakouts: [
            { name: "status", expr: { type: "column", name: "status" } },
            { name: "channel", expr: { type: "column", name: "channel" } },
          ],
          aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }],
        },
      ],
    },
    visualization: {
      type: "bar",
      // A title saved as a number cannot be used: the chart says so, in its picture too.
      settings: { x: "status", series: "channel", title: 7 },
    },
  };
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

  const saved = (
    await send(base, cookie, "POST", "/api/v1/questions", question(sample.id, collectionId))
  ).json;
  const made = (
    await send(base, cookie, "POST", "/api/v1/dashboards", { name: "Pictures", collectionId })
  ).json;
  const dashboard = (
    await send(base, cookie, "PUT", `/api/v1/dashboards/${made.id}`, {
      revision: made.revision,
      name: made.name,
      description: made.description,
      parameters: [],
      tabs: [],
      cards: [
        {
          id: randomUUID(),
          tabId: null,
          kind: "question",
          questionId: saved.id,
          x: 0,
          y: 0,
          w: 12,
          h: 8,
          overrides: { title: "Orders on the dashboard" },
        },
      ],
    })
  ).json;
  console.log(`export NOVI_WALKTHROUGH_PICTURE_QUESTION=${saved.id}`);
  console.log(`export NOVI_WALKTHROUGH_PICTURE_DASHBOARD=${dashboard.id}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
