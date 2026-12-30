// What each kind of screen loads of the app's code when it is opened in a
// browser that has none of it: how many files, and how many KB as they are
// sent. A browser asks for six files at a time over HTTP/1.1, so far from
// the server their number is most of the wait, and a function shared from
// the wrong file or a rule that groups the code (apps/web/chunks.ts) can
// make every screen load what one of them needs.
//
// `LIMITS` are what the screens load now with a little room. When one is
// passed, look first for what the screen loads that it does not need: the
// files each loaded are in the log. Raise a limit only for code it does.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { ROOT_COLLECTION_ID } from "@novi/core";
import { chromium } from "playwright-core";
import { madeLink } from "./public-address.mjs";

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const base = option("--base");
mkdirSync(option("--out"), { recursive: true });

const browser = await chromium.launch({ channel: "chrome" });
const options = { baseURL: base, viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" };
const admin = await browser.newContext(options);
async function send(path, data, method = data ? "POST" : "GET") {
  const response = await admin.request.fetch(`/api/v1/${path}`, {
    method,
    data,
    headers: { Origin: base, "X-Novi-Request": "1" },
  });
  assert.ok(response.ok(), `${path} returned ${response.status()}: ${await response.text()}`);
  return response.json();
}
await send("auth/sign-in", {
  email: process.env.NOVI_SCREENSHOT_EMAIL,
  password: process.env.NOVI_SCREENSHOT_PASSWORD,
});

const collectionId = ROOT_COLLECTION_ID;
const { datasources } = await send("datasources");
const datasourceId = datasources.find(({ name }) => name === "Sample data").id;
const column = (name) => ({ type: "column", name });
const call = (fn, args, options) => ({ type: "call", fn, args, options });
const count = { name: "Orders", expr: call("count", []) };
const byMonth = {
  name: "Month",
  expr: call("time-bucket", [column("created_at")], { unit: "month" }),
};
const byChannel = { name: "Channel", expr: column("channel") };
const questions = {};
for (const [type, stage] of [
  ["number", { aggregations: [count] }],
  ["line", { aggregations: [count], breakouts: [byMonth] }],
  ["bar", { aggregations: [count], breakouts: [byChannel] }],
  ["table", {}],
]) {
  const { id } = await send("questions", {
    name: `First opening, ${type}`,
    collectionId,
    query: {
      version: 1,
      type: "structured",
      datasourceId,
      source: { type: "table", schema: null, table: "orders" },
      stages: [stage],
    },
    visualization: { type, settings: {} },
  });
  questions[type] = id;
}
const board = await send("dashboards", { name: "First opening", collectionId });
await send(
  `dashboards/${board.id}`,
  {
    revision: board.revision,
    name: "First opening",
    description: null,
    tabs: [],
    parameters: [],
    questions: [],
    cards: Object.values(questions).map((questionId, at) => ({
      id: randomUUID(),
      kind: "question",
      questionId,
      tabId: null,
      x: 12 * (at % 2),
      y: 6 * Math.floor(at / 2),
      w: 12,
      h: 6,
      wiring: [],
    })),
  },
  "PUT",
);
const settings = await send("public-links/settings");
if (!settings.enabled) await send("public-links/settings", { ...settings, enabled: true }, "PUT");
const target = { kind: "dashboard", id: board.id };
const { revision, seal } = await send("public-links/preview", target);
const link = { target, revision, seal, label: "First opening", ends: null, lifetime: 3600 };
const { token } = await madeLink(send, link);

/**
 * Waits until each of `count` places (a dashboard's cards, a question's page) has drawn its answer
 * or says why not, and refuses one that does: what failed to load would count as less to load.
 */
const drawn = (place, count) => async (page) => {
  const failures = ".viz-state, .viz-state__line";
  await page.waitForFunction(
    ([place, count, settled]) => {
      const places = [...document.querySelectorAll(place)];
      return (
        places.length === count &&
        places.every((each) => each.querySelector(settled) !== null) &&
        document.querySelector("[aria-busy=true], .viz-skeleton") === null
      );
    },
    [place, count, `.viz-tile, .viz-chart svg, .hg-body [role=row]:not([data-state]), ${failures}`],
  );
  assert.deepEqual(await page.locator(failures).allInnerTexts(), [], "A drawing failed");
};
const cards = drawn(".dash-card", 4);
const question = drawn("main", 1);
const titled = (page) => page.locator("main h1").first().waitFor();

/** The most files and KB each screen may load, and what says it is open. */
const LIMITS = [
  { path: "/", files: 7, kb: 332, open: titled },
  { path: `/dashboard/${board.id}`, says: "a dashboard", files: 46, kb: 860, open: cards },
  { path: `/question/${questions.table}`, says: "a table", files: 33, kb: 785, open: question },
  { path: `/question/${questions.bar}`, says: "a chart", files: 41, kb: 860, open: question },
  {
    path: "/question/new",
    files: 21,
    kb: 435,
    open: (page) => page.getByRole("combobox").first().waitFor(),
  },
  { path: "/browse", files: 10, kb: 336, open: titled },
  { path: "/admin/people", files: 12, kb: 346, open: titled },
  { path: "/admin/permissions", files: 16, kb: 361, open: titled },
  { path: "/admin/datasources", files: 12, kb: 346, open: titled },
  {
    path: `/public#${token}`,
    says: "a public dashboard",
    files: 36,
    kb: 758,
    open: cards,
    visitor: true,
  },
];

const over = [];
for (const { path, says = path, files, kb, open, visitor } of LIMITS) {
  const context = await browser.newContext(
    visitor ? options : { ...options, storageState: await admin.storageState() },
  );
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const loaded = new Map();
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    // The page's first script stands beside the assets, by its own name.
    if (/^\/(first\.js|assets\/.*\.(js|css))$/.test(pathname)) {
      loaded.set(pathname.slice(1), Number(response.headers()["content-length"]));
    }
  });
  await page.goto(path);
  await open(page);
  // What a drawing loads beside itself is asked for once it is on the page.
  await page.waitForLoadState("networkidle");
  await context.close();
  const size = [...loaded.values()].reduce((sum, bytes) => sum + bytes, 0) / 1024;
  console.log(`${says}: ${loaded.size} files of ${files}, ${Math.round(size)} KB of ${kb}`);
  for (const [name, bytes] of loaded) console.log(`  ${String(bytes).padStart(7)} ${name}`);
  assert.ok(loaded.size > 0 && size > 0, `${says} loaded nothing that could be counted`);
  if (loaded.size > files || size > kb) {
    over.push(
      `${says} loads ${loaded.size} files and ${Math.round(size)} KB: ${files} and ${kb} at most`,
    );
  }
}
await browser.close();
assert.deepEqual(over, []);
