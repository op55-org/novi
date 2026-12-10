#!/usr/bin/env node
// Prepares a running Novi for agents.steps: agents turned on, a token of the
// administrator's, and four drafts an agent saved with it through the Model
// Context Protocol endpoint, as an outside client would (a question, one
// written in SQL with a variable, one using every part the builder adds,
// and a new dashboard with a question of its own). Prints the drafts' ids
// as `export NAME=value` lines.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/agents-prepare.mjs --base <url>
//
//   --base <url>   the running app, as the browser opens it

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

/**
 * One JSON-RPC request to the agents' endpoint with a bearer token, as a
 * client of the 2025-11-25 revision sends it, statelessly; its answer comes
 * as JSON or as one event of a stream.
 */
async function mcp(base, token, id, method, params) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method}: ${response.status} ${text}`);
  const json = response.headers.get("content-type")?.includes("text/event-stream")
    ? JSON.parse(
        text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .join(""),
      )
    : JSON.parse(text);
  if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error)}`);
  return json.result;
}

/** Calls a tool; returns its structured answer, or throws its refusal. */
async function tool(base, token, id, name, args) {
  const result = await mcp(base, token, id, "tools/call", { name, arguments: args });
  if (result.isError) {
    throw new Error(`${name}: ${JSON.stringify(result.structuredContent ?? result.content)}`);
  }
  return result.structuredContent;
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
  const api = (method, path, body) =>
    send(base, cookie, method, path, body).then((answer) => answer.json);

  const read = await api("GET", "/api/v1/agents/settings");
  await api("PUT", "/api/v1/agents/settings", {
    revision: read.revision,
    settings: { ...read.settings, enabled: true },
  });
  // Making a token asks for the person's password again.
  const made = await api("POST", "/api/v1/me/tokens", {
    password,
    name: "Walkthrough agent",
    // SQL is sent only by a token that may send it (data:sql, which needs data:read).
    scopes: ["drafts:write", "data:read", "data:sql"],
  });
  const token = made.secret;

  await mcp(base, token, 1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "Walkthrough client", version: "1.0" },
  });
  const sources = await tool(base, token, 2, "list_data_sources", {});
  const sample =
    sources.data.dataSources.find((source) => source.name === "Sample data") ??
    sources.data.dataSources[0];
  if (!sample) throw new Error("There is no data source to draft on.");
  const byStatus = {
    type: "structured",
    version: 1,
    datasourceId: sample.id,
    source: { type: "table", schema: null, table: "orders" },
    stages: [
      {
        breakouts: [{ name: "status", expr: { type: "column", name: "status" } }],
        aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }],
      },
    ],
  };
  const question = await tool(base, token, 3, "draft_question", {
    name: "Orders by status, from an agent",
    query: byStatus,
  });
  const written = await tool(base, token, 6, "draft_question", {
    name: "Orders by status in SQL, from an agent",
    query: {
      type: "native",
      version: 1,
      datasourceId: sample.id,
      text: "SELECT status, count(*) AS orders FROM orders [[WHERE status = {{status}}]] GROUP BY status",
      tags: [{ name: "status", kind: "value", type: "text", displayName: "Order status" }],
    },
  });
  // Reviews joined by customer, with no key between them; a column of its own; a summary by
  // formula, by month; and a filter on the result.
  const column = (name, join) => ({ type: "column", name, ...(join ? { join } : {}) });
  const fn = (name, args, options) => ({
    type: "call",
    fn: name,
    args,
    ...(options ? { options } : {}),
  });
  const built = await tool(base, token, 5, "draft_question", {
    name: "Net per order by month, from an agent",
    query: {
      type: "structured",
      version: 1,
      datasourceId: sample.id,
      source: { type: "table", schema: null, table: "orders" },
      stages: [
        {
          joins: [
            {
              alias: "reviews",
              source: { type: "table", schema: null, table: "reviews" },
              strategy: "left",
              on: fn("=", [column("customer_id"), column("customer_id", "reviews")]),
            },
          ],
          custom: [
            {
              name: "net",
              displayName: "Net",
              expr: fn("-", [
                column("total"),
                fn("coalesce", [column("discount"), { type: "literal", value: 0 }]),
              ]),
            },
          ],
          breakouts: [
            {
              name: "created_at_month",
              expr: fn("time-bucket", [column("created_at")], { unit: "month" }),
            },
          ],
          aggregations: [
            {
              name: "net_per_order",
              expr: fn("/", [fn("sum", [{ type: "custom", name: "net" }]), fn("count", [])]),
            },
          ],
        },
        { filters: [fn(">", [column("net_per_order"), { type: "literal", value: 140 }])] },
      ],
    },
  });
  const owned = crypto.randomUUID();
  const dashboard = await tool(base, token, 4, "draft_dashboard", {
    name: "Orders at a glance",
    cards: [
      {
        id: crypto.randomUUID(),
        tabId: null,
        kind: "heading",
        text: "Orders",
        x: 0,
        y: 0,
        w: 12,
        h: 1,
      },
      {
        id: crypto.randomUUID(),
        tabId: null,
        kind: "question",
        questionId: owned,
        x: 0,
        y: 1,
        w: 6,
        h: 4,
      },
    ],
    questions: [
      {
        id: owned,
        name: "By status",
        description: null,
        query: byStatus,
        visualization: { type: "auto", settings: {} },
      },
    ],
  });
  console.log(`export AGENTS_DRAFT_QUESTION=${question.draft.id}`);
  console.log(`export AGENTS_DRAFT_SQL=${written.draft.id}`);
  console.log(`export AGENTS_DRAFT_DASHBOARD=${dashboard.draft.id}`);
  console.log(`export AGENTS_DRAFT_BUILT=${built.draft.id}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
