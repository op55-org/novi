#!/usr/bin/env node
// Prepares a running Novi for sharing.steps: Analysts, who alone may read
// the sample data (Everyone's grant on it is taken away; the steps give it
// back as a new installation has it), and Sales, who alone may open a
// "Sales team" collection; Noor, an analyst, with a question in Noor's own
// items; Sam, in no group, who can open what everyone can and read no data;
// and, saved by the administrator, a question everyone can open and a
// dashboard in the administrator's own items with a question of each of
// them on it. Prints what the steps need as `export NAME=value` lines.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/sharing-prepare.mjs --base <url>
//
// Running it again keeps the people, groups, and things it made before.

import { everyItem } from "./every-item.mjs";

const EVERYONE = "00000000-0000-7000-8000-000000000001";
const ROOT = "00000000-0000-7000-8000-000000000010";
const PASSWORD = "walkthrough-sharing";
const NOOR = { email: "noor@example.com", name: "Noor Analyst", group: "Analysts" };
const SAM = { email: "sam.reader@example.com", name: "Sam Reader", group: null };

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

/** A question on the sample data: rows of a table counted by one of its columns. */
function counted(datasourceId, name, table, by) {
  return {
    name,
    query: {
      type: "structured",
      version: 1,
      datasourceId,
      source: { type: "table", schema: null, table },
      stages: [
        {
          breakouts: [{ name: by, expr: { type: "column", name: by } }],
          aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }],
        },
      ],
    },
    visualization: { type: "bar", settings: {} },
  };
}

/** Saves a question in a collection unless one of that name is there already; its id. */
async function question(send, collectionId, made) {
  const items = await everyItem(
    async (path) => must(await send("GET", path), "Listing a collection"),
    collectionId,
  );
  const there = items.find((item) => item.type === "question" && item.name === made.name);
  if (there) return there.id;
  return must(
    await send("POST", "/api/v1/questions", { ...made, collectionId }),
    `Saving ${made.name}`,
  ).id;
}

async function main() {
  const { base } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  const admin = client(base);
  must(await admin("POST", "/api/v1/auth/sign-in", { email, password }), "Signing in");

  const groups = new Map(
    must(await admin("GET", "/api/v1/groups"), "Listing groups").groups.map((group) => [
      group.name,
      group.id,
    ]),
  );
  for (const name of ["Analysts", "Sales"]) {
    if (groups.has(name)) continue;
    groups.set(name, must(await admin("POST", "/api/v1/groups", { name }), `Making ${name}`).id);
  }

  const listed = must(await admin("GET", "/api/v1/users"), "Listing people").users;
  for (const person of [NOOR, SAM]) {
    if (listed.some((user) => user.email === person.email)) continue;
    const created = must(
      await admin("POST", "/api/v1/users", {
        email: person.email,
        name: person.name,
        groupIds: person.group ? [groups.get(person.group)] : [],
      }),
      `Adding ${person.name}`,
    );
    const token = new URL(created.invitation.url).hash.replace(/^#token=/, "");
    must(
      await client(base)("POST", "/api/v1/auth/link/complete", { token, password: PASSWORD }),
      `Accepting ${person.name}'s invitation`,
    );
  }

  const sources = must(await admin("GET", "/api/v1/datasources"), "Listing data").datasources;
  const sample = sources.find((source) => source.name === "Sample data");
  if (!sample)
    throw new Error("There is no sample data: start the server on a new data directory.");

  // A collection only Sales opens.
  const tree = must(await admin("GET", "/api/v1/collections"), "Listing collections").collections;
  let salesTeam = tree.find((node) => node.name === "Sales team")?.id;
  if (!salesTeam) {
    salesTeam = must(
      await admin("POST", "/api/v1/collections", { name: "Sales team", parentId: ROOT }),
      "Making Sales team",
    ).id;
  }
  const content = must(await admin("GET", "/api/v1/permissions/content"), "Reading content grants");
  must(
    await admin("PUT", "/api/v1/permissions/content", {
      revision: content.revision,
      grants: [
        ...content.grants.filter((grant) => grant.collectionId !== salesTeam),
        { groupId: EVERYONE, collectionId: salesTeam, level: "none" },
        { groupId: groups.get("Sales"), collectionId: salesTeam, level: "edit" },
      ],
    }),
    "Setting content grants",
  );

  // Noor's question, in Noor's own items, saved while everyone could still read the data.
  const noor = client(base);
  must(
    await noor("POST", "/api/v1/auth/sign-in", { email: NOOR.email, password: PASSWORD }),
    "Signing in as Noor",
  );
  const noorItems = must(await noor("GET", "/api/v1/me"), "Reading Noor").user.personalCollectionId;
  const noorQuestion = await question(
    noor,
    noorItems,
    counted(sample.id, "Customers by country", "customers", "country"),
  );

  // The administrator's: one question where everyone can open it, one in their own items, and
  // a dashboard in their own items showing theirs and Noor's.
  const mine = must(await admin("GET", "/api/v1/me"), "Reading the administrator").user
    .personalCollectionId;
  const shared = await question(
    admin,
    ROOT,
    counted(sample.id, "Orders by status, for everyone", "orders", "status"),
  );
  const own = await question(
    admin,
    mine,
    counted(sample.id, "Products by category", "products", "category"),
  );
  const items = await everyItem(
    async (path) => must(await admin("GET", path), "Listing the administrator's items"),
    mine,
  );
  let dashboard = items.find(
    (item) => item.type === "dashboard" && item.name === "Shop review",
  )?.id;
  if (!dashboard) {
    const made = must(
      await admin("POST", "/api/v1/dashboards", { name: "Shop review", collectionId: mine }),
      "Making Shop review",
    );
    const card = (questionId, x) => ({
      kind: "question",
      id: crypto.randomUUID(),
      tabId: null,
      questionId,
      x,
      y: 0,
      w: 12,
      h: 6,
    });
    must(
      await admin("PUT", `/api/v1/dashboards/${made.id}`, {
        revision: made.revision,
        name: made.name,
        description: null,
        parameters: [],
        tabs: [],
        cards: [card(own, 0), card(noorQuestion, 12)],
      }),
      "Putting two cards on Shop review",
    );
    dashboard = made.id;
  }

  // The sample data: Analysts alone may read it.
  const held = must(
    await admin("GET", `/api/v1/permissions/data/${sample.id}`),
    "Reading the sample data's grants",
  );
  must(
    await admin("PUT", `/api/v1/permissions/data/${sample.id}`, {
      revision: held.revision,
      grants: [
        {
          groupId: groups.get("Analysts"),
          datasourceId: sample.id,
          scope: { kind: "source" },
          level: "query",
        },
      ],
    }),
    "Setting the sample data's grants",
  );

  console.log(`export SHARING_QUESTION=${shared}`);
  console.log(`export SHARING_NOORS=${noorQuestion}`);
  console.log(`export SHARING_DASHBOARD=${dashboard}`);
  console.log(`export SHARING_SOURCE=${sample.id}`);
  console.log(`export SHARING_READER=${SAM.email}::${PASSWORD}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
