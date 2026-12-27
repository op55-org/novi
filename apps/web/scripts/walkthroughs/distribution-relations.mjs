// Violin, density, network, and tree in the served app, on a new
// installation's sample data. On a desktop each is chosen from the picker
// on a question of its own and drawn; a setting changed in its panel and
// the drawing following; read with the pointer and the keyboard; shown as a
// table and back; and downloaded as SVG and PNG. Then a dashboard of all
// four, on cards of the smallest size and of a chart's: on the desktop,
// each expanded, and the page full screen; on a tablet,
// where a finger's swipe over a network scrolls the page and, in its
// expanded card too, moves nothing of the network, whose buttons do; and
// as a visitor sees it on a phone at its public link, signed in as nobody.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT_COLLECTION_ID } from "@novi/core";
import { chromium } from "playwright-core";
import { drawFinger } from "../finger.mjs";

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const base = option("--base");
const out = option("--out");
mkdirSync(out, { recursive: true });
const errors = [];

const column = (name) => ({ type: "column", name });
const call = (fn, args, options) => ({ type: "call", fn, args, options });
const by = (name) => ({ name, expr: column(name) });
const count = { name: "count", expr: call("count", []) };

/**
 * Each type: a question of the sample shop it is for, the setting changed,
 * and the words a person should read: in the drawing's description before
 * and after the change, under the pointer, and from the keyboard.
 */
const TYPES = [
  {
    name: "Violin",
    question: "Order totals by status",
    table: "orders",
    stage: {},
    drawn: /violin/i,
    setting: { label: "Width", option: "By number of rows" },
    hovered: /median [\d,.]+, quartiles/,
  },
  {
    name: "Density",
    question: "Orders by total and discount",
    table: "orders",
    stage: {
      breakouts: [
        { name: "total", expr: call("bin", [column("total")], { width: 50, origin: 0 }) },
        { name: "discount", expr: call("bin", [column("discount")], { width: 5, origin: 0 }) },
      ],
      aggregations: [count],
    },
    automatic: true,
    drawn: /cells in \d+ columns and \d+ rows/,
    setting: { label: "Cells", option: "Contours" },
    changed: /smoothed/,
    hovered: /Count: [\d,]+/,
  },
  {
    name: "Network",
    question: "Views from source to page",
    table: "page_views",
    stage: {
      breakouts: [by("source"), by("page")],
      aggregations: [{ name: "views", expr: call("sum", [column("views")]) }],
    },
    drawn: /Network of \d+ nodes and \d+ directed links/,
    setting: { toggle: "Arrows" },
    changed: /Network of \d+ nodes and \d+ links/,
    // A thing's own words: a link's name both its ends.
    hovered: /^[^→—\n]+: [\d,]+(?: \([\d,]+ in, [\d,]+ out\))?$/m,
  },
  {
    name: "Tree",
    question: "Customers by country and city",
    table: "customers",
    stage: { breakouts: [by("country"), by("city")], aggregations: [count] },
    drawn: /Count by Country, the 10 largest: United States [\d,]+/,
    setting: { label: "Order", option: "Largest first" },
    changed: /Total \(x 0[^)]*\), United States \(/,
    hovered: /Count: [\d,]+/,
  },
];

const browser = await chromium.launch({ channel: "chrome" });

/** A page whose errors, warnings, and blocked requests fail the walkthrough. */
async function open(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  // A question changed and not saved asks before it is left.
  page.on("dialog", (dialog) => dialog.accept());
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (entry) => {
    if (["warning", "error"].includes(entry.type())) errors.push(entry.text());
  });
  await page.addInitScript(() =>
    document.addEventListener("securitypolicyviolation", (event) =>
      console.error(`Blocked by ${event.effectiveDirective}: ${event.blockedURI}`),
    ),
  );
  return page;
}

/**
 * One part of the walk. What fails in it is said, with what each page
 * showed, and the parts after it are walked all the same.
 */
