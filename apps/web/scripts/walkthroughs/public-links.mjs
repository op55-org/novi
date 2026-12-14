// An administrator and a separate browser with an empty cookie jar use
// the same served build. Only the administrator ever opens the application.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const base = option("--base");
const out = option("--out");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
const button = (page, name) => page.getByRole("button", { name, exact: true });
const safe = (message) => message.replace(/novi_pub_[^\s"']+/g, "[address]");
async function open(context, visitor = false) {
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(safe(error.message)));
  page.on("console", (entry) => {
    if (!["warning", "error"].includes(entry.type())) return;
    if (entry.location().url.endsWith("/public/page") && entry.text().includes("404")) return;
    errors.push(safe(entry.text()));
  });
  await page.addInitScript(() =>
    document.addEventListener("securitypolicyviolation", (e) =>
      console.error(`Blocked by ${e.effectiveDirective}`),
    ),
  );
  if (visitor)
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        url.origin !== base ||
        (url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/v1/public/")) ||
        url.pathname.includes("novi_pub_") ||
        url.search ||
        request.headers().cookie
      )
        errors.push("Unexpected request by the visitor");
    });
  return page;
}
async function walk(viewport) {
  const options = {
    baseURL: base,
    viewport,
    hasTouch: viewport.width === 390,
    colorScheme: option("--themes"),
    reducedMotion: "reduce",
  };
  const admin = await browser.newContext({
    ...options,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const send = async (path, data, method = data ? "POST" : "GET") => {
    const response = await admin.request.fetch(`/api/v1/${path}`, {
      method,
      data,
      headers: { Origin: base, "X-Novi-Request": "1" },
    });
    assert.ok(response.ok(), `${path} returned ${response.status()}`);
    return response.json();
  };
  await send("auth/sign-in", {
    email: process.env.NOVI_SCREENSHOT_EMAIL,
    password: process.env.NOVI_SCREENSHOT_PASSWORD,
  });
  const page = await open(admin);
  const shot = async (p, name) => {
    await p.evaluate(() =>
      document.fonts.ready.then(
        () =>
          new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
      ),
    );
    assert.ok(
      await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `${name} overflows the page`,
    );
    await p.screenshot({
      path: join(out, `${viewport.width}-${name}.png`),
      animations: "disabled",
    });
  };
  await page.goto("/admin/public-links");
  const toggle = page.getByRole("switch", { name: /Allow public links/ });
  await toggle.waitFor();
  if (!(await toggle.isChecked())) {
    await toggle.click();
    await button(page, "Save").click();
    await button(page, "Save").waitFor({ state: "hidden" });
  }
  const collectionId = (await send("me")).user.personalCollectionId;
  const datasourceId = (await send("datasources")).datasources.find(
    (source) => source.name === "Sample data",
  ).id;
  const column = (name) => ({ type: "column", name });
  const call = (fn, args, options) => ({ type: "call", fn, args, options });
  const sum = { name: "Revenue", expr: call("sum", [column("total")]) };
  const count = { name: "Orders", expr: call("count", []) };
  const byMonth = {
    name: "Month",
    expr: call("time-bucket", [column("created_at")], { unit: "month" }),
  };
  const byChannel = { name: "Channel", expr: column("channel") };
  const cards = [];
  for (const [name, measure, dimension] of [
    ["Orders", count],
    ["Revenue", sum],
    ["Average order", { name: "Average", expr: call("avg", [column("total")]) }],
    ["Orders by month", count, byMonth],
    ["Revenue by channel", sum, byChannel],
  ]) {
    const index = cards.length;
    const query = {
      version: 1,
      type: "structured",
      datasourceId,
      source: { type: "table", schema: null, table: "orders" },
      stages: [{ aggregations: [measure], breakouts: dimension ? [dimension] : [] }],
    };
    const { id } = await send("questions", { name, query, collectionId });
    cards.push({
      id: randomUUID(),
      questionId: id,
      kind: "question",
      tabId: null,
      ...(index < 3
        ? { x: 8 * index, y: 0, w: 8, h: 4 }
        : { x: 12 * (index - 3), y: 4, w: 12, h: 8 }),
      wiring: [
        { parameterId: "status", target: { type: "column", stage: 0, column: column("status") } },
      ],
    });
  }
  const name = "Shop activity";
  const board = await send("dashboards", { name, collectionId });
  const layout = {
    revision: board.revision,
    name,
    description: null,
    tabs: [],
    cards,
    questions: [],
    parameters: [
      { name: "Status", id: "status", slug: "status", type: "text", values: { source: "targets" } },
    ],
  };
  const save = (data) => send(`dashboards/${board.id}`, data, "PUT");
  const saved = await save(layout);
  const share = async () => {
    await page.goto(`/dashboard/${board.id}`);
    await button(page, "Share").first().click();
    await button(page, "Make a link").waitFor();
  };
  await share();
  await button(page, "Make a link").click();
  await page.getByText(/Shop activity · 5 cards/).waitFor();
  await page.getByLabel("Label", { exact: true }).fill("Board pack");
  const end = page.locator("input[type=date]");
  const confirmMake = button(page, "Make public link");
  const makes = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/v1/public-links") && request.method() === "POST")
      makes.push(request.postDataJSON().ends);
  });
  await end.focus();
  await page.keyboard.type("12");
  assert.equal(await end.evaluate((input) => input.validity.badInput), true);
  await confirmMake.click();
  await page.getByText(/Finish entering/).waitFor();
  assert.ok(await end.evaluate((input) => document.activeElement === input));
  assert.deepEqual(makes, []);
  await shot(page, "unfinished");
  await end.fill(new Date().toISOString().slice(0, 10));
  await confirmMake.click();
  await page.getByText(/Choose a future day/).waitFor();
  assert.deepEqual(makes, []);
  await end.fill("2099-09-23");
  if (viewport.width === 390) await end.clear();
  const expectedEnd = viewport.width === 390 ? null : "2099-09-23";
  await shot(page, "review");
  await button(page, "Make public link").click();
  await button(page, "Copy").waitFor();
  assert.deepEqual(makes, [expectedEnd]);
  assert.equal(
    await page.locator(".ui-dialog:visible").count(),
    1,
    "Only the address dialog is visible",
  );
  await shot(page, "address");
  await button(page, "Copy").click();
  await button(page, "Copied").waitFor();
  const address = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(address.startsWith(`${base}/public#novi_pub_`));
  await button(page, "Done").click();
  await page.getByText("Board pack", { exact: true }).waitFor();
  assert.ok(!(await page.locator("body").textContent()).includes("novi_pub_"));
  await shot(page, "list");
  const guest = await browser.newContext(options);
  const view = await open(guest, true);
  const heading = (title) =>
    view.getByRole("heading", { name: title, exact: true }).first().waitFor();
  const read = async (title) => {
    await heading(title);
    for (const card of await view.locator(".dash-card").all()) {
      await card.scrollIntoViewIfNeeded();
      await card.locator(".viz-skeleton").waitFor({ state: "hidden" });
    }
    await view.evaluate(() => scrollTo(0, 0));
    await view.waitForLoadState("networkidle");
  };
  await view.goto(address);
  await read(name);
  assert.equal(await view.locator(".dash-card").count(), 5);
  assert.equal(await view.getByText("This question cannot be shown.").count(), 0);
  await shot(view, "dashboard");
  const orders = view.locator(".dash-card").first();
  const before = await orders.textContent();
  if (viewport.width === 390) await button(view, "Filters").click();
  await view.getByRole("button", { name: /^Status/ }).click();
  await view.getByText("Completed", { exact: true }).last().click();
  if (await button(view, "Apply").isVisible()) await button(view, "Apply").click();
  if (viewport.width === 390) await view.keyboard.press("Escape");
  await view.waitForLoadState("networkidle");
  await view.waitForFunction(
    (text) => document.querySelector(".dash-card")?.textContent !== text,
    before,
  );
  await read(name);
  assert.notEqual(await orders.textContent(), before);
  assert.equal((await guest.cookies()).length, 0);
  const changed = "Orders and revenue";
  await save({ ...layout, revision: saved.revision, name: changed });
  await view.reload();
  await heading(name);
  await share();
  await button(page, "Publish changes").click();
  const review = page.getByRole("dialog", { name: "Publish changes", exact: true });
  await review
    .getByText(/Orders and revenue/)
    .first()
    .waitFor();
  await button(review, "Publish changes").click();
  await review.waitFor({ state: "hidden" });
  await view.reload();
  await read(changed);
  await page.goto("/admin/public-links");
  await page
    .getByText(/Orders and revenue · Board pack/)
    .first()
    .waitFor();
  await shot(page, "admin");
  await button(page, "Stop sharing").first().click();
  const stop = page.getByRole("dialog", { name: "Stop sharing", exact: true });
  await button(stop, "Stop sharing").click();
  await stop.waitFor({ state: "hidden" });
  await view.reload();
  await view.getByText("This link does not work. Ask whoever sent it for a new one.").waitFor();
  await shot(view, "closed");

  async function showQuestion(id, title, shotName) {
    const target = { kind: "question", id };
    const { revision, seal } = await send("public-links/preview", target);
    const made = await send("public-links", {
      target,
      revision,
      seal,
      label: "Weekly update",
      ends: null,
      lifetime: 60,
    });
    await view.goto(`/public#${made.token}`);
    await heading(title);
    await view.waitForLoadState("networkidle");
    if (shotName === "unavailable")
      await view.getByText("This question cannot be shown.").waitFor();
    await shot(view, shotName);
    await send(`public-links/${made.id}/stop`, { linkRevision: 1 });
  }
  await showQuestion(cards[3].questionId, "Orders by month", "question");
  // The query is allowed, but the table it expects does not exist.
  const missing = await send("questions", {
    name: "Returned items",
    collectionId,
    query: {
      type: "native",
      version: 1,
      datasourceId,
      language: "sql",
      tags: [],
      text: "select * from missing_returns",
    },
  });
  await showQuestion(missing.id, "Returned items", "unavailable");
  await guest.close();
  await admin.close();
  console.log(`${viewport.width} passed`);
}
try {
  for (const viewport of [
    { width: 1280, height: 820 },
    { width: 390, height: 844 },
  ])
    await walk(viewport);
} catch (error) {
  console.error(safe(error.stack));
  process.exitCode = 1;
} finally {
  await browser.close();
}
if (errors.length) {
  console.error(errors.join("\n"));
  if (process.argv.includes("--strict")) process.exitCode = 1;
}
