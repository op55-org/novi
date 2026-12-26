#!/usr/bin/env node
// Prepares a running Novi for guide-pictures.steps: the questions of
// dashboard-prepare.mjs, four of them on a dashboard (revenue as the guide
// counts it, of completed orders alone), and the people, groups, and grants
// of admin-people-prepare.mjs. Prints what the steps need as
// `export NAME=value` lines.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/guide-pictures-prepare.mjs --base <url>
//
// Running it again reuses what it made before, and makes another dashboard.

import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { everyItem } from "./every-item.mjs";

/**
 * The questions on the dashboard, with the place of each. Those of revenue
 * are copies that count completed orders alone, as every page of the guide
 * does: the other walkthroughs read the questions as they are.
 */
const CARDS = [
  { name: "Revenue", completed: true, x: 0, y: 0, w: 12, h: 4 },
  { name: "Orders", x: 12, y: 0, w: 12, h: 4 },
  { name: "Orders by month", x: 0, y: 4, w: 12, h: 7 },
  { name: "Revenue by channel", completed: true, x: 12, y: 4, w: 12, h: 7 },
];
/** Where the copies are kept, in the administrator's own collection. */
const COPIES = "Completed orders";
const COMPLETED = {
  type: "call",
  fn: "=",
  args: [
    { type: "column", name: "status" },
    { type: "literal", value: "Completed" },
  ],
};

function baseOf(argv) {
  if (argv.length !== 2 || argv[0] !== "--base") throw new Error("Give --base <url>.");
  return argv[1].replace(/\/$/, "");
}

/** Runs another preparation on the same server; answers what it printed. */
function prepare(script, base) {
  const path = join(dirname(fileURLToPath(import.meta.url)), script);
  return execFileSync(process.execPath, [path, "--base", base], { encoding: "utf8" });
}

async function main() {
  const base = baseOf(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  prepare("dashboard-prepare.mjs", base);
  // The sample data's id among what it prints, which the steps open the permissions at.
  const source = /^export NOVI_WALKTHROUGH_SOURCE=.*$/m.exec(
    prepare("admin-people-prepare.mjs", base),
  );
  if (!source) throw new Error("admin-people-prepare.mjs printed no data source.");

  let cookie = "";
  const send = async (method, path, body) => {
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
    if (!response.ok)
      throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(json)}`);
    return json;
  };
  await send("POST", "/api/v1/auth/sign-in", { email, password });
  const collectionId = (await send("GET", "/api/v1/me")).user.personalCollectionId;
  const itemsOf = (id) => everyItem((path) => send("GET", path), id);
  const items = await itemsOf(collectionId);
  const copies =
    items.find((item) => item.type === "collection" && item.name === COPIES)?.id ??
    (await send("POST", "/api/v1/collections", { name: COPIES, parentId: collectionId })).id;
  const copied = await itemsOf(copies);

  /** The id of a question by its name, or of its copy over completed orders alone. */
  const questionOf = async (name, completed) => {
    const named = (item) => item.type === "question" && item.name === name;
    const question = items.find(named);
    if (!question) throw new Error(`There is no question named ${name}.`);
    if (!completed) return question.id;
    const copy = copied.find(named);
    if (copy) return copy.id;
    const { query, visualization } = await send("GET", `/api/v1/questions/${question.id}`);
    const [stage, ...rest] = query.stages;
    const filters = [...(stage.filters ?? []), COMPLETED];
    const made = await send("POST", "/api/v1/questions", {
      name,
      collectionId: copies,
      query: { ...query, stages: [{ ...stage, filters }, ...rest] },
      ...(visualization ? { visualization } : {}),
    });
    return made.id;
  };
  const cards = [];
  for (const { name, completed = false, ...place } of CARDS) {
    cards.push({
      kind: "question",
      id: crypto.randomUUID(),
      tabId: null,
      questionId: await questionOf(name, completed),
      ...place,
    });
  }
  const made = await send("POST", "/api/v1/dashboards", { name: "Shop overview", collectionId });
  await send("PUT", `/api/v1/dashboards/${made.id}`, {
    revision: made.revision,
    name: made.name,
    description: null,
    parameters: [],
    tabs: [],
    cards,
  });
  console.log(source[0]);
  console.log(`export GUIDE_DASHBOARD=${made.id}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
