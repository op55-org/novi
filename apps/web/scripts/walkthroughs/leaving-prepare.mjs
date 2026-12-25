#!/usr/bin/env node
// Prepares a running Novi for leaving.steps: a CSV file a DuckDB data
// source can read, in the data directory's `files` folder, and two
// dashboards an agent drafted, since a new dashboard's first save is asked
// for from an agent's draft. Prints what the steps read as
// `export NAME=value` lines.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/leaving-prepare.mjs --base <url> --data-dir <dir>
//
//   --base <url>       the running app, as the browser opens it
//   --data-dir <dir>   the server's NOVI_DATA_DIR
//
// A draft is saved once, so each size of the walkthrough prepares its own.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connectAgent } from "./agents-client.mjs";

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

/** Drafts a dashboard with a heading and a count of orders by status; resolves with the draft's id. */
async function draft({ tool, sample }, name) {
  const owned = crypto.randomUUID();
  const place = (card) => ({ id: crypto.randomUUID(), tabId: null, x: 0, ...card });
  const made = await tool("draft_dashboard", {
    name,
    cards: [
      place({ kind: "heading", text: "Orders", y: 0, w: 12, h: 1 }),
      place({ kind: "question", questionId: owned, y: 1, w: 8, h: 6 }),
    ],
    questions: [
      {
        id: owned,
        name: "By status",
        description: null,
        query: {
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
        },
        visualization: { type: "auto", settings: {} },
      },
    ],
  });
  return made.draft.id;
}

async function main() {
  const { base, dataDir } = parseArgs(process.argv.slice(2));
  const folder = join(dataDir, "files", "leaving");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "stock.csv"), "item,left\nTea,12\nCoffee,7\nSugar,0\n");
  const agent = await connectAgent(base, ["drafts:write", "data:read"]);
  console.log(`export LEAVING_FILE=${join(folder, "stock.csv")}`);
  console.log(`export LEAVING_DRAFT_KEPT=${await draft(agent, "Shop")}`);
  console.log(`export LEAVING_DRAFT_LEFT=${await draft(agent, "Orders today")}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