async function part(name, walked) {
  try {
    await walked();
  } catch (error) {
    errors.push(`${name}: ${error.message}`);
    process.exitCode = 1;
    let at = 0;
    for (const context of browser.contexts())
      for (const page of context.pages())
        await page.screenshot({ path: join(out, `failed-${name}-${at++}.png`) }).catch(() => {});
  }
}

const contextOf = (options) =>
  browser.newContext({
    baseURL: base,
    colorScheme: option("--themes"),
    reducedMotion: "reduce",
    ...options,
  });

/** Sends a request as the administrator signed in to `context`. */
const sender =
  (context) =>
  async (path, data, method = data ? "POST" : "GET") => {
    const response = await context.request.fetch(`/api/v1/${path}`, {
      method,
      data,
      headers: { Origin: base, "X-Novi-Request": "1" },
    });
    assert.ok(response.ok(), `${path} returned ${response.status()}: ${await response.text()}`);
    return response.json();
  };

const signIn = (send) =>
  send("auth/sign-in", {
    email: process.env.NOVI_SCREENSHOT_EMAIL,
    password: process.env.NOVI_SCREENSHOT_PASSWORD,
  });

/** Shoots the window once its fonts and two frames are drawn. */
async function shot(page, name) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  // Against the screen's width: a phone's window grows to hold a page wider than it.
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(wide <= page.viewportSize().width, `${name} is ${wide} pixels wide`);
  await page.screenshot({ path: join(out, `${name}.png`), animations: "disabled" });
}

/** The words that describe a drawing to someone who cannot see it. */
const describedBy = (figure) =>
  figure.evaluate(
    (node) =>
      document.getElementById(node.getAttribute("aria-describedby") ?? "")?.textContent ?? "",
  );

/** Waits until a drawing's description reads as `pattern`, and returns it. */
async function described(figure, pattern, what) {
  await figure.waitFor();
  let text = "";
  for (let tries = 0; tries < 100; tries++) {
    text = await describedBy(figure);
    if (pattern.test(text)) return text;
    await figure.page().waitForTimeout(100);
  }
  throw new Error(`${what} is described as “${text}”, not ${pattern}`);
}

/** What the tooltip over a drawing says, or nothing. */
const tooltip = (figure) =>
  figure.evaluate((node) =>
    [...node.querySelectorAll("[aria-hidden=true]")]
      .filter((each) => each instanceof HTMLElement && each.offsetWidth > 0)
      // biome-ignore lint/performance/useDomNodeTextContent: the lines as they are shown, apart.
      .map((each) => each.innerText)
      .join("\n")
      .trim(),
  );

/** Moves the pointer over a drawing until its tooltip reads as `pattern`. */
async function hover(figure, pattern, what) {
  const page = figure.page();
  const box = await figure.boundingBox();
  assert.ok(box, `${what} is not on the page`);
  const seen = new Set();
  // From the middle outward, a row of the drawing at a time.
  const rows = Array.from({ length: Math.floor(box.height / 14) }, (_, row) => row * 14 + 7);
  rows.sort((a, b) => Math.abs(a - box.height / 2) - Math.abs(b - box.height / 2));
  for (const y of rows) {
    for (let x = 6; x < box.width; x += 10) {
      await page.mouse.move(box.x + x, box.y + y);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
      const text = await tooltip(figure);
      if (pattern.test(text)) return text;
      if (text) seen.add(text);
    }
  }
  throw new Error(
    `No tooltip of ${what} reads ${pattern}; they read ${[...seen].slice(0, 4).join(" / ")}`,
  );
}

/** What the keyboard's cursor on a drawing says. */
const said = (figure) =>
  figure.evaluate((node) =>
    [...node.querySelectorAll("[aria-live]")]
      .map((each) => each.textContent)
      .join(" ")
      .trim(),
  );

/**
 * Steps through a drawing's items, along what it reads first and then down
 * to the next: some step says another item, and `i` reads the place. Every
 * key says an amount, but Down where nothing is next: it says the name of
 * what it is on, so that the key is heard.
 */
