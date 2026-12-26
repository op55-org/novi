// A build of one's own in a browser, as its server serves it: the function
// it adds offered in a formula and run, its chart drawn in the app and on a
// public link, and its sign-in provider's button, pressed. What it walks is
// made, built, and started by apps/server's test/support/own-build-serve.ts,
// which prints the variables read here; Novi's own server is not used.
//
// Every page is held to its content security policy: a violation the browser
// reports fails the walk, as a console error or warning does, from before
// the page's own scripts run. The first page shows that one would be seen.
// Each part is walked whether or not another failed, and a failed one leaves
// a picture and what assistive technology is told of its page.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, col, DEFAULT_ADMISSION, lit, ROOT_COLLECTION_ID } from "@novi/core";
import { chromium } from "playwright-core";

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const out = option("--out");
const colorScheme = option("--themes");
const base = process.env.NOVI_WALKTHROUGH_BUILD;
mkdirSync(out, { recursive: true });

const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = {
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 2,
};
const WAIT_MS = 15_000;

const browser = await chromium.launch({ channel: "chrome" });
/** What went wrong on any page: it must stay empty. */
const wrong = [];

/** A browser of someone's, with no session yet, whose pages tell `told` what goes wrong. */
async function someone(size = DESKTOP, told = wrong) {
  const context = await browser.newContext({
    ...size,
    baseURL: base,
    colorScheme,
    reducedMotion: "reduce",
  });
  await context.exposeBinding("__refused", (_source, what) => told.push(`policy: ${what}`));
  await context.addInitScript(() =>
    document.addEventListener(
      "securitypolicyviolation",
      (event) => {
        const where = `${event.sourceFile}:${event.lineNumber}:${event.columnNumber}`;
        window.__refused(`${event.effectiveDirective} refused ${event.blockedURI} at ${where}`);
      },
      true,
    ),
  );
  const page = await context.newPage();
  page.setDefaultTimeout(WAIT_MS);
  page.on("pageerror", (error) => told.push(`page error: ${error.message}`));
  page.on("console", (entry) => {
    if (["error", "warning"].includes(entry.type()))
      told.push(`console ${entry.type()}: ${entry.text()}`);
  });
  return { context, page };
}

/** Opens a page of the build's, which must forbid making code from text. */
async function open(page, path) {
  const response = await page.goto(path, { waitUntil: "networkidle" });
  const policy = response?.headers()["content-security-policy"] ?? "";
  assert.match(
    policy,
    /(^|;)\s*script-src 'self'(;|$)/,
    `${path.split("#")[0]} has no such policy`,
  );
}

async function shot(page, name) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  const path = join(out, `${name}.png`);
  await page.screenshot({ path, animations: "disabled" });
  console.log(path);
}

