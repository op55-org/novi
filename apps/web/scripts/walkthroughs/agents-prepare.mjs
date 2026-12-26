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

import { connectAgent } from "./agents-client.mjs";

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

async function main() {
  const { base } = parseArgs(process.argv.slice(2));
  // SQL is sent only by a token that may send it (data:sql, which needs data:read).
  const { tool, sample } = await connectAgent(base, ["drafts:write", "data:read", "data:sql"]);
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
  const question = await tool("draft_question", {
    name: "Orders by status, from an agent",
    query: byStatus,
  });
  const written = await tool("draft_question", {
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
  const built = await tool("draft_question", {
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
  const dashboard = await tool("draft_dashboard", {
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