async function step(figure, what) {
  const { keyboard } = figure.page();
  await figure.focus();
  const heard = [];
  const steps = ["ArrowRight", "ArrowRight", "ArrowDown", "ArrowDown"];
  for (const key of [...steps, "i"]) {
    await keyboard.press(key);
    await figure.page().waitForTimeout(150);
    heard.push(await said(figure));
  }
  console.log(`  ${what} by the keyboard: ${heard.join(" | ")}`);
  assert.ok(
    heard.every((text, at) => (steps[at] === "ArrowDown" ? text !== "" : /\d/.test(text))),
    `${what} says no amount at some step: ${heard.join(" | ")}`,
  );
  assert.ok(
    new Set(heard.slice(0, steps.length)).size > 1,
    `${what} says the same at every step: ${heard[0]}`,
  );
  await shot(figure.page(), `${what}-6-keyboard`);
  await keyboard.press("Escape");
}

/**
 * Whether two pictures show a drawing alike. Chrome smooths an edge a
 * little otherwise when it paints a part of the page again (by up to 30 of
 * 255); a mark that moved a pixel or took another color differs by more.
 */
const alike = async (page, one, other) =>
  one.equals(other) ||
  page.evaluate(
    async (pictures) => {
      const [a, b] = await Promise.all(
        pictures.map(async (picture) => {
          const bytes = Uint8Array.from(atob(picture), (each) => each.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
          canvas.drawImage(bitmap, 0, 0);
          return canvas.getImageData(0, 0, bitmap.width, bitmap.height);
        }),
      );
      if (a.width !== b.width || a.height !== b.height) return false;
      return a.data.every((value, at) => Math.abs(value - b.data[at]) <= 48);
    },
    [one.toString("base64"), other.toString("base64")],
  );

/**
 * A drawing's picture once two in a row are the same; given the one from
 * `before` a change, once they are another, or as they are when they stay it.
 */
async function still(figure, before) {
  let last = await figure.screenshot();
  for (let tries = 0; tries < 30; tries++) {
    await figure.page().waitForTimeout(100);
    const next = await figure.screenshot();
    if (next.equals(last) && !(before && (await alike(figure.page(), before, next)))) break;
    last = next;
  }
  return last;
}

/** Clicks one of the panel's choices, beside one another or in a list. */
async function choose(page, { label, option: wanted, toggle }) {
  if (toggle) {
    await page.locator("label").filter({ hasText: toggle }).first().click();
    return;
  }
  const beside = page.getByRole("radio", { name: wanted, exact: true });
  if (await beside.count()) {
    await page.locator("label").filter({ has: beside }).or(beside).first().click();
    return;
  }
  await page.getByRole("combobox", { name: new RegExp(`^${label}`) }).click();
  await page.getByRole("option", { name: wanted, exact: true }).click();
}

/** Saves a drawing's picture from its Download menu and checks the file. */
async function download(page, format, question) {
  await page.getByRole("button", { name: "Download", exact: true }).click();
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: format, exact: true }).click(),
  ]);
  const path = join(out, file.suggestedFilename());
  await file.saveAs(path);
  const bytes = readFileSync(path);
  assert.ok(bytes.length > 2000, `${path} holds ${bytes.length} bytes`);
  if (format === "PNG") assert.equal(bytes.subarray(1, 4).toString("latin1"), "PNG");
  else {
    const svg = bytes.toString("utf8");
    assert.ok(svg.startsWith("<svg") && svg.includes(question), `${path} does not name itself`);
  }
}

