// Check delivery through SMTP, with an audience whose two answers differ.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { EVERYONE_GROUP_ID, ROOT_COLLECTION_ID } from "@novi/core";
import { chromium } from "playwright-core";

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const base = option("--base"),
  out = option("--out");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const email = process.env.NOVI_SCREENSHOT_EMAIL;
const errors = [];
const button = (page, name) => page.getByRole("button", { name, exact: true });
const inbox = (n) => join(process.env.SMTP_INBOX, String(n));
let index = 0;
async function mail() {
  const path = inbox(++index);
  for (let attempt = 0; attempt < 600 && !existsSync(path); attempt++) await wait(100);
  assert.ok(existsSync(path), "The relay did not receive the message.");
  return readFileSync(path, "utf8");
}
// Decode the parts of the MIME message sent to the relay, keeping all images local.
function htmlOf(message) {
  const parts = message.split(/\r\n--[^\r\n]+\r\n/);
  const part = parts.find((p) => /^Content-Type: text\/html/im.test(p));
  assert.ok(part);
  const body = part.slice(part.indexOf("\r\n\r\n") + 4);
  let html = /encoding: base64/i.test(part)
    ? Buffer.from(body, "base64").toString()
    : Buffer.from(
        body
          .replace(/=\r\n/g, "")
          .replace(/=([\da-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16))),
        "binary",
      ).toString();
  for (const p of parts) {
    const cid = p.match(/Content-ID: <([^>]+)>/i)?.[1];
    if (cid)
      html = html.replace(
        `cid:${cid}`,
        `data:image/png;base64,${p
          .slice(p.indexOf("\r\n\r\n") + 4)
          .split("\r\n--")[0]
          .replace(/\s/g, "")}`,
      );
  }
  assert.ok(html.includes("data:image/png;base64,"));
  return html;
}
async function walk(viewport) {
  const context = await browser.newContext({
    baseURL: base,
    viewport,
    hasTouch: viewport.width === 390,
    colorScheme: option("--themes"),
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (["warning", "error"].includes(m.type())) errors.push(m.text());
  });
  const shot = async (name) => {
    await page.evaluate(() => document.fonts.ready);
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `${name} overflows`,
    );
    await page.screenshot({
      path: join(out, `${viewport.width}-${name}.png`),
      animations: "disabled",
    });
  };
  const send = async (path, data, method = data ? "POST" : "GET") => {
    const r = await context.request.fetch(`/api/v1/${path}`, {
      data,
      method,
      headers: { Origin: base, "X-Novi-Request": "1" },
    });
    assert.ok(r.ok(), `${path} returned ${r.status()}`);
    return r.json();
  };
  await send("auth/sign-in", { email, password: process.env.NOVI_SCREENSHOT_PASSWORD });
  await page.goto("/admin/subscriptions");
  await page.getByLabel("Host", { exact: true }).fill("127.0.0.1");
  await page.getByLabel("Port", { exact: true }).fill(process.env.SMTP_PORT);
  await page.getByText("Unprotected (this machine only)", { exact: true }).click();
  await page.getByLabel("From address", { exact: true }).fill("reports@example.org");
  await button(page, "Send a test").click();
  await page.getByText("Test sent to your address.").waitFor();
  await page.getByText("A successful test saves these settings.").waitFor();
  assert.ok((await mail()).includes(email));
  await shot("settings");
  const suffix = String(viewport.width);
  const group = await send("groups", { name: `Readers ${suffix}` });
  const colleague = `reader${suffix}@example.org`;
  const person = await send("users", {
    name: `North ${suffix}`,
    email: colleague,
    groupIds: [group.id],
    attributes: { country: "Sweden" },
  });
  const invited = `invited${suffix}@example.org`;
  await send("users", {
    name: `Pending ${suffix}`,
    email: invited,
    groupIds: [group.id],
    attributes: { country: "Sweden" },
  });
  const guest = await browser.newContext({
    baseURL: base,
    viewport,
    colorScheme: option("--themes"),
  });
  const accepted = await guest.request.post("/api/v1/auth/link/complete", {
    data: { token: new URL(person.invitation.url).hash.slice(7), password: "a-long-test-password" },
    headers: { Origin: base, "X-Novi-Request": "1" },
  });
  assert.ok(accepted.ok());
  const source = (await send("datasources")).datasources.find((s) => s.name === "Sample data");
  const datasourceId = source.id,
    collectionId = ROOT_COLLECTION_ID;
  const { tables } = await send(`datasources/${datasourceId}/table-list?limit=100`);
  const table = tables.find((t) => t.name === "customers");
  const col = (name) => ({ type: "column", name });
  const data = await send(`permissions/data/${datasourceId}`);
  await send(
    `permissions/data/${datasourceId}`,
    {
      revision: data.revision,
      grants: [
        {
          datasourceId,
          groupId: group.id,
          scope: { kind: "table", tableId: table.id },
          level: "view",
          rowPolicy: {
            type: "call",
            fn: "=",
            args: [col("country"), { type: "attribute", name: "country" }],
          },
        },
      ],
    },
    "PUT",
  );
  const content = await send("permissions/content");
  await send(
    "permissions/content",
    {
      revision: content.revision,
      grants: [{ groupId: EVERYONE_GROUP_ID, collectionId, level: "view" }],
    },
    "PUT",
  );
  const query = {
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "table", schema: null, table: "customers" },
    stages: [
      {
        breakouts: [{ name: "Country", expr: col("country") }],
        aggregations: [{ name: "Customers", expr: { type: "call", fn: "count", args: [] } }],
      },
    ],
  };
  const name = `Customer report ${suffix}`;
  const board = await send("dashboards", { name, collectionId });
  const cards = [];
  for (const type of ["bar", "table", "pivot"]) {
    const q = await send("questions", {
      name:
        type === "bar"
          ? "Customers by country"
          : type === "pivot"
            ? "Plans by country"
            : "By country",
      query:
        type === "pivot"
          ? {
              ...query,
              stages: [
                {
                  ...query.stages[0],
                  breakouts: [...query.stages[0].breakouts, { name: "Plan", expr: col("plan") }],
                },
              ],
            }
          : query,
      collectionId,
      visualization: { type, settings: {} },
    });
    cards.push({
      id: randomUUID(),
      questionId: q.id,
      kind: "question",
      tabId: null,
      x: (cards.length % 2) * 12,
      y: Math.floor(cards.length / 2) * 7,
      w: 12,
      h: 7,
      wiring: [{ parameterId: "plan", target: { type: "column", stage: 0, column: col("plan") } }],
    });
  }
  await send(
    `dashboards/${board.id}`,
    {
      name,
      revision: board.revision,
      description: null,
      parameters: [
        { name: "Plan", id: "plan", type: "text", slug: "plan", values: { source: "targets" } },
      ],
      tabs: [],
      questions: [],
      cards,
    },
    "PUT",
  );
  await page.goto(`/dashboard/${board.id}?plan=Free`);
  await button(page, "More").first().click();
  await page.getByRole("menuitem", { name: "Subscribe" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("searchbox").fill(`North ${suffix}`);
  await dialog.getByText(`North ${suffix}`, { exact: true }).click();
  await dialog.getByRole("searchbox").fill(`Pending ${suffix}`);
  await dialog.getByText(`Pending ${suffix}`, { exact: true }).click();
  await dialog.getByText(/Schedule time zone/).waitFor();
  await shot("subscribe");
  await button(dialog, "Subscribe").click();
  await dialog.waitFor({ state: "hidden" });
  await page.goto("/account");
  const label = new RegExp(`${name} · Mon · 09:00`);
  const row = page.getByRole("article", { name: label });
  const action = (row, what) =>
    row.getByRole("button", { name: new RegExp(`^${what} · ${label.source}`) });
  await action(row, "Send now").click();
  const messages = [await mail(), await mail()];
  const own = htmlOf(messages.find((m) => m.includes(email)));
  const theirs = htmlOf(messages.find((m) => m.includes(colleague)));
  assert.ok(theirs.includes("Sweden") && !theirs.includes("Germany"));
  assert.ok(own.includes("Germany") && own.includes("Plan Free"));
  await row.getByText(/2 of 3 sent/).waitFor();
  assert.ok(!messages.some((message) => message.includes(invited)));
  assert.ok(!existsSync(inbox(index + 1)), "An unaccepted address received a message.");
  await action(row, "Edit").click();
  if (viewport.width === 390) await dialog.getByRole("button", { name: /Filters/ }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Plan.*Free/ })
    .click();
  await page.getByText("Free", { exact: true }).last().waitFor();
  await page.keyboard.press("Escape");
  // Resetting a saved filter to nothing widens the report, so saving asks.
  if (viewport.width === 390) await dialog.getByRole("button", { name: /Filters/ }).click();
  await dialog.getByRole("button", { name: "Reset filters" }).click();
  if (viewport.width === 390) await page.keyboard.press("Escape");
  await button(dialog, "Save").click();
  const widening = page.getByRole("alertdialog", { name: "Save without Plan?" });
  await widening.getByText(/may include more rows/).waitFor();
  await shot("filter-reset");
  await button(widening, "Cancel").click();
  await widening.waitFor({ state: "hidden" });
  await button(dialog, "Cancel").click();
  await shot("account");
  const preview = await context.newPage();
  for (const width of [600, 360]) {
    await preview.setViewportSize({ width, height: 1400 });
    await preview.setContent(own);
    assert.ok(
      await preview.evaluate(
        () =>
          document.images[0].naturalWidth > 0 && document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await preview
      .getByRole("columnheader", { name: /Free, .+/ })
      .first()
      .waitFor();
    await preview
      .getByRole("columnheader", { name: /Total, .+/ })
      .first()
      .waitFor();
    assert.ok(
      await preview.evaluate(() => {
        const cells = [...document.querySelectorAll("td")].filter((cell) =>
          /^[\d,.]+$/.test(cell.textContent),
        );
        return (
          cells.length > 0 &&
          cells.every((cell) => {
            const text = document.createRange();
            text.selectNodeContents(cell);
            return text.getClientRects().length === 1 && cell.scrollWidth <= cell.clientWidth + 1;
          })
        );
      }),
      "A number wrapped or overflowed.",
    );
    await preview.evaluate(async () => {
      await Promise.all([...document.images].map((img) => img.decode()));
    });
    await preview.getByRole("main").screenshot({ path: join(out, `message-${width}.png`) });
  }
  await preview.getByRole("link", { name: "Open in Novi" }).click();
  await preview.getByRole("heading", { name, exact: true }).first().waitFor({ timeout: 12000 });
  assert.equal(JSON.parse(new URL(preview.url()).searchParams.get("~values")).plan, "Free");
  await preview.close();
  const stop = theirs.match(/href="([^"]+\/unsubscribe#[^"]+)"/)?.[1];
  assert.ok(stop);
  await guest.clearCookies();
  const confirm = await guest.newPage();
  let posts = 0;
  confirm.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/api/v1/unsubscribe")) posts++;
  });
  await confirm.goto(stop);
  await button(confirm, "Stop receiving").waitFor();
  assert.equal(posts, 0);
  await button(confirm, "Stop receiving").click();
  await confirm.getByText(/stopped receiving this dashboard/).waitFor({ timeout: 12000 });
  await confirm.screenshot({ path: join(out, `${suffix}-stopped.png`) });
  assert.equal(posts, 1);
  const signed = await guest.request.post("/api/v1/auth/sign-in", {
    data: { email: colleague, password: "a-long-test-password" },
    headers: { Origin: base, "X-Novi-Request": "1" },
  });
  assert.ok(signed.ok());
  await confirm.goto("/account");
  const copy = confirm.getByRole("article", { name: label });
  await action(copy, "Receive again").click();
  await action(copy, "Stop receiving").waitFor();
  const after = (await send("subscriptions")).subscriptions.find((s) => s.name === name);
  assert.equal(after.recipients, 3);
  await page.goto("/admin/subscriptions");
  await action(row, "Edit").waitFor();
  const updated = await send(`dashboards/${board.id}`);
  await send(
    `dashboards/${board.id}`,
    {
      name,
      revision: updated.revision,
      description: null,
      parameters: [],
      tabs: [],
      questions: [],
      cards: cards.map((card) => ({ ...card, wiring: [] })),
    },
    "PUT",
  );
  await page.goto("/account");
  await action(row, "Edit").press("Enter");
  await dialog.getByText(/Unavailable filter.*plan.*Free/).waitFor();
  assert.ok(await button(dialog, "Save").isDisabled());
  await shot("filter-gone");
  await button(dialog, "Remove filter").press("Enter");
  const confirmRemoval = page.getByRole("alertdialog");
  await confirmRemoval.getByText(/may include more rows/).waitFor();
  await button(confirmRemoval, "Remove and continue").press("Enter");
  // The button that asked is gone with its filter: the keyboard goes on from the dialog.
  await page.locator('[role="dialog"]:focus, [role="dialog"] :focus').waitFor();
  // A save goes with what the editor says it leads to, so it waits for that.
  await dialog.getByText(/Next delivery/).waitFor();
  await button(dialog, "Save").press("Enter");
  await dialog.waitFor({ state: "hidden" });
  const saved = await send(`subscriptions/${after.id}/edit`);
  assert.deepEqual(saved.spec.parameters, {});
  assert.equal(saved.revision, after.revision + 1);
  await guest.close();
  await context.close();
}
try {
  for (const viewport of [
    { width: 1280, height: 820 },
    { width: 390, height: 844 },
  ])
    await walk(viewport);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
