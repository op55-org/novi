// Chrome supplies real geometry, scroll anchoring and focus. Delay reads
// independently of one another without making the server sleep.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const base = option("--base");
const out = option("--out");
const files = join(option("--data-dir"), "files");
mkdirSync(files, { recursive: true });
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
try {
  const admin = await browser.newContext({ baseURL: base });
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
  async function warehouse(name, count) {
    const path = join(files, `${name}.sqlite`);
    const db = new DatabaseSync(path);
    try {
      db.exec("begin");
      for (let i = 0; i < count; i++) {
        const number = String(i).padStart(4, "0");
        db.exec(`create table "t${number}" (id integer primary key, label text)`);
      }
      db.exec("commit");
    } finally {
      db.close();
    }
    const { id } = await send("datasources", {
      name,
      engine: "sqlite",
      settings: { path },
      access: "query",
      profiling: false,
    });
    for (;;) {
      const { sync } = await send(`datasources/${id}`);
      if (sync.status === "failed") throw new Error("Could not sync the walkthrough tables.");
      if (sync.lastSyncedAt) return id;
      await wait(100);
    }
  }
  const wide = await warehouse("A warehouse", 501);
  const other = await warehouse("B warehouse", 30);
  // Everyone's own access to 120 of its tables, and a group's to one of those.
  const everyone = "00000000-0000-7000-8000-000000000001";
  const { id: readers } = await send("groups", { name: "Readers" });
  const { tables } = await send(`datasources/${wide}/table-list?limit=100&q=t03`);
  const more = await send(`datasources/${wide}/table-list?limit=20&q=t02`);
  const { revision, grants } = await send(`permissions/data/${wide}`);
  const access = (groupId, table) => ({
    groupId,
    datasourceId: wide,
    scope: { kind: "table", tableId: table.id },
    level: "query",
  });
  await send(
    `permissions/data/${wide}`,
    {
      revision,
      grants: [
        ...grants,
        ...[...tables, ...more.tables].map((table) => access(everyone, table)),
        ...tables.map((table) => access(readers, table)),
      ],
    },
    "PUT",
  );
  const storageState = await admin.storageState();
  for (const viewport of [
    { width: 1280, height: 820 },
    { width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({
      baseURL: base,
      storageState,
      viewport,
      hasTouch: viewport.width === 390,
      colorScheme: option("--themes"),
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (!["error", "warning"].includes(message.type())) return;
      if (message.location().url.includes(`${wide}/table-list`) && message.text().includes("503"))
        return;
      errors.push(message.text());
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const shot = (name) => page.screenshot({ path: join(out, `${viewport.width}-${name}.png`) });
    const touchTarget = async (control) => {
      if (viewport.width !== 390) return;
      await control.waitFor();
      const { width, height } = await control.boundingBox();
      assert.ok(height >= 44 && width >= 44, `${control} is ${width} by ${height}`);
    };
    const stable = () =>
      page.evaluate(
        () =>
          new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
      );
    async function place(row, method) {
      await row.waitFor();
      if (method === "pointer") await row.hover();
      else if (await row.evaluate((e) => e.matches("a"))) await row.focus();
      else await page.keyboard.press("ArrowDown");
      await stable();
      const { x, y } = await row.boundingBox();
      const point = { x: x + 34, y: y + 16 };
      if (method === "pointer") await page.mouse.move(point.x, point.y);
      const check = async () => {
        await stable();
        const after = await row.boundingBox();
        assert.ok(Math.abs(after.y - y) < 1, `${method} moved from ${y} to ${after.y}`);
        assert.ok(
          await row.evaluate(
            (row, { method, x, y }) =>
              method === "pointer"
                ? row.contains(document.elementFromPoint(x, y))
                : row === document.activeElement ||
                  row.id === document.activeElement.getAttribute("aria-activedescendant"),
            { method, ...point },
          ),
        );
      };
      await check();
      return {
        check,
        choose: () =>
          method === "pointer" ? page.mouse.click(point.x, point.y) : page.keyboard.press("Enter"),
      };
    }
    // Clearing a search takes a finger, and leaves the keyboard in its field.
    await page.goto("/browse");
    const search = page.getByRole("searchbox", { name: "Search tables" });
    await search.fill("cust");
    await touchTarget(button("Clear the search"));
    await button("Clear the search").click();
    assert.ok(await search.evaluate((e) => e === document.activeElement));
    // A list holds its place the same way at any width: on a phone it is tried once.
    for (const method of viewport.width === 390 ? ["pointer"] : ["pointer", "keyboard"]) {
      // SQLite has no schemas. Supply two controlled schema pages above
      // its real table choices, each released with the same row active.
      const parts = [Promise.withResolvers(), Promise.withResolvers()];
      let asked = 0;
      const schemas = `**/${wide}/schemas?*`;
      await page.route(schemas, async (route) => {
        const i = asked++;
        await parts[i].promise;
        await route.fulfill({
          json: {
            schemas: Array.from({ length: 50 }, (_, j) => ({
              name: `schema${i * 50 + j}`,
              tableCount: 1,
            })),
            nextCursor: i === 0 ? "next" : null,
          },
        });
      });
      await page.goto(`/admin/permissions?source=${wide}`);
      await page
        .getByRole("button", { name: /Different access/ })
        .first()
        .click();
      const trigger = page.getByRole("combobox", { name: "Schema or table" });
      await trigger.click();
      const row = page.getByRole("option", { name: "T0001", exact: true });
      const held = await place(row, method);
      for (const [i, part] of parts.entries()) {
        if (i === 1) {
          assert.equal(asked, 1);
          // Ask without moving the pointer or the search field's focus.
          await page
            .getByRole("group", { name: "Schemas", exact: true })
            .getByRole("button", { name: "Show more" })
            .evaluate((button) => button.click());
        }
        part.resolve();
        await page.getByRole("option", { name: `The schema${i * 50 + 49} schema` }).waitFor();
        await held.check();
      }
      await shot(`picker-${method}`);
      await held.choose();
      await page.getByRole("listbox", { name: "Schema or table" }).waitFor({ state: "hidden" });
      assert.equal(await trigger.textContent(), "T0001");
      await touchTarget(trigger);
      await touchTarget(button("Add"));
      await page.unroute(schemas);

      const waits = [Promise.withResolvers(), Promise.withResolvers()];
      const paths = [wide, other].map((id) => `**/${id}/table-list*`);
      for (const [i, path] of paths.entries()) {
        await page.route(path, async (route) => {
          const response = await route.fetch();
          await waits[i].promise;
          await route.fulfill({ response });
        });
      }
      await page.goto("/browse");
      const link = page.getByRole("link", { name: /^Customers/ }).first();
      const browse = await place(link, method);
      const expected = await link.getAttribute("href");
      for (const [i, gate] of waits.entries()) {
        gate.resolve();
        await page
          .getByRole("list", { name: `Tables in ${i ? "B" : "A"} warehouse` })
          .getByRole("link")
          .first()
          .waitFor();
        await browse.check();
      }
      await shot(`browse-${method}`);
      await browse.choose();
      await page.waitForURL(new URL(expected, base).href);
      for (const path of paths) await page.unroute(path);
    }
    // Hold the first group until the person is on a later one. Its end
    // stays visible after it arrives and must not walk the whole catalog.
    const arrivals = Promise.withResolvers();
    const target = `**/${wide}/table-list*`;
    let requests = 0;
    await page.route(target, async (route) => {
      requests++;
      const response = await route.fetch();
      await arrivals.promise;
      await route.fulfill({ response });
    });
    await button("Add to the question").click();
    await page.getByRole("option", { name: "Data from another table", exact: true }).click();
    const choice = page
      .getByRole("group", { name: "Sample data", exact: true })
      .getByRole("option", { name: "Orders", exact: true });
    const waiting = await place(choice, "pointer");
    await touchTarget(page.getByRole("combobox", { name: "Search tables and saved questions" }));
    arrivals.resolve();
    await page
      .getByRole("group", { name: "A warehouse", exact: true })
      .getByRole("option", { name: "T0049", exact: true })
      .waitFor();
    await wait(500);
    await waiting.check();
    assert.equal(requests, 1);
    await page.unroute(target);
    const reads = [];
    await page.route(`**/${wide}/table-list*`, async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const cursor = query.get("cursor");
      if (query.get("limit") === "100") return route.continue();
      reads.push(cursor);
      if (cursor && reads.length === 2)
        return route.fulfill({
          status: 503,
          json: { error: { code: "unavailable", message: "Try again." } },
        });
      await route.continue();
    });
    await page.goto(`/admin/data-model/${wide}`);
    await page
      .getByRole("link", { name: /^T0000/ })
      .first()
      .click();
    await touchTarget(button("More about Label"));
    await button("More about Label").click();
    await touchTarget(page.getByRole("combobox", { name: "What Label points to" }));
    await page.getByRole("combobox", { name: "What Label points to" }).click();
    const list = page.getByRole("listbox", { name: "What Label points to" });
    await list.getByRole("option", { name: /^T0049/ }).waitFor();
    const input = page.getByRole("combobox", { name: "Search tables" });
    await wait(500);
    await touchTarget(input);
    assert.deepEqual(reads, [null]);
    assert.ok(await list.evaluate((e) => e.clientHeight >= 100));
    await list.evaluate((e) => {
      e.scrollTop = e.scrollHeight;
    });
    await button("Retry").click();
    await list.getByRole("option", { name: /^T0099/ }).waitFor();
    await wait(500);
    assert.ok(reads[1]);
    assert.deepEqual(reads, [null, reads[1], reads[1]]);
    assert.ok(await input.evaluate((e) => e === document.activeElement));
    await shot("retry");
    // A group's long list ends in a button: scrolling past it reaches the next group.
    await page.goto(`/admin/permissions?source=${wide}`);
    const differs = page.getByRole("list", { name: "Where Everyone's access differs" });
    const rows = differs.locator(".perm-exception");
    await rows.nth(49).waitFor();
    await page.keyboard.press("End");
    await stable();
    await wait(500);
    assert.equal(await rows.count(), 50);
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      "The page is wider than the window.",
    );
    await shot("permissions-end");
    // Showing more leaves what was on screen where it was, and the keyboard on the button.
    const last = rows.nth(49);
    const showMore = page
      .locator(".perm-differs", { has: differs })
      .getByRole("button", { name: "Show more" });
    await showMore.focus();
    await stable();
    const before = await last.boundingBox();
    await page.keyboard.press("Enter");
    await rows.nth(99).waitFor();
    await stable();
    assert.ok(Math.abs((await last.boundingBox()).y - before.y) < 1);
    assert.ok(await showMore.evaluate((e) => e === document.activeElement));
    await page.reload();
    await rows.nth(49).waitFor();
    // All 100 of Readers' lines lead to Everyone's grants, of which only 50 are drawn.
    const drawn = await rows.locator(".perm-place").allTextContents();
    assert.equal(drawn.length, 50);
    const theirs = page.locator(".perm-differs", {
      has: page.getByRole("list", { name: "Where Readers's access differs" }),
    });
    const line = theirs.locator(".perm-exception");
    await theirs.getByRole("button", { name: "Show more" }).click();
    await line.nth(99).waitFor();
    const places = await line.locator(".perm-place").allTextContents();
    const far = places.findIndex((place) => !drawn.includes(place));
    await line.nth(far).getByRole("button", { name: "Go to Everyone" }).click();
    const control = page.getByRole("combobox", {
      name: `What Everyone may do on ${places[far]}`,
      exact: true,
    });
    await control.and(page.locator(":focus")).waitFor();
    const box = await control.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, `It is at ${box.y}.`);
    await shot("permissions-found");
    if (viewport.width === 390) {
      await page.goto("/question/new?mode=sql");
      await button("Tables").click();
      await touchTarget(page.getByPlaceholder("Search tables"));
    }
    console.log(
      `${viewport.width}: both arrivals stayed in place for click and Enter. One first part, one failure and one Retry. Search has focus.`,
    );
    await context.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
