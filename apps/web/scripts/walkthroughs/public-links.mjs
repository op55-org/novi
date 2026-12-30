// An administrator and a separate browser with an empty cookie jar use
// the same served build. Only the administrator ever opens the application.
// On a phone it is walked again for the sizes of its controls and its
// layout, without what a filter's default and a replaced table answer.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ADMIN_GROUP_ID, ROOT_COLLECTION_ID } from "@novi/core";
import { chromium } from "playwright-core";
import { madeLink } from "./public-address.mjs";

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const base = option("--base");
const out = option("--out");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
const askingForValues = new WeakSet();
const button = (page, name) => page.getByRole("button", { name, exact: true });
const safe = (message) => message.replace(/novi_pub_[^\s"']+/g, "[address]");
async function open(context, visitor = false) {
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(safe(error.message)));
  page.on("console", (entry) => {
    if (!["warning", "error"].includes(entry.type())) return;
    if (
      entry.location().url.endsWith("/public-links/preview") &&
      entry.text().includes("400") &&
      askingForValues.delete(page)
    )
      return;
    if (entry.location().url.endsWith("/public/page") && entry.text().includes("404")) return;
    if (
      entry.text().includes("409") &&
      /\/public\/(run|values)$|\/public-links\/[^/]+\/(publish|take-over|stop)$/.test(
        entry.location().url,
      )
    )
      return;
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
  const request = async (context, path, data, method = data ? "POST" : "GET") => {
    const response = await context.request.fetch(`/api/v1/${path}`, {
      method,
      data,
      headers: { Origin: base, "X-Novi-Request": "1" },
    });
    assert.ok(response.ok(), `${path} returned ${response.status()}`);
    return response.json();
  };
  const send = (...args) => request(admin, ...args);
  await send("auth/sign-in", {
    email: process.env.NOVI_SCREENSHOT_EMAIL,
    password: process.env.NOVI_SCREENSHOT_PASSWORD,
  });
  const page = await open(admin);
  const phone = viewport.width === 390;
  const small = [];
  async function measure(p, screen) {
    if (!phone) return;
    const controls = await p
      .locator("button, input, textarea, select, summary, a[href], [role=option], [role=combobox]")
      .evaluateAll((nodes) =>
        nodes.flatMap((el) => {
          if (
            !el.closest(
              ".public-page, .public-state, .upload-confirm, .sharing, .sharing__settings, .ui-dialog, .ui-select__content",
            ) ||
            !el.checkVisibility({ visibilityProperty: true }) ||
            el.closest("[inert]")
          )
            return [];
          // The whole native label activates a radio, switch or checkbox.
          const target = el.closest("label") ?? el;
          const { width, height } = target.getBoundingClientRect();
          if (!width || !height) return [];
          return [
            {
              control:
                el.getAttribute("aria-label") ||
                (!el.matches("textarea,input") && el.textContent?.trim().slice(0, 35)) ||
                el.type ||
                el.tagName,
              width,
              height,
            },
          ];
        }),
      );
    if (screen !== "question") assert.ok(controls.length, screen);
    console.log(
      screen,
      controls
        .map(
          ({ control, width, height }) => `${control} ${Math.floor(width)}×${Math.floor(height)}`,
        )
        .join(", "),
    );
    small.push(
      ...controls.filter((c) => c.width < 44 || c.height < 44).map((c) => ({ ...c, screen })),
    );
  }
  const shot = async (p, name, sized = true) => {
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
    if (name !== "closed" && sized) await measure(p, name);
    await p.screenshot({
      path: join(out, `${viewport.width}-${name}.png`),
      animations: "disabled",
    });
  };
  await page.goto("/admin/public-links");
  const toggle = page.getByRole("switch", { name: /Allow public links/ });
  await toggle.waitFor();
  if (!(await toggle.isChecked())) {
    await page.locator("label").filter({ has: toggle }).click();
    await measure(page, "settings");
    await button(page, "Save").click();
    await button(page, "Save").waitFor({ state: "hidden" });
  }
  if (phone) {
    await page.locator("label").filter({ has: toggle }).click();
    await measure(page, "settings");
    await button(page, "Discard").click();
  }
  const collectionId = ROOT_COLLECTION_ID;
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
  const sales = randomUUID(),
    notes = randomUUID();
  const total = await send("questions", {
    name: "All orders",
    collectionId,
    query: {
      type: "native",
      version: 1,
      datasourceId,
      language: "sql",
      text: "select count(*) as order_count from orders",
      tags: [],
    },
  });
  const layout = {
    revision: board.revision,
    name,
    description: null,
    tabs: [
      { id: sales, name: "Sales" },
      { id: notes, name: "Notes" },
    ],
    cards: [
      ...cards.map((c) => ({ ...c, tabId: sales })),
      {
        id: randomUUID(),
        questionId: total.id,
        kind: "question",
        tabId: notes,
        x: 0,
        y: 4,
        w: 12,
        h: 4,
        wiring: [],
      },
      {
        id: randomUUID(),
        kind: "text",
        tabId: notes,
        x: 0,
        y: 0,
        w: 12,
        h: 4,
        text: "[More](https://example.com)",
      },
      {
        id: randomUUID(),
        kind: "link",
        tabId: notes,
        x: 12,
        y: 0,
        w: 12,
        h: 4,
        url: "https://example.com",
        title: "Go",
      },
    ],
    questions: [],
    parameters: [
      { name: "Sale day", id: "day", slug: "day", type: "date" },
      { name: "Period", id: "period", slug: "period", type: "date-range" },
      { name: "Status", id: "status", slug: "status", type: "text", values: { source: "targets" } },
    ],
  };
  const save = (data) => send(`dashboards/${board.id}`, data, "PUT");
  const saved = await save(layout);
  const share = async () => {
    await page.goto(`/dashboard/${board.id}`);
    if (phone) {
      const filter = page.getByRole("button", { name: /^Filters/ }).first();
      await filter.waitFor();
      const size = await filter.boundingBox();
      if (size) console.log(`signed-in Filters ${size.width}×${size.height}`);
      if (!size || size.height < 44 || size.width < 44)
        small.push({ screen: "signed-in Filters", ...size });
    }
    await button(page, "Share").first().click();
    await button(page, "Make a link").waitFor();
  };
  await share();
  await button(page, "Make a link").click();
  await page.getByText(/Shop activity · 8 cards/).waitFor();
  if (!phone) {
    const box = await button(page, "Make public link").boundingBox();
    assert.ok(box && box.y + box.height <= viewport.height, "The button is in view as it opens");
  }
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
  await button(page, "Advanced options").click();
  await page.getByRole("combobox", { name: "Refresh data after" }).click();
  await page.getByRole("option").first().waitFor();
  await measure(page, "refresh choices");
  await page.keyboard.press("Escape");
  const queries = page.locator(".sharing__summary details");
  assert.equal(await queries.count(), 1);
  assert.equal(await page.locator(".sharing__summary details[open]").count(), 0);
  await queries.first().locator("summary").click();
  assert.equal(await queries.locator("strong").count(), 6);
  assert.match((await queries.allInnerTexts()).join("\n"), /orders/i);
  await shot(page, "review");
  await button(page, "Make public link").click();
  // It closes on the row of the link, with the keyboard on its Copy.
  const copy = button(page, "Copy the address of “Board pack”");
  await copy.waitFor();
  assert.deepEqual(makes, [expectedEnd]);
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[role="dialog"]').length === 1 &&
      document.activeElement?.closest(".sharing__list"),
  );
  assert.ok(await copy.evaluate((element) => document.activeElement === element));
  const reference = (await page.locator(".sharing__list > li").first().textContent()).match(
    /L[A-Z0-9]{7}/,
  )?.[0];
  assert.ok(reference);
  // The browser is asked to copy before the address has come.
  await page.keyboard.press("Enter");
  await button(page, "Copied").waitFor();
  const address = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(address.startsWith(`${base}/public#novi_pub_`));
  assert.ok(!(await page.locator("body").innerHTML()).includes("novi_pub_"));
  await page.locator(".sharing__list > li").filter({ hasText: reference }).waitFor();
  await shot(page, "list");
  const guest = await browser.newContext(options);
  const view = await open(guest, true);
  const heading = (title) =>
    view.getByRole("heading", { name: title, exact: true }).first().waitFor();
  /** Waits until nothing the visitor sees is still waiting for its answer. */
  const answered = () =>
    view.waitForFunction(
      () => document.querySelector('[aria-busy="true"], [data-stale], .viz-skeleton') === null,
    );
  const read = async (title) => {
    await heading(title);
    for (const card of await view.locator(".dash-card").all()) {
      await card.scrollIntoViewIfNeeded();
      await card.locator(".viz-skeleton").waitFor({ state: "hidden" });
    }
    await view.evaluate(() => scrollTo(0, 0));
    await answered();
  };
  await view.goto(address);
  await read(name);
  assert.equal(await view.locator(".dash-card").count(), 5);
  assert.equal(await view.getByText("This question cannot be shown.").count(), 0);
  await shot(view, "dashboard");
  const openFilters = async () => {
    if (phone) await view.getByRole("button", { name: /^Filters/ }).click();
  };
  await openFilters();
  await measure(view, "filter list");
  for (const [name, label] of [
    [/^Sale day/, "Sale day"],
    [/^Period/, "Last day"],
  ]) {
    const chip = view.getByRole("button", { name });
    await chip.click();
    const day = view.getByLabel(label, { exact: true }).and(view.locator("input"));
    if (label === "Last day") await view.getByLabel("First day").fill("2027-03-01");
    await day.focus();
    await view.keyboard.type("12");
    assert.ok(await day.evaluate((e) => e.validity.badInput));
    await button(view, "Apply").click();
    assert.ok(await day.isVisible(), "An unfinished day must keep the editor open");
    await measure(view, label);
    await day.fill("2027-03-15");
    await button(view, "Apply").click();
    await chip.waitFor();
    await chip.click();
    assert.equal(await day.inputValue(), "2027-03-15");
    await day.clear();
    await button(view, "Apply").click();
    await chip.waitFor();
  }
  if (phone) await view.keyboard.press("Escape");
  const orders = view.locator(".dash-card").first();
  const before = await orders.textContent();
  await openFilters();
  await view.getByRole("button", { name: /^Status/ }).click();
  await view.getByRole("radio").first().waitFor();
  await measure(view, "choices");
  await view.getByText("Completed", { exact: true }).last().click();
  if (await button(view, "Apply").isVisible()) await button(view, "Apply").click();
  if (viewport.width === 390) await view.keyboard.press("Escape");
  await view.waitForFunction(
    (text) => document.querySelector(".dash-card")?.textContent !== text,
    before,
  );
  await read(name);
  assert.notEqual(await orders.textContent(), before);
  assert.equal((await guest.cookies()).length, 0);
  const target = { kind: "dashboard", id: board.id };
  const { links } = await send(`public-links?kind=dashboard&id=${board.id}`);
  const { id, maker } = links[0];
  const second = await browser.newContext(options);
  const { invitation } = await send("users", {
    name: "Kim Lane",
    email: `${randomUUID()}@example.test`,
    groupIds: [ADMIN_GROUP_ID],
  });
  const token = new URLSearchParams(new URL(invitation.url, base).hash.slice(1)).get("token");
  await request(second, "auth/link/complete", { token, password: randomUUID() });
  const replace = async () => {
    const { revision, seal, link } = await request(second, "public-links/preview", {
      ...target,
      linkId: id,
    });
    await request(second, `public-links/${id}/take-over`, {
      target,
      revision,
      seal,
      linkRevision: link.revision,
    });
  };
  const conflict = async (dialog, verb) => {
    const confirm = button(dialog, verb);
    const refused = page.waitForResponse((r) => r.status() === 409 && r.url().includes(id));
    await confirm.click();
    await refused;
    await dialog.getByText(/changed while/).waitFor();
    await dialog.getByText(/Published by Kim Lane/).waitFor();
    assert.match(await dialog.textContent(), /Dashboard.*Board pack/);
    await measure(page, verb);
    await confirm.click();
    await dialog.waitFor({ state: "hidden" });
  };
  // A second session publishes while the first still has its review open.
  const changed = "Orders and revenue";
  const renamed = await save({ ...layout, revision: saved.revision, name: changed });
  await share();
  await button(page, "Publish changes").waitFor();
  await measure(page, "changed");
  await button(page, "Publish changes").click();
  const review = page.getByRole("dialog", { name: "Publish changes", exact: true });
  await review
    .getByText(/Orders and revenue/)
    .first()
    .waitFor();
  await replace();
  const latest = "Weekly orders";
  await save({ ...layout, revision: renamed.revision, name: latest });
  await conflict(review, "Publish changes");

  // A tab requests its cards under the old publication. One document read
  // replaces them all and keeps the visitor's selection.
  const documents = [];
  view.on("request", (r) => {
    if (r.url().endsWith("/public/page")) documents.push(r);
  });
  await view.getByRole("tab", { name: "Notes" }).click();
  await view.getByRole("link", { name: "More" }).waitFor();
  await heading(latest);
  await measure(view, "links");
  const updated = view.waitForResponse(
    (r) =>
      r.url().endsWith("/public/run") &&
      r.ok() &&
      cards.some((card) => card.id === r.request().postDataJSON().cardId),
  );
  await view.getByRole("tab", { name: "Sales" }).click();
  await read(latest);
  assert.equal((await updated).request().postDataJSON().parameters.status, "Completed");
  assert.equal(documents.length, 1);
  await replace();
  await openFilters();
  await view.getByRole("button", { name: /^Status/ }).click();
  await button(view, "Reload").waitFor();
  assert.equal(documents.length, 1);
  await measure(view, "reload");
  await button(view, "Reload").click();
  await read(latest);
  assert.equal(documents.length, 2);

  await page.goto("/admin/public-links");
  const entry = page
    .locator(".sharing__list > li")
    .filter({ hasText: /Weekly orders · Board pack/ })
    .first();
  await button(entry, "Make it mine").waitFor();
  assert.ok((await entry.textContent()).includes(reference));
  await shot(page, "admin");
  await button(entry, "Make it mine").click();
  const takeover = page.getByRole("dialog", { name: "Make it mine" });
  await takeover.getByText(/Published by Kim Lane/).waitFor();
  assert.ok((await takeover.textContent()).includes(reference));
  const contents = takeover.locator("details").filter({ hasText: "What this link shows" });
  await contents.locator("summary").click();
  const visibleContents = (await contents.allInnerTexts()).join("\n");
  assert.match(visibleContents, /Go · https:\/\/example.com/);
  assert.match(visibleContents, /Orders by month/);
  assert.match(visibleContents, /^Status · Category or text · Is$/m);
  const listed = (part, name) =>
    part.getByRole("list", { name, exact: true }).getByRole("listitem").allTextContents();
  assert.deepEqual(await listed(contents, "Filters"), [
    "Orders · Status",
    "Revenue · Status",
    "Average order · Status",
    "Orders by month · Status",
    "Revenue by channel · Status",
  ]);
  assert.match(visibleContents, /^A visitor can clear it, which takes this condition away$/m);
  assert.deepEqual(await listed(contents, "Choices from"), ["orders.status"]);
  assert.match(visibleContents, /select count\(\*\) as order_count from orders/);
  await contents.getByText("order_count", { exact: true }).waitFor();
  await shot(page, "takeover");
  await contents.locator("summary").click();
  await replace();
  await conflict(takeover, "Make it mine");
  await entry.getByText(`Published by ${maker} on`).waitFor();
  await button(entry, "Stop sharing").click();
  const stop = page.getByRole("dialog", { name: "Stop sharing" });
  await stop.getByText(`Published by ${maker} on`).waitFor();
  await replace();
  await conflict(stop, "Stop sharing");
  await second.close();
  await view.reload();
  await view.getByText("This link does not work. Ask whoever sent it for a new one.").waitFor();
  await shot(view, "closed");

  async function show(target, title, look) {
    const { revision, seal } = await send("public-links/preview", target);
    const made = await madeLink(send, {
      target,
      revision,
      seal,
      label: "Weekly update",
      ends: null,
      lifetime: 60,
    });
    // Before a card draws that it waits, nothing says so: its answer itself is waited for.
    const response = view.waitForResponse((r) => r.url().endsWith("/public/run"));
    await view.goto(`/public#${made.token}`);
    await heading(title);
    await (await response).finished();
    await answered();
    await look();
    await send(`public-links/${made.id}/stop`, { linkRevision: 1 });
  }
  await show({ kind: "question", id: cards[3].questionId }, "Orders by month", () =>
    shot(view, "question"),
  );
  // A pivot of more headings than it can draw is shown as its rows, with a line that says why.
  // The page stays as wide as the window, and so does a card beside it: on a phone the line is
  // cut short, and its button opens it.
  const wide = {
    name: "Averages by day",
    query: {
      version: 1,
      type: "structured",
      datasourceId,
      source: { type: "table", schema: null, table: "orders" },
      stages: [
        {
          breakouts: [
            byChannel,
            { name: "Day", expr: call("time-bucket", [column("created_at")], { unit: "day" }) },
          ],
          aggregations: Array.from({ length: 6 }, (_, i) => ({
            name: `average_${i + 1}`,
            expr: call("avg", [call("+", [column("total"), { type: "literal", value: i }])]),
          })),
          limit: 500,
        },
      ],
    },
    visualization: {
      type: "pivot",
      settings: { rows: "Channel", pivot: "Day", totals: false },
    },
  };
  const averages = await send("questions", { ...wide, collectionId });
  // Its line names the column across, however long a title a person gave it.
  const long = `Day ${"x".repeat(196)}`;
  const named = await send("questions", {
    ...wide,
    name: "Averages by a long name",
    collectionId,
    visualization: {
      type: "pivot",
      settings: { ...wide.visualization.settings, columns: { Day: { title: long } } },
    },
  });
  const pair = await send("dashboards", { name: "Averages and orders", collectionId });
  await send(
    `dashboards/${pair.id}`,
    {
      revision: pair.revision,
      name: pair.name,
      description: null,
      tabs: [],
      parameters: [],
      questions: [],
      cards: [averages.id, cards[3].questionId].map((questionId, index) => ({
        id: randomUUID(),
        questionId,
        kind: "question",
        tabId: null,
        x: 12 * index,
        y: 0,
        w: 12,
        h: 8,
        wiring: [],
      })),
    },
    "PUT",
  );
  const looksWide =
    (count, shotName, title = "Created at: Day") =>
    async () => {
      const boxes = view.locator(".dash-card");
      assert.equal(await boxes.count(), count);
      for (const card of await boxes.all()) {
        await card.scrollIntoViewIfNeeded();
        await card.locator(".viz__body :is([role=grid], [role=figure])").first().waitFor();
      }
      await view.evaluate(() => scrollTo(0, 0));
      const line = view.locator(".viz__footer").first();
      await line.getByText(/^Too many columns for a pivot/).waitFor();
      // The window's width as the walkthrough set it: a page that grows can take the window with it.
      const across = await view.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(across <= viewport.width, `${shotName} is ${across} px wide`);
      for (const card of await boxes.all()) {
        const { x, width } = await card.boundingBox();
        assert.ok(
          x >= 0 && x + width <= viewport.width,
          `A card of ${shotName} is ${width} px wide`,
        );
      }
      if (phone) {
        const more = button(view, "More");
        await more.waitFor();
        const { x, width } = await more.boundingBox();
        assert.ok(x >= 0 && x + width <= viewport.width, `More of ${shotName} is off the screen`);
        await more.focus();
        await view.keyboard.press("Enter");
        const list = view.locator(".viz__notices");
        await list.getByText(`Choose fewer values or filter “${title}”.`).waitFor();
        const inside = await list.evaluate((el) => {
          const { left, right } = el.getBoundingClientRect();
          return (
            el.scrollWidth <= el.clientWidth &&
            left >= 0 &&
            right <= el.ownerDocument.body.clientWidth
          );
        });
        assert.ok(inside, `The open notice of ${shotName} leaves its box`);
        // The line's button stands in a line of words, which the sizes of the page's controls leave out.
        await shot(view, `${shotName}-more`, false);
        await view.keyboard.press("Escape");
        await list.waitFor({ state: "hidden" });
      }
      await shot(view, shotName, false);
    };
  await show({ kind: "question", id: averages.id }, wide.name, looksWide(1, "wide-question"));
  await show({ kind: "dashboard", id: pair.id }, pair.name, looksWide(2, "wide-dashboard"));
  await show(
    { kind: "question", id: named.id },
    "Averages by a long name",
    looksWide(1, "wide-long-name", long),
  );
  // Titles told apart by their last words, one of three lines on a phone, and a heading longer
  // than a phone is wide. On a phone each is whole, and its card grows by its lines; beside other
  // cards it stands on one line, and a pointer over it shows the rest.
  const told = await send("dashboards", { name: "Returning customers", collectionId });
  const toldCards = [
    ["October orders from returning customers in the North East", cards[0], 6, 4],
    ["October orders from returning customers in the North West", cards[0], 6, 4],
    ["Orders", cards[0], 6, 4],
    [
      "Orders by month from returning customers who bought through our distributors in the North",
      cards[3],
      6,
      8,
    ],
  ];
  await send(
    `dashboards/${told.id}`,
    {
      revision: told.revision,
      name: told.name,
      description: null,
      tabs: [],
      parameters: [],
      questions: [],
      cards: [
        {
          id: randomUUID(),
          kind: "heading",
          tabId: null,
          text: "Orders placed with our distributors by customers in the North West",
          x: 0,
          y: 0,
          w: 6,
          h: 1,
        },
        ...toldCards.map(([title, { questionId }, w, h], index) => ({
          id: randomUUID(),
          kind: "question",
          questionId,
          tabId: null,
          overrides: { title },
          x: 6 * index,
          y: 1,
          w,
          h,
          wiring: [],
        })),
      ],
    },
    "PUT",
  );
  await show({ kind: "dashboard", id: told.id }, told.name, async () => {
    for (const card of await view.locator(".dash-card").all()) {
      await card.scrollIntoViewIfNeeded();
      await card.locator(".viz-tile, [role=figure]").first().waitFor();
    }
    const names = view.locator(".dash-card__title, .dash-card__heading");
    assert.equal(await names.count(), 1 + toldCards.length);
    const cut = [];
    for (const name of await names.all()) {
      const words = await name.textContent();
      // Whether the last word is where a person sees it: words cut short are outside their box.
      const whole = await name.evaluate((element) => {
        element.scrollIntoView({ block: "center" });
        const text = element.firstChild;
        const last = document.createRange();
        last.setStart(text, text.data.lastIndexOf(" ") + 1);
        last.setEnd(text, text.length);
        const { left, right, top, bottom } = last.getBoundingClientRect();
        return element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
      });
      if (whole) continue;
      cut.push(words);
      await name.hover();
      assert.equal(await name.getAttribute("title"), words);
    }
    // Every name but "Orders" is longer than its card beside other cards.
    assert.equal(cut.length, phone ? 0 : toldCards.length, `Cut short: ${cut.join(", ")}`);
    if (phone) {
      const heights = await view
        .locator(".dash-card__body:has(.viz-tile)")
        .evaluateAll((bodies) => bodies.map((body) => body.getBoundingClientRect().height));
      assert.equal(heights.length, 3);
      assert.equal(new Set(heights).size, 1, `The numbers' cards leave them ${heights} px`);
    }
    for (const card of await view.locator(".dash-grid__item").all()) {
      const { x, width } = await card.boundingBox();
      assert.ok(x >= 0 && x + width <= viewport.width, `A card is ${width} px wide`);
    }
    await view.evaluate(() => scrollTo(0, 0));
    await shot(view, "titles", false);
  });
  // A required value belongs to the review, never to the public address.
  const required = await send("questions", {
    name: "Returned items",
    collectionId,
    query: {
      type: "native",
      version: 1,
      datasourceId,
      language: "sql",
      tags: [{ name: "place", displayName: "Region", kind: "value", type: "text" }],
      text: "select {{place}} as region",
    },
  });
  await page.goto(`/question/${required.id}`);
  if (phone) await button(page.getByRole("dialog", { name: "Region" }), "Close").click();
  await button(page, "Share").first().click();
  askingForValues.add(page);
  await button(page, "Make a link").click();
  const sqlReview = page.getByRole("dialog", { name: "Make public link" });
  await sqlReview.getByLabel("Region", { exact: true }).fill("East");
  await button(sqlReview, "Review SQL").click();
  await sqlReview.getByText(/Region · East/).waitFor();
  await sqlReview.getByText("What this link shows").click();
  assert.match((await sqlReview.allInnerTexts()).join("\n"), /select \{\{place\}\} as region/);
  await measure(page, "review-sql");
  await shot(page, "review-sql");
  await button(sqlReview, "Cancel").click();
  // Two cards of one title, and a third whose title spells what tells them apart.
  const shelves = await send("dashboards", { name: "Stock levels", collectionId });
  await send(
    `dashboards/${shelves.id}`,
    {
      revision: shelves.revision,
      name: "Stock levels",
      description: null,
      tabs: [],
      questions: [],
      parameters: [{ name: "Status", id: "status", slug: "status", type: "text" }],
      cards: ["Stock", "Stock", "Stock (card 1)"].map((title, i) => ({
        ...cards[0],
        id: randomUUID(),
        overrides: { title },
        x: 8 * i,
        wiring: i ? [] : cards[0].wiring,
      })),
    },
    "PUT",
  );
  await page.goto(`/dashboard/${shelves.id}`);
  await button(page, "Share").first().click();
  await button(page, "Make a link").click();
  const shelfReview = page.getByRole("dialog", { name: "Make public link" });
  await shelfReview.getByText("What this link shows").click();
  assert.deepEqual(await listed(shelfReview, "Filters"), ["Stock · Status Card 1"]);
  assert.deepEqual(await shelfReview.locator("details strong").allTextContents(), [
    "Stock Card 1",
    "Stock Card 2",
    "Stock (card 1)",
  ]);
  assert.deepEqual(await shelfReview.locator("details .ui-badge").allTextContents(), [
    "Card 1",
    "Card 1",
    "Card 2",
  ]);
  await shot(page, "review-places");
  await button(shelfReview, "Cancel").click();
  if (!phone) {
    // SQL with a default of its own answers by it while nothing was given for its filter, at the
    // start and after Reset, and not once the visitor clears the filter.
    const looks = [];
    for (const [title, text, required] of [
      ["Matching", "select count(*) as found from orders where 1 = 1 [[and id = {{order}}]]"],
      ["Chosen", "select {{order}} as chosen", true],
    ]) {
      const tag = { name: "order", kind: "value", type: "number", default: 2 };
      const { id } = await send("questions", {
        name: title,
        collectionId,
        query: {
          type: "native",
          version: 1,
          datasourceId,
          language: "sql",
          text,
          tags: [required ? { ...tag, required } : tag],
        },
      });
      looks.push({
        id: randomUUID(),
        questionId: id,
        kind: "question",
        tabId: null,
        x: 8 * looks.length,
        y: 0,
        w: 8,
        h: 4,
        wiring: [{ parameterId: "order", target: { type: "tag", name: "order" } }],
      });
    }
    const lookup = await send("dashboards", { name: "Order lookup", collectionId });
    const orderChoices = [
      { value: 0, label: "Zero" },
      { value: 2, label: "Two" },
    ];
    await send(
      `dashboards/${lookup.id}`,
      {
        revision: lookup.revision,
        name: "Order lookup",
        description: null,
        tabs: [],
        questions: [],
        parameters: [
          {
            name: "Order",
            id: "order",
            slug: "order",
            type: "number",
            values: { source: "list", options: orderChoices },
          },
        ],
        cards: looks,
      },
      "PUT",
    );
    const looked = { kind: "dashboard", id: lookup.id };
    const lookReview = await send("public-links/preview", looked);
    const lookLink = await madeLink(send, {
      target: looked,
      revision: lookReview.revision,
      seal: lookReview.seal,
      label: "Lookup",
      ends: null,
      lifetime: 60,
    });
    await view.goto(`/public#${lookLink.token}`);
    await heading("Order lookup");
    // What the two tables show under their columns, each number to its end: 1 is not 1,234.
    const answers = async (...expected) => {
      const cards = view.locator(".dash-card");
      let shown;
      for (let tries = 0; tries < 75; tries++) {
        shown = await cards.allTextContents();
        if (expected.every((text, i) => new RegExp(`${text}(?![\\d,])`).test(shown[i]))) return;
        await view.waitForTimeout(200);
      }
      throw new Error(`Expected ${expected.join(" and ")} in ${JSON.stringify(shown)}`);
    };
    const orderFilter = async (choose) => {
      await view.getByRole("button", { name: /^Order/ }).click();
      await choose();
    };
    await answers("found1", "chosen2");
    await orderFilter(async () => {
      await view.getByText("Zero", { exact: true }).last().click();
      if (await button(view, "Apply").isVisible()) await button(view, "Apply").click();
    });
    await answers("found0", "chosen0");
    await orderFilter(() => button(view, "Clear").click());
    await answers("found\\d\\d,\\d{3}", "cannot be shown");
    await shot(view, "cleared");
    await button(view, "Reset filters").click();
    await answers("found1", "chosen2");
    await send(`public-links/${lookLink.id}/stop`, { linkRevision: 1 });
  }
  // The same address sees fresh rows and only the fields reviewed for it.
  const tableName = `Dispatches${viewport.width}`;
  const upload = async (text, action, expected) => {
    await page
      .getByLabel("Delimited text file")
      .setInputFiles({ name: tableName + ".csv", mimeType: "text/csv", buffer: Buffer.from(text) });
    await page.locator(".upload-confirm").waitFor();
    const words = await page.locator(".upload-page").textContent();
    if (action === "Create table") assert.doesNotMatch(words, /public link/i);
    else {
      assert.match(words, /anyone with the public link/);
      assert.doesNotMatch(words, /Only administrators/);
      assert.ok(words.includes(uploadLink.reference));
      assert.match(words, expected);
      assert.match(words, /Questions and cards that read or name this table/);
      if (/Links can show values/.test(words)) {
        await button(page, "Show all").click();
        await page.getByText(`${uploadLink.reference} can show units as units.`).waitFor();
      }
      await shot(page, "upload-review");
    }
    await button(page, action).click();
    await page.locator(".viz-grid").waitFor({ timeout: 45000 });
  };
  await page.goto("/upload");
  await upload("region,units\nNorth,10", "Create table");
  const table = (await send("uploaded-tables")).tables.find((t) => t.name === tableName);
  const source = (await send("permissions/uploads")).source;
  const listing = await send("questions", {
    name: tableName,
    collectionId,
    query: {
      type: "structured",
      version: 1,
      datasourceId: source,
      source: { type: "table", schema: null, table: tableName },
      stages: [{}],
    },
  });
  const item = { kind: "question", id: listing.id };
  const approval = await send("public-links/preview", item);
  const uploadLink = await madeLink(send, {
    target: item,
    revision: approval.revision,
    seal: approval.seal,
    label: "Fulfilment",
    ends: null,
    lifetime: 60,
  });
  const replaceRows = async (text, expected) => {
    await page.goto(`/upload?table=${table.id}`);
    await button(page, "Replace rows").click();
    await upload(text, "Replace rows", expected);
  };
  await replaceRows(
    "region,units,internal_note\nEast,23,private_value",
    /internal_note stays private/,
  );
  const exposed = async (approved) => {
    const response = view.waitForResponse((r) => r.url().endsWith("/public/run"));
    if (approved) await view.reload();
    else await view.goto(`/public#${uploadLink.token}`);
    const body = await (await response).text();
    assert.ok(body.includes("East"));
    assert.equal(body.includes("internal_note"), approved);
    assert.equal(body.includes("private_value"), approved);
    await view.getByText("East", { exact: true }).first().waitFor();
  };
  await exposed(false);
  await page.goto(`/question/${item.id}`);
  await button(page, "Share").first().click();
  await page.locator(".sharing__list > li").filter({ hasText: uploadLink.reference }).waitFor();
  await button(page, "Publish changes").click();
  await review.getByText(/column added.*internal_note/).waitFor();
  await shot(page, "column-review");
  await button(review, "Publish changes").click();
  await review.waitFor({ state: "hidden" });
  await exposed(true);
  if (!phone) {
    await replaceRows(
      "region,internal_note\nEast,private_value",
      /Links will lose.*units.*show fewer/,
    );
    await replaceRows(
      "region,units,internal_note\nEast,95,private_value",
      /Links can show values.*units/,
    );
    await view.reload();
    await view.getByText("95", { exact: true }).first().waitFor();
    await replaceRows("other\nWest", /questions cannot be shown/);
    await view.reload();
    await view.getByText("This question cannot be shown.").first().waitFor();
    await shot(view, "unavailable");
  }
  await send(`public-links/${uploadLink.id}/stop`, { linkRevision: 2 });
  assert.deepEqual(small, []);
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
