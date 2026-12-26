#!/usr/bin/env node
// Prepares a running Novi, as a new installation leaves it, for the
// colleague's walkthrough (colleague.steps): two people who are not
// administrators, Casey, who builds and shares, and Rui, who opens what was
// shared; and two questions Casey saved before, in Casey's own collection,
// for the dashboard Casey makes. Prints the accounts as `export NAME=value`
// lines for the steps.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/colleague-prepare.mjs --base <url>
//
// Running it again keeps the people and the questions it made before.

import { everyItem } from "./every-item.mjs";

const PASSWORD = "walkthrough-colleague";
const PEOPLE = [
  { key: "COLLEAGUE", email: "casey@example.com", name: "Casey Sales" },
  { key: "READER", email: "rui@example.com", name: "Rui Reader" },
];

function parseArgs(argv) {
  const options = { base: null, peopleOnly: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--people-only") {
      options.peopleOnly = true;
      continue;
    }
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

const column = (name) => ({ type: "column", name });
const call = (fn, args, options) =>
  options ? { type: "call", fn, args, options } : { type: "call", fn, args };

/** Casey's earlier questions on the sample orders, each with a time to filter by. */
function questions(datasourceId) {
  const query = (stage) => ({
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "table", schema: null, table: "orders" },
    stages: [stage],
  });
  const count = { name: "count", expr: call("count", []) };
  return [
    {
      name: "Orders by status",
      query: query({
        breakouts: [{ name: "status", expr: column("status") }],
        aggregations: [count],
      }),
      visualization: { type: "bar", settings: {} },
    },
    {
      name: "Revenue",
      query: query({ aggregations: [{ name: "sum", expr: call("sum", [column("total")]) }] }),
      visualization: { type: "number", settings: {} },
    },
  ];
}

async function main() {
  const { base, peopleOnly } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  const admin = client(base);
  must(await admin("POST", "/api/v1/auth/sign-in", { email, password }), "Signing in");

  const listed = must(await admin("GET", "/api/v1/users"), "Listing people").users;
  for (const person of PEOPLE) {
    if (!listed.some((user) => user.email === person.email)) {
      const created = must(
        await admin("POST", "/api/v1/users", { email: person.email, name: person.name }),
        `Adding ${person.name}`,
      );
      const token = new URL(created.invitation.url).hash.replace(/^#token=/, "");
      must(
        await client(base)("POST", "/api/v1/auth/link/complete", { token, password: PASSWORD }),
        `Accepting ${person.name}'s invitation`,
      );
    }
    console.log(`export ${person.key}_EMAIL=${person.email}`);
    console.log(`export ${person.key}_PASSWORD=${PASSWORD}`);
  }

  if (peopleOnly) return;

  // Casey's earlier questions, in Casey's own collection: only Casey can open them.
  const casey = client(base);
  must(
    await casey("POST", "/api/v1/auth/sign-in", { email: PEOPLE[0].email, password: PASSWORD }),
    "Signing in as Casey",
  );
  const me = must(await casey("GET", "/api/v1/me"), "Reading Casey");
  const collectionId = me.user.personalCollectionId;
  const sources = must(await casey("GET", "/api/v1/datasources"), "Listing data").datasources;
  const sample = sources.find((source) => source.name === "Sample data") ?? sources[0];
  if (!sample)
    throw new Error("There is no data source: start the server on a new data directory.");
  const items = await everyItem(
    async (path) => must(await casey("GET", path), "Listing Casey's items"),
    collectionId,
  );
  for (const question of questions(sample.id)) {
    if (items.some((item) => item.type === "question" && item.name === question.name)) continue;
    must(
      await casey("POST", "/api/v1/questions", { ...question, collectionId }),
      `Saving ${question.name}`,
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