/** One type on a question's page: chosen, changed, read, as a table, and downloaded. */
async function onQuestion(page, type, id) {
  console.log(type.name);
  await page.goto(`/question/${id}`);
  const picker = page.getByRole("button", { name: /^Chart type:/ });
  await picker.waitFor();
  await page.locator(".viz-grid, .viz-chart").first().waitFor();
  assert.match(
    (await picker.getAttribute("aria-label")) ?? (await picker.textContent()),
    type.automatic ? new RegExp(type.name) : /./,
    `${type.name} should be drawn automatically`,
  );
  await picker.click();
  const list = page.getByRole("complementary", { name: "Visualizations" });
  await list.getByRole("button", { name: type.name, exact: true }).click();
  await shot(page, `${type.name}-1-picker`);
  await page.getByRole("button", { name: "Close Visualization" }).click();
  const figure = page.locator(".viz-chart [role=figure]");
  const before = await described(figure, type.drawn, type.name);
  console.log(`  ${before.slice(0, 220)}`);
  await shot(page, `${type.name}-2-drawn`);
  const words = await hover(figure, type.hovered, type.name);
  console.log(`  under the pointer: ${words.replaceAll("\n", " / ")}`);
  await shot(page, `${type.name}-3-hover`);
  await page.mouse.move(2, 2);
  await step(figure, type.name);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".question-result__panel--settings").waitFor();
  const picture = await still(figure);
  await choose(page, type.setting);
  if (type.changed) await described(figure, type.changed, `${type.name}, changed`);
  assert.ok(
    !(await alike(figure.page(), picture, await still(figure, picture))),
    `${type.name} is drawn the same after its setting changed`,
  );
  await shot(page, `${type.name}-4-setting`);
  await page.getByRole("button", { name: "Close Settings" }).click();

  await page
    .locator("label")
    .filter({ hasText: /^Table$/ })
    .click();
  await page.locator(".viz-grid [role=gridcell]").first().waitFor();
  await shot(page, `${type.name}-5-table`);
  await page
    .locator("label")
    .filter({ hasText: /^Chart$/ })
    .click();
  await described(figure, type.changed ?? type.drawn, `${type.name}, back from the table`);
  for (const format of ["SVG", "PNG"]) await download(page, format, type.question);
}

const cardOf = (page, title) => page.getByRole("region", { name: title, exact: true });
const small = (type) => `${type.name}, small`;

/** Every card of the dashboard drawn, each in the words of its type. */
async function readCards(page, where) {
  for (const type of TYPES) {
    for (const title of [small(type), type.question]) {
      const card = cardOf(page, title);
      await card.scrollIntoViewIfNeeded();
      const figure = card.locator(".viz-chart [role=figure]");
      await described(figure, type.drawn, `${title} ${where}`);
      const box = await figure.boundingBox();
      console.log(`  ${where}: ${title} is ${Math.round(box.width)} by ${Math.round(box.height)}`);
    }
  }
}

/** Swipes a finger down over an element, by `by` pixels. */
async function swipe(page, element, by = 160) {
  const box = await element.boundingBox();
  await drawFinger(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, by);
  await page.waitForTimeout(300);
}

const DESKTOP = { viewport: { width: 1280, height: 820 } };
const touch = (width, height) => ({
  viewport: { width, height },
  isMobile: true,
  hasTouch: true,
});

