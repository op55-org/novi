#!/usr/bin/env node
// Prepares a running Novi for guide-pictures.steps: the questions of
// dashboard-prepare.mjs, four of them on a dashboard, and the people,
// groups, and grants of admin-people-prepare.mjs. Prints what the steps
// need as `export NAME=value` lines.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/guide-pictures-prepare.mjs --base <url>
//
// Running it again reuses what it made before, and makes another dashboard.

import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The questions on the dashboard, with the place of each. */
const CARDS = [
  { name: "Revenue", x: 0, y: 0, w: 12, h: 4 },
  { name: "Orders", x: 12, y: 0, w: 12, h: 4 },
  { name: "Orders by month", x: 0, y: 4, w: 12, h: 7 },
  { name: "Revenue by channel", x: 12, y: 4, w: 12, h: 7 },
];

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
  prepare("admin-people-prepare.mjs", base);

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
  const { items } = await send("GET", `/api/v1/collections/${collectionId}/items`);
  const cards = CARDS.map(({ name, ...place }) => {
    const question = items.find((item) => item.type === "question" && item.name === name);
    if (!question) throw new Error(`There is no question named ${name}.`);
    return {
      kind: "question",
      id: crypto.randomUUID(),
      tabId: null,
      questionId: question.id,
      ...place,
    };
  });
  const made = await send("POST", "/api/v1/dashboards", { name: "Shop overview", collectionId });
  await send("PUT", `/api/v1/dashboards/${made.id}`, {
    revision: made.revision,
    name: made.name,
    description: null,
    parameters: [],
    tabs: [],
    cards,
  });
  console.log(`export GUIDE_DASHBOARD=${made.id}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