/** Waits until `read` answers something other than null, undefined, or false. */
async function until(what, read) {
  for (const end = Date.now() + WAIT_MS; ; ) {
    const found = await read();
    if (found) return found;
    if (Date.now() > end) throw new Error(`${what} did not come.`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

/**
 * Waits until the build's chart shows `count` dots side by side: that many
 * runs of columns with a colored pixel, its words and lines being grey.
 * Counted on a picture of the chart, so it does not matter whether the
 * chart is drawn as SVG, as one of few points is, or on a canvas.
 */
const drawn = (within, count) =>
  until(`A chart of ${count} dots`, async () => {
    const chart = within.locator(".viz-chart").first();
    const picture = await chart.screenshot({ animations: "disabled" });
    return (await chart.evaluate(dotsIn, picture.toString("base64"))) === count;
  });

/** How many dots a picture shows, read in a page: `picture` is a PNG as base64. */
async function dotsIn(_chart, picture) {
  const bytes = Uint8Array.from(atob(picture), (each) => each.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height).getContext("2d");
  canvas.drawImage(bitmap, 0, 0);
  const { data } = canvas.getImageData(0, 0, width, height);
  let dots = 0;
  let within = false;
  for (let x = 0; x < width; x++) {
    let colored = false;
    for (let y = 0; y < height && !colored; y++) {
      const at = 4 * (y * width + x);
      const [red, green, blue] = data.subarray(at, at + 3);
      colored = Math.max(red, green, blue) - Math.min(red, green, blue) > 60;
    }
    if (colored && !within) dots++;
    within = colored;
  }
  return dots;
}

/** Walks one part on a page; what fails is told, and the other parts are walked. */
async function part(name, page, walk) {
  try {
    await walk(page);
    console.log(`${name}: walked`);
  } catch (error) {
    wrong.push(`${name}: ${error instanceof Error ? error.message : error}`);
    await shot(page, `failed-${name}`).catch(() => {});
    const told = await page
      .locator("body")
      .ariaSnapshot()
      .catch(() => "");
    writeFileSync(join(out, `failed-${name}.aria.yml`), told);
  }
}

/** A page of the build's tries nothing its policy refuses, and one that did would be told of. */
async function seesARefusal() {
  const told = [];
  const { context, page } = await someone(DESKTOP, told);
  await part("refusal", page, async () => {
    await open(page, "/auth/sign-in");
    await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    assert.deepEqual(told, []);
    // What zod would do. From a timer, since the policy does not bind what a walk evaluates.
    await page.evaluate(() => {
      setTimeout(() => {
        try {
          new Function("");
        } catch {}
      });
    });
    await until("The report of a refusal", () => told.some((each) => each.startsWith("policy: ")));
    console.log(`Seen when provoked: ${told.join(" | ")}`);
  });
  await context.close();
}

/** The administrator, the build's data source and provider, and public links allowed. */
async function setUp() {
  const { context, page } = await someone();
  const send = async (method, path, data) => {
    const response = await context.request.fetch(`/api/v1/${path}`, {
      method,
      data,
      headers: { Origin: base, "X-Novi-Request": "1" },
    });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  await send("POST", "setup", {
    token: process.env.NOVI_WALKTHROUGH_BUILD_TOKEN,
    email: process.env.NOVI_SCREENSHOT_EMAIL,
    password: process.env.NOVI_SCREENSHOT_PASSWORD,
    name: "Ada Admin",
  });
  const till = { name: "Till", engine: "till", settings: {}, access: "none" };
  const { id } = await send("POST", "datasources", till);
  await until("The till's table", async () => {
    const { tables } = await send("GET", `datasources/${id}/table-list?limit=10`);
    return tables.some((table) => table.name === "sales");
  });

  const { kinds } = await send("GET", "sign-in-provider-kinds");
  const provider = await send("POST", "sign-in-providers", {
    type: "badge",
    slug: kinds.find((kind) => kind.type === "badge").slug,
    name: "Front desk",
    settings: {
      desk: process.env.NOVI_WALKTHROUGH_DESK,
      key: process.env.NOVI_WALKTHROUGH_DESK_KEY,
    },
    admission: { ...DEFAULT_ADMISSION, newPeople: "anyone" },
  });
  await send("PUT", `sign-in-providers/${provider.id}/enabled`, { enabled: true });
  const links = await send("GET", "public-links/settings");
  await send("PUT", "public-links/settings", { ...links, enabled: true });
  return { page, send, till: id };
}

/** Someone Novi does not know signs in through the build's own provider. */
async function signsIn(page) {
  await open(page, "/auth/sign-in");
  const button = page.getByRole("button", { name: "Continue with Front desk" });
  await button.waitFor();
  await shot(page, "01-sign-in");
  await button.click();
  await page.waitForURL((url) => url.origin === base && !url.pathname.startsWith("/auth/"));
  await page.waitForLoadState("networkidle");
  const { user } = await (await page.request.get("/api/v1/me")).json();
  assert.equal(user.name, "Bea Badge");
  await shot(page, "02-signed-in");
}

/** A question on the build's engine: its function in a formula, then its chart from the picker. */
async function asks(page) {
  await open(page, "/question/new");
  const till = page.getByRole("group", { name: "Till", exact: true });
  await till.getByRole("option", { name: "Sales" }).click();
  await page.locator(".viz-grid").first().waitFor();
  await page.getByRole("button", { name: "Add a measure" }).first().click();
  await page.getByRole("option", { name: "Formula" }).click();
  const formula = page.getByRole("combobox", { name: "Formula" });
  await formula.click();
  await page.keyboard.type("sum(cu");
  const offered = page.getByRole("listbox", { name: "Columns and functions" });
  await offered.getByRole("option", { name: /^cube/ }).waitFor();
  await shot(page, "03-function-offered");
  await formula.fill("sum(cube([Crates]))");
  await page.getByText("Gives a number").first().waitFor();
  await page.getByRole("button", { name: "Add summary" }).click();
  await page.getByRole("button", { name: "Measure: Sum of cube of Crates", exact: true }).waitFor();
  // 2, 3, 1, and 4 crates: 8 + 27 + 1 + 64.
  await page.locator(".viz-tile").getByText("100", { exact: true }).first().waitFor();
  await shot(page, "04-function-run");

  await page.getByRole("button", { name: "Add a grouping" }).first().click();
  await page.getByRole("option", { name: /^Region/ }).click();
  await page
    .getByRole("button", { name: /^Chart type:/ })
    .first()
    .click();
  const picker = page.getByRole("complementary", { name: "Visualizations" });
  await picker.getByRole("button", { name: "Dot plot", exact: true }).click();
  // The North, the South, and the East.
  await drawn(page, 3);
  await shot(page, "05-chart-picked");
}

/** The crates sold in the regions with "th" in their names, the North and the South: both functions. */
const northAndSouth = (datasourceId) => ({
  name: "Crates by region",
  collectionId: ROOT_COLLECTION_ID,
  query: {
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "table", schema: null, table: "sales" },
    stages: [
      {
        filters: [call(">", [call("position", [col("region"), lit("th")]), lit(0)])],
        breakouts: [{ name: "region", expr: col("region") }],
        aggregations: [{ name: "crates", expr: call("sum", [call("cube", [col("crates")])]) }],
      },
    ],
  },
  visualization: { type: "dot-plot", settings: {} },
});

/** Saves the question and a dashboard with it; returns their ids. */
async function saved(send, till) {
  const { id: questionId } = await send("POST", "questions", northAndSouth(till));
  const name = "Shop floor";
  const board = await send("POST", "dashboards", { name, collectionId: ROOT_COLLECTION_ID });
  const place = { tabId: null, x: 0, y: 0, w: 12, h: 8 };
  await send("PUT", `dashboards/${board.id}`, {
    revision: board.revision,
    name,
    description: null,
    tabs: [],
    parameters: [],
    questions: [],
    cards: [{ id: randomUUID(), kind: "question", questionId, wiring: [], ...place }],
  });
  return { questionId, dashboardId: board.id };
}

/** The address of a public link to the dashboard, from the site's root. */
async function published(send, id) {
  const target = { kind: "dashboard", id };
  const { revision, seal } = await send("POST", "public-links/preview", target);
  const link = { label: "Shop window", ends: null, lifetime: 60 };
  const { token } = await send("POST", "public-links", { target, revision, seal, ...link });
  return `/public#${token}`;
}

/** A visitor with no session opens the public link: its page asks for nothing but what is public. */
async function visits(page, address, name) {
  page.on("request", (request) => {
    const { origin, pathname } = new URL(request.url());
    const own = !pathname.startsWith("/api/") || pathname.startsWith("/api/v1/public/");
    if (origin !== base || !own) wrong.push(`The visitor's page asked for ${origin}${pathname}`);
  });
  await open(page, address);
  await page.getByRole("heading", { name: "Shop floor" }).first().waitFor();
  await drawn(page.getByRole("region", { name: "Crates by region" }), 2);
  assert.deepEqual(await page.context().cookies(), []);
  await shot(page, name);
}

try {
  const { page, send, till } = await setUp();
  const { questionId, dashboardId } = await saved(send, till);
  const address = await published(send, dashboardId);

  await seesARefusal();
  await part("sign-in", (await someone()).page, signsIn);
  await part("question", page, asks);
  await part("saved-question", page, async () => {
    await open(page, `/question/${questionId}`);
    // Its functions are the web app's too: it names both, and finds no mistake.
    await page
      .getByRole("button", { name: /^Filter: .*position of .* in Region/i })
      .first()
      .waitFor();
    assert.equal(await page.getByRole("button", { name: /has a problem/ }).count(), 0);
    await drawn(page, 2);
    await shot(page, "06-question");
  });
  await part("dashboard", page, async () => {
    await open(page, `/dashboard/${dashboardId}`);
    await drawn(page.getByRole("region", { name: "Crates by region" }), 2);
    await shot(page, "07-dashboard");
  });
  for (const [name, size] of [
    ["desktop", DESKTOP],
    ["phone", PHONE],
  ]) {
    const visitor = await someone(size);
    await part(`public-${name}`, visitor.page, (guest) =>
      visits(guest, address, `08-public-${name}`),
    );
  }
} finally {
  await browser.close();
  for (const each of wrong) console.log(`  ${each}`);
}
if (wrong.length > 0) throw new Error("The build's pages did not do what they should.");
console.log("The build's pages reported nothing.");
