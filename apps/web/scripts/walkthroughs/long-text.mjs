// What a person wrote may be one long run of letters: the longest name a
// thing takes, a description of 600. No page may be pushed wider than the
// window by it, on a laptop or a phone, and what is there to be read must
// be there to read. Only a browser lays a page out, so the widths are
// measured here.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT_COLLECTION_ID } from "@novi/core";
import { chromium } from "playwright-core";
import { madeLink } from "./public-address.mjs";

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const base = option("--base");
const out = option("--out");
mkdirSync(out, { recursive: true });

/** The longest name a thing takes, and a description, each one run of its own letter. */
const name = (letter) => letter.repeat(255);
const words = (letter) => letter.repeat(600);

const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
/** Everything out of its place, said together at the end: one page does not hide the next. */
const faults = [];
try {
  const admin = await browser.newContext({ baseURL: base });
  const send = async (path, data, method = data ? "POST" : "GET") => {
    const response = await admin.request.fetch(`/api/v1/${path}`, {
      method,
      data,
      headers: { Origin: base, "X-Novi-Request": "1" },
    });
    assert.ok(response.ok(), `${path} returned ${response.status()}: ${await response.text()}`);
    return response.json();
  };
  await send("auth/sign-in", {
    email: process.env.NOVI_SCREENSHOT_EMAIL,
    password: process.env.NOVI_SCREENSHOT_PASSWORD,
  });
  const { datasources } = await send("datasources");
  const sample = datasources.find((source) => source.name === "Sample data");
  assert.ok(sample, "The sample data is missing.");
  const { tables } = await send(`datasources/${sample.id}/table-list?limit=100`);
  const orders = tables.find((table) => table.name === "orders");
  assert.ok(orders, "The sample's orders are missing.");
  // The table as the change starts from: another's change since is refused.
  const { id, displayName, description, visible, mainTime, edited } = await send(
    `tables/${orders.id}`,
  );
  await send(
    `tables/${id}`,
    {
      expected: { id, displayName, description, visible, mainTime, edited },
      description: words("T"),
    },
    "PATCH",
  );
  const shelf = await send("collections", {
    name: name("F"),
    description: words("L"),
    parentId: ROOT_COLLECTION_ID,
  });
  const question = await send("questions", {
    name: name("Q"),
    description: words("A"),
    collectionId: shelf.id,
    query: {
      type: "structured",
      version: 1,
      datasourceId: sample.id,
      source: { type: "table", schema: orders.schema, table: orders.name },
      stages: [
        { aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }] },
      ],
    },
  });
  const made = await send("dashboards", { name: name("D"), collectionId: shelf.id });
  const place = (y) => ({ id: randomUUID(), tabId: null, x: 0, y, w: 12 });
  const board = await send(
    `dashboards/${made.id}`,
    {
      revision: made.revision,
      name: made.name,
      description: words("B"),
      parameters: [],
      tabs: [],
      cards: [
        {
          ...place(0),
          h: 6,
          kind: "question",
          questionId: question.id,
          overrides: { title: name("C") },
        },
        { ...place(6), h: 1, kind: "heading", text: name("H") },
      ],
    },
    "PUT",
  );
  await send(
    "public-links/settings",
    { ...(await send("public-links/settings")), enabled: true },
    "PUT",
  );
  // A group whose name is one run, given the level that takes the most words to say.
  const group = await send("groups", { name: name("G") });
  const { revision: grantsRevision, grants } = await send(`permissions/data/${sample.id}`);
  await send(
    `permissions/data/${sample.id}`,
    {
      revision: grantsRevision,
      grants: [
        ...grants,
        {
          groupId: group.id,
          datasourceId: sample.id,
          scope: { kind: "source" },
          level: "query",
          native: true,
        },
      ],
    },
    "PUT",
  );
  const target = { kind: "dashboard", id: board.id };
  const { seal, revision } = await send("public-links/preview", target);
  const link = await madeLink(send, {
    target,
    seal,
    revision,
    label: "Long text",
    lifetime: 60,
    ends: null,
  });

  const storageState = await admin.storageState();
  for (const viewport of [
    { width: 1280, height: 820 },
    { width: 390, height: 844 },
  ]) {
    const phone = viewport.width === 390;
    const open = async (state) => {
      const context = await browser.newContext({
        baseURL: base,
        ...(state ? { storageState: state } : {}),
        viewport,
        hasTouch: phone,
        colorScheme: option("--themes"),
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (["error", "warning"].includes(message.type())) errors.push(message.text());
      });
      return page;
    };
    /** Measures the page once `shown` is on it, and says what stands out of the window. */
    const fits = async (page, screen, shown) => {
      await shown.waitFor();
      await page.evaluate(() =>
        document.fonts.ready.then(
          () =>
            new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
        ),
      );
      const [over, by] = await page.evaluate(() => [
        document.documentElement.scrollWidth - innerWidth,
        [...document.querySelectorAll("body *")]
          .filter((each) => each.getBoundingClientRect().right > innerWidth + 1)
          .slice(0, 5)
          .map((each) => `${each.tagName.toLowerCase()}.${each.getAttribute("class") ?? ""}`),
      ]);
      await page.screenshot({ path: join(out, `${viewport.width}-${screen}.png`) });
      console.log(`${viewport.width} ${screen}: ${over > 0 ? `${over} px too wide` : "fits"}`);
      if (over > 0) faults.push(`${viewport.width} ${screen}: ${over} px, ${by.join(", ")}`);
    };
    /** How many lines of its own height an element's text takes. */
    const lines = (element) =>
      element.evaluate((each) => {
        const { lineHeight } = getComputedStyle(each);
        return Math.round(each.getBoundingClientRect().height / Number.parseFloat(lineHeight));
      });

    /** Says where the page's trail is not whole, or, without the room for it, one link back in the bar. */
    const trail = async (page, screen, place) => {
      const bar = page.getByRole("navigation", { name: "Breadcrumbs" });
      const back = bar.getByRole("link", { name: place });
      await back.waitFor();
      const [links, room, edge] = [
        await bar.getByRole("link").count(),
        await bar.evaluate((each) => each.getBoundingClientRect().right),
        await back.evaluate((each) => each.getBoundingClientRect().right),
      ];
      if (links !== 1 || (await bar.getByRole("list").count()) !== 0 || edge > room) {
        faults.push(`${viewport.width} ${screen}: the trail is not one link back within the bar`);
      }
    };

    const page = await open(storageState);
    await page.goto("/question/new");
    const choices = page.getByRole("combobox", { name: "Search tables and saved questions" });
    await fits(page, "new-question", page.getByText(words("T")).first());
    // Found by its description alone, a question shows it, after where it is.
    await choices.fill("AAAA");
    await fits(page, "new-question-search", page.getByText(words("A")).first());
    await page.goto(`/question/${question.id}`);
    await fits(page, "question", page.getByRole("textbox", { name: "Question description" }));
    const title = page.getByRole("textbox", { name: "Question name" });
    if ((await lines(title)) < 2) {
      faults.push(`${viewport.width}: the question's name is cut to one line`);
    }
    if (await title.evaluate((each) => each.scrollHeight > each.clientHeight + 1)) {
      faults.push(`${viewport.width}: the question's name is taller than its field`);
    }
    await trail(page, "question", name("F"));
    await page.goto(`/collection/${shelf.id}`);
    await fits(page, "collection", page.getByRole("heading", { name: name("F") }));
    await trail(page, "collection", "Our analytics");

    await page.goto(`/dashboard/${board.id}`);
    const heading = page.getByRole("heading", { level: 1, name: name("D") });
    await fits(page, "dashboard", heading);
    await trail(page, "dashboard", name("F"));
    if ((await lines(heading)) < 2) {
      faults.push(`${viewport.width}: the dashboard's name is cut to one line`);
    }

    await page.goto(`/admin/permissions?source=${sample.id}`);
    const level = page
      .getByRole("combobox", { name: /^What G+ may do/ })
      .getByText("can build questions and write SQL");
    await fits(page, "permissions", level);
    if (await level.evaluate((each) => each.scrollWidth > each.clientWidth)) {
      faults.push(`${viewport.width}: what a group may do is cut short`);
    }
    await page.context().close();

    const visitor = await open(null);
    await visitor.goto(`/public#${link.token}`);
    await fits(visitor, "public-dashboard", visitor.getByRole("heading", { name: name("C") }));
    await visitor.context().close();
  }
  assert.deepEqual(faults, []);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
