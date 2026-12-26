#!/usr/bin/env node
// Prepares a running Novi for the walkthroughs of a dashboard's own page
// (dashboard-page.steps, dashboard-page-phone.steps): a collection of its
// own with a dashboard that has a description, a question of its own from
// the builder and one written in SQL, and a filter wired to both; and a second
// collection to move it to. Prints the names and ids as
// `export NAME=value` lines for the steps.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/dashboard-page-prepare.mjs --base <url>
//
// Running it again makes a new collection and dashboard.

const ROOT = "00000000-0000-7000-8000-000000000010";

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

/** A client of the API that keeps its session cookie; it answers with the body or throws the refusal. */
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
  const { base } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  const admin = client(base);
  await admin("POST", "auth/sign-in", { email, password });
  const source = (await admin("GET", "datasources")).datasources.find(
    (each) => each.name === "Sample data",
  );
  if (!source)
    throw new Error("There is no sample data: start the server on a new data directory.");

  const mark = crypto.randomUUID().slice(0, 6);
  // Without blanks, so the lines printed read the same in a shell and in the runner.
  const [home, other] = [`Page-${mark}`, `Elsewhere-${mark}`];
  const { id: collectionId } = await admin("POST", "collections", { name: home, parentId: ROOT });
  await admin("POST", "collections", { name: other, parentId: ROOT });

  const built = {
    id: crypto.randomUUID(),
    name: "Orders by channel",
    description: null,
    query: {
      type: "structured",
      version: 1,
      datasourceId: source.id,
      source: { type: "table", schema: null, table: "orders" },
      stages: [
        {
          breakouts: [{ name: "channel", expr: { type: "column", name: "channel" } }],
          aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }],
        },
      ],
    },
    visualization: { type: "bar", settings: {} },
  };
  const written = {
    id: crypto.randomUUID(),
    name: "Orders in SQL",
    description: null,
    query: {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: source.id,
      text: "SELECT channel, count(*) AS orders FROM orders [[WHERE status = {{status}}]] GROUP BY channel",
      tags: [{ name: "status", kind: "value", type: "text" }],
    },
    visualization: { type: "table", settings: {} },
  };
  const status = { id: "status", slug: "status", name: "Status", type: "text" };
  const card = (question, x, target) => ({
    id: crypto.randomUUID(),
    kind: "question",
    questionId: question.id,
    tabId: null,
    x,
    y: 0,
    w: 12,
    h: 8,
    wiring: [{ parameterId: status.id, target }],
  });
  const name = `Monday-${mark}`;
  const { id, revision } = await admin("POST", "dashboards", { collectionId, name });
  await admin("PUT", `dashboards/${id}`, {
    revision,
    name,
    description: "What the team reads each Monday.",
    tabs: [],
    parameters: [status],
    cards: [
      card(built, 0, { type: "column", stage: 0, column: { type: "column", name: "status" } }),
      card(written, 12, { type: "tag", name: "status" }),
    ],
    questions: [built, written],
  });

  console.log(`export PAGE_BOARD=${id}`);
  console.log(`export PAGE_NAME=${name}`);
  console.log(`export PAGE_ELSEWHERE=${other}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