async function walk() {
  const admin = await contextOf(DESKTOP);
  const send = sender(admin);
  await signIn(send);
  const { datasources } = await send("datasources");
  const datasourceId = datasources.find((source) => source.name === "Sample data").id;
  for (const type of TYPES) {
    const made = await send("questions", {
      name: type.question,
      collectionId: ROOT_COLLECTION_ID,
      query: {
        type: "structured",
        version: 1,
        datasourceId,
        source: { type: "table", schema: null, table: type.table },
        stages: [type.stage],
      },
    });
    type.id = made.id;
  }
  const page = await open(admin);
  for (const type of TYPES) await part(type.name, () => onQuestion(page, type, type.id));

  // The dashboard: a row of the smallest cards, then each on a card of a chart's size.
  const name = "Shapes and links";
  const board = await send("dashboards", { name, collectionId: ROOT_COLLECTION_ID });
  const card = (type, title, place) => ({
    id: randomUUID(),
    kind: "question",
    tabId: null,
    questionId: type.id,
    ...place,
    overrides: { title, visualization: { type: type.name.toLowerCase(), settings: {} } },
  });
  await send(
    `dashboards/${board.id}`,
    {
      revision: board.revision,
      name,
      description: null,
      parameters: [],
      tabs: [],
      cards: TYPES.flatMap((type, at) => [
        card(type, small(type), { x: at * 4, y: 0, w: 4, h: 3 }),
        card(type, type.question, { x: (at % 2) * 12, y: 3 + Math.floor(at / 2) * 7, w: 12, h: 7 }),
      ]),
    },
    "PUT",
  );
  const address = `/dashboard/${board.id}`;
  await part("desktop", async () => {
    await page.goto(address);
    await readCards(page, "on a desktop");
    await page.evaluate(() => scrollTo(0, 0));
    await shot(page, "dashboard-1-desktop");
    for (const type of TYPES) {
      await page.getByRole("button", { name: `Options for ${small(type)}`, exact: true }).click();
      await page.getByRole("menuitem", { name: "Expand", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: small(type), exact: true });
      await described(dialog.locator("[role=figure]"), type.drawn, `${type.name}, expanded`);
      await shot(page, `dashboard-2-expanded-${type.name}`);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
    }
    await page.getByRole("button", { name: "Full screen", exact: true }).click();
    await described(
      cardOf(page, TYPES[0].question).locator("[role=figure]"),
      TYPES[0].drawn,
      "Full screen",
    );
    await shot(page, "dashboard-3-full-screen");
    await page.getByRole("button", { name: "Leave full screen", exact: true }).click();
  });

  // Under a finger: a swipe over a network scrolls past it.
  const cookies = await admin.storageState();
  await part("tablet", async () => {
    const context = await contextOf({ ...touch(900, 800), storageState: cookies });
    const held = await open(context);
    await held.goto(address);
    await readCards(held, "on a tablet");
    const network = cardOf(held, "Views from source to page").locator("[role=figure]");
    await network.scrollIntoViewIfNeeded();
    // In the middle of the window, or as near it as the page's end lets it
    // be: there is page above it to scroll back to.
    await network.evaluate((node) => node.scrollIntoView({ block: "center" }));
    const from = (await network.boundingBox()).y;
    await swipe(held, network);
    const moved = (await network.boundingBox()).y - from;
    console.log(`  a swipe over the network scrolled the page ${moved} pixels`);
    assert.ok(moved > 80, `A swipe over a network moved the page ${moved} pixels`);
    // Opened large, a swipe leaves the network where it is, and its buttons move it.
    await held
      .getByRole("button", { name: "Options for Views from source to page", exact: true })
      .click();
    await held.getByRole("menuitem", { name: "Expand", exact: true }).click();
    const dialog = held.getByRole("dialog", { name: "Views from source to page", exact: true });
    const large = dialog.locator("[role=figure]");
    await described(large, /Network of/, "The network, expanded on a tablet");
    const drawn = await still(large);
    await swipe(held, large);
    assert.ok(await alike(held, drawn, await still(large)), "A swipe moved the network");
    await large.tap();
    await dialog.getByRole("button", { name: "Zoom in", exact: true }).tap();
    assert.ok(
      !(await alike(held, drawn, await still(large, drawn))),
      "Zoom in moved nothing of the network",
    );
    await shot(held, "dashboard-5-tablet-network-moved");
    await context.close();
  });

  // As a visitor sees it: another browser, with no session.
  const settings = await send("public-links/settings");
  if (!settings.enabled) await send("public-links/settings", { ...settings, enabled: true }, "PUT");
  const target = { kind: "dashboard", id: board.id };
  const { revision, seal } = await send("public-links/preview", target);
  const { token } = await send("public-links", {
    target,
    revision,
    seal,
    label: "Shapes and links",
    ends: null,
    lifetime: 3600,
  });
  await part("visitor", async () => {
    const guest = await contextOf(touch(390, 844));
    const view = await open(guest);
    await view.goto(`/public#${token}`);
    await view.getByRole("heading", { name, exact: true }).first().waitFor();
    await readCards(view, "for a visitor on a phone");
    await view.evaluate(() => scrollTo(0, 0));
    await shot(view, "public-phone");
    assert.equal((await guest.cookies()).length, 0);
    await guest.close();
  });
  await admin.close();
}

try {
  await walk();
} catch (error) {
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  await browser.close();
}
if (errors.length) {
  console.error(errors.join("\n"));
  if (process.argv.includes("--strict")) process.exitCode = 1;
}
