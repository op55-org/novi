// A calendar in both layouts, a timeline, a before and after of two numbers
// and of one number in two years, and a map of countries: each chosen from
// the chart types on a saved question, one setting changed and its drawing
// following, read by pointer and by keyboard, seen as its rows and back,
// and downloaded as a picture; then all six on a dashboard at a chart's
// least card, in full screen, at a phone's width, and on a public link for
// a visitor. What is checked is what a person reads: the words drawn, the
// chart's description, the tooltip, and what a screen reader is told, each
// against the rows time-and-place-charts-prepare.mjs wrote.
//
// Every part runs, whatever failed before it, and each failure is printed
// with the words that were there instead.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { CATEGORIES, COUNTRIES, DAYS, SHOPS, WORK } from "./time-and-place-charts-prepare.mjs";

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const base = option("--base");
const theme = option("--themes");
const out = option("--out");
const LAPTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
mkdirSync(out, { recursive: true });

const faults = [];
const fault = (where, what) => {
  faults.push(`${where}: ${what}`);
  console.log(`  FAILED ${where}: ${what}`);
};
/** What keeps `text` from holding each of `wanted`, words or a pattern, and none of `unwanted`. */
const wrongIn = (text, wanted, unwanted = []) => {
  const has = (each) => (each instanceof RegExp ? each.test(text) : text.includes(each));
  return [
    ...wanted.filter((each) => !has(each)).map((each) => `no ${each} in "${text}"`),
    ...unwanted.filter(has).map((each) => `${each} in "${text}"`),
  ];
};
const holds = (where, text, wanted, unwanted) => {
  for (const each of wrongIn(text, wanted, unwanted)) fault(where, each);
};

const number = (value) => value.toLocaleString("en-US");
const dayOf = (iso) =>
  new Date(iso).toLocaleDateString("en-US", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
const signed = (value) => (value > 0 ? `+${number(value)}` : number(value));
const orders = new Map(DAYS.map(([iso, count]) => [dayOf(iso), number(count)]));
const counts = DAYS.map(([, count]) => count);

/** That a text names a day of the rows with its orders. */
const aDay = (text) =>
  [...orders].some(
    ([day, count]) => text.includes(day) && text.includes(`Sum of Orders: ${count}`),
  );
/** That it names a piece of work with its team, its state, and the days it starts and ends. */
const aPiece = (text) =>
  WORK.some(([task, team, state, start, end]) =>
    [task, team, state, dayOf(start), dayOf(end)].every((word) => text.includes(word)),
  );
/** That it names a row with its two numbers and what changed between them. */
const aChange = (rows) => (text) =>
  rows.some(([name, before, after]) =>
    [name, number(before), number(after), after === before ? "0" : signed(after - before)].every(
      (word) => text.includes(word),
    ),
  );
/** That it names a country with one of its numbers. */
const aCountry = (at) => (text) =>
  COUNTRIES.some((row) => text.includes(row[0]) && text.includes(number(row[at])));

/**
 * What a tap on the mark whose tooltip is `text` is on: its menu's first
 * words, the action that leads to its rows, words of theirs, and words of
 * another mark's rows.
 */
const tapped = (rows, { menu, action, shows = ([name]) => name }) => {
  return (text) => {
    const row = rows.find((each) => text.includes(shows(each)));
    const other = rows.find((each) => each !== row && shows(each) !== shows(row ?? each));
    assert.ok(row && other, `"${text}" names no row`);
    return { menu: menu(row), action, shows: shows(row), hides: shows(other) };
  };
};
const tappedDay = tapped(DAYS, {
  menu: ([, count]) => `Sum of Orders is ${number(count)}`,
  action: "See these Days",
  shows: ([iso]) => dayOf(iso),
});

/**
 * The six: the question that holds each, the chart type to choose, words of
 * its description and of its drawing, the setting to change and what then
 * reads otherwise, and whether a tooltip or an announcement names a row.
 * `rows` is how many rows its answer has, and `each` how many of them one
 * thing drawn stands for; `lines` are the rows a line each is drawn for,
 * and `tapped` what a tap on a mark leads to, by its tooltip.
 */
const CHARTS = [
  {
    key: "WEEKS",
    title: "Orders a day",
    type: "Calendar",
    rows: DAYS.length,
    describes: [
      `${DAYS.length} cells in 53 columns and 7 rows`,
      `Color shows Sum of Orders from ${Math.min(...counts)} to ${Math.max(...counts)}.`,
    ],
    writes: ["Jan 2025", "Dec", "Mon", "Sum of Orders"],
    change: (panel, page) => choose(panel, page, "Color scale", "Logarithmic"),
    after: {
      describes: [
        `Color shows Sum of Orders from ${Math.min(...counts)} to ${Math.max(...counts)} on a log scale`,
      ],
    },
    names: aDay,
    tapped: tappedDay,
    table: ["Day", "Sum of Orders", "Jan 1, 2025"],
  },
  {
    key: "MONTHS",
    title: "Orders a day by month",
    type: "Calendar",
    rows: DAYS.length,
    describes: [`${DAYS.length} cells in 53 columns and 7 rows`],
    writes: ["Jan 2025", "Mon"],
    change: (panel, page) => choose(panel, page, "Layout", "A row for each month"),
    after: {
      describes: [`${DAYS.length} cells in 31 columns and 12 rows`],
      writes: ["Jan 2025", "Dec 2025", "31"],
      loses: ["Mon"],
    },
    names: aDay,
    tapped: tappedDay,
    table: ["Day", "Sum of Orders", "Jan 1, 2025"],
  },
  {
    key: "WORK",
    title: "Work by team",
    type: "Timeline",
    rows: WORK.length,
    describes: ["Done: 4 ranges", "Under way: 3 ranges", "Planned: 2 ranges"],
    writes: ["Research", "Design", "Build", "Wireframes", "Under way", "Planned"],
    change: async (panel, page) => {
      await data(panel);
      await choose(panel, page, "Color by", "Team");
    },
    after: {
      describes: ["Research: 3 ranges", "Design: 3 ranges", "Build: 3 ranges"],
      writes: ["Research", "Design", "Build", "Wireframes"],
      loses: ["Under way"],
    },
    names: (text) =>
      WORK.some(([task, team, , start, end]) =>
        [task, team, dayOf(start), dayOf(end)].every((word) => text.includes(word)),
      ),
    before: aPiece,
    tapped: tapped(WORK, { menu: ([task]) => `Task is ${task}`, action: "See these Work" }),
    table: ["Task", "Starts on", "Wireframes", "Mar 24, 2025"],
  },
  {
    key: "SHOPS",
    title: "Shops, last year and this",
    type: "Before and after",
    rows: SHOPS.length,
    describes: ["Increase: 3 segments", "Decrease: 2 segments", "No change: 1 segment"],
    writes: ["Last year to This year", ...SHOPS.map(([shop]) => shop)],
    last: "Tartu",
    change: (panel, page) => choose(panel, page, "Order", "Largest rise first"),
    after: { first: "Bergen", last: "Aarhus" },
    names: aChange(SHOPS),
    lines: SHOPS,
    tapped: tapped(SHOPS, { menu: ([shop]) => `Shop is ${shop}`, action: "See these Shops" }),
    table: ["Shop", "Last year", "Bergen", "41,000"],
  },
  {
    key: "YEARS",
    title: "Revenue in two years",
    type: "Before and after",
    rows: 2 * CATEGORIES.length,
    each: 2,
    describes: ["Increase: 4 segments", "Decrease: 2 segments"],
    writes: ["Sum of Revenue: 2024 to 2025", ...CATEGORIES.map(([category]) => category)],
    change: async (panel, _page, figure) => {
      await data(panel);
      await paints(panel, figure);
      await panel.getByRole("switch", { name: "Swap before and after" }).click();
    },
    after: {
      describes: ["Increase: 2 segments", "Decrease: 4 segments"],
      writes: ["Sum of Revenue: 2025 to 2024"],
      loses: ["Sum of Revenue: 2024 to 2025"],
    },
    names: aChange(CATEGORIES.map(([name, before, after]) => [name, after, before])),
    before: aChange(CATEGORIES),
    lines: CATEGORIES,
    tapped: tapped(CATEGORIES, {
      menu: ([category]) => `Category is ${category}`,
      action: "See these Sales",
    }),
    table: ["Category", "Year", "Books", "48,000"],
  },
  {
    key: "COUNTRIES",
    title: "Orders by country",
    type: "Map of countries",
    // One of them is no country a map knows, which its notice says.
    rows: COUNTRIES.length - 1,
    describes: ["colored by Sum of Orders, from 126 (Belgium) to 812 (Germany)"],
    writes: ["Sum of Orders", "126", "812"],
    notice: "1 row has a Country that is not on the map and is not shown.",
    change: async (panel, page) => {
      await data(panel);
      await choose(panel, page, "Color by", "Sum of Revenue");
    },
    after: {
      describes: ["colored by Sum of Revenue, from 19,330.00 (Belgium) to 96,400.00 (Germany)"],
      writes: ["Sum of Revenue"],
      loses: ["Sum of Orders"],
    },
    names: aCountry(2),
    before: aCountry(1),
    tapped: tapped(COUNTRIES, {
      menu: ([country]) => `Country is ${country}`,
      action: "See these Exports",
    }),
    table: ["Country", "Sum of Revenue", "Atlantis"],
  },
];

/** Opens the "Data" settings where they are closed, as while the chart chose its columns itself. */
async function data(panel) {
  await panel.locator(".viz-setting").first().waitFor({ state: "attached" });
  const toggle = panel.getByRole("button", { name: /^Data/ });
  if ((await toggle.count()) === 0) return;
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
}
/** Chooses one of a setting's options, shown side by side or in a list. */
async function choose(panel, page, name, choice) {
  const side = panel.getByRole("radio", { name: choice, exact: true });
  const list = panel.getByRole("combobox", { name, exact: true });
  await side.or(list).first().waitFor();
  if ((await side.count()) > 0) return side.click();
  await list.click();
  await page.getByRole("option", { name: choice, exact: true }).click();
}
/** That the panel shows, as the automatic colors of a rise and a fall, two the chart draws with. */
async function paints(panel, figure) {
  const drawn = await figure.evaluate((element) =>
    [...element.querySelectorAll("svg *")].map((each) => getComputedStyle(each).fill),
  );
  const shown = [];
  for (const name of ["Increase", "Decrease"]) {
    const swatch = panel
      .getByRole("radiogroup", { name, exact: true })
      .locator(".viz-swatch--auto .viz-swatch__color");
    const color = await swatch.evaluate((each) => getComputedStyle(each).backgroundColor);
    if (!drawn.includes(color)) fault(`${name}'s automatic color`, `${color} is not drawn`);
    shown.push(color);
  }
  if (shown[0] === shown[1]) fault("Automatic colors", `a rise and a fall are both ${shown[0]}`);
}

const browser = await chromium.launch({ channel: "chrome" });

async function open(options, { visitor = false } = {}) {
  const context = await browser.newContext({
    baseURL: base,
    colorScheme: theme,
    reducedMotion: "reduce",
    ...options,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => fault("page error", error.message));
  page.on("console", (entry) => {
    if (["warning", "error"].includes(entry.type())) fault("console", entry.text());
  });
  await page.addInitScript(() =>
    document.addEventListener("securitypolicyviolation", (event) =>
      console.error(`Blocked by ${event.effectiveDirective}`),
    ),
  );
  if (visitor) {
    page.on("request", (request) => {
      const { origin, pathname } = new URL(request.url());
      const api = pathname.startsWith("/api/") && !pathname.startsWith("/api/v1/public/");
      if (origin !== base || api || request.headers().cookie) {
        fault("visitor", `asked for ${pathname}`);
      }
    });
  }
  return { context, page };
}

/** The figure of a chart drawn in `root`, once its fonts are read and a frame has passed. */
async function figureIn(root) {
  const figure = root.locator('.viz-chart [role="figure"]').first();
  await figure.waitFor();
  await figure.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });
  return figure;
}
/**
 * What a chart says: its description, the words drawn in their order and
 * then its legend's, and the notices under it.
 */
const read = (figure) =>
  figure.evaluate((element) => {
    const ids = element.getAttribute("aria-describedby")?.split(" ") ?? [];
    const own = (each) =>
      [...each.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.data.trim())
        .join("");
    const legend = [...(element.closest(".viz-chart") ?? element).querySelectorAll("*")]
      .filter((each) => each instanceof HTMLElement && own(each) !== "" && each.checkVisibility())
      .filter((each) => !each.closest("[aria-live], [aria-hidden=true]") && !ids.includes(each.id));
    return {
      describes: ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" "),
      writes: [
        ...[...element.querySelectorAll("svg text")].map((each) => each.textContent ?? ""),
        ...legend.map(own),
      ],
      notices: element.closest(".viz")?.querySelector(".viz__footer")?.textContent ?? "",
    };
  });
/**
 * The chart's words once its description and its drawing say what is
 * wanted, or as they are when they never do.
 */
async function until(root, { describes = [], writes = [], first, last }) {
  let words;
  for (let tries = 0; tries < 50; tries++) {
    words = await read(await figureIn(root));
    const drawn = words.writes.join(" | ");
    const order = shopsIn(words);
    if (
      describes.every((each) => words.describes.includes(each)) &&
      writes.every((each) => drawn.includes(each)) &&
      (first === undefined || order[0] === first) &&
      (last === undefined || order.at(-1) === last)
    ) {
      return words;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  return words;
}

/** The shops a chart names, in the order it draws them. */
const shopsIn = ({ writes }) => writes.filter((each) => SHOPS.some(([shop]) => shop === each));

async function shot(page, name, fullPage = false) {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  if (wide > 0) fault(name, `the page is ${wide} pixels wider than its window`);
  await page.screenshot({ path: join(out, `${name}.png`), animations: "disabled", fullPage });
}

/** The words of the tooltip shown in the chart, empty with none. */
const tooltip = (figure) =>
  figure.evaluate((element) =>
    [...element.querySelectorAll('[aria-hidden="true"]')]
      .filter((each) => each instanceof HTMLElement && each.checkVisibility())
      .filter((each) => each.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
      .map((each) => (each.textContent ?? "").trim())
      .filter((text) => text !== "")
      .join("\n"),
  );
/**
 * Moves the pointer over the chart until its tooltip names a row; the last
 * words it showed, and where on the chart the pointer then is.
 */
async function hover(page, figure, names) {
  const box = await figure.boundingBox();
  assert.ok(box);
  let last = "";
  for (let down = 1; down < 24; down++) {
    for (let across = 1; across < 24; across++) {
      const at = { x: (box.width * across) / 24, y: (box.height * ((down * 7) % 24)) / 24 };
      await page.mouse.move(box.x + at.x, box.y + at.y);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done())));
      const words = await tooltip(figure);
      if (words === "") continue;
      last = words;
      if (names(words)) return { found: true, words, at };
    }
  }
  return { found: false, words: last };
}

/**
 * That going along each of `rows`' lines, a little over its middle and a
 * little under it as a hand does, reads that row, on a chart that names a
 * line for each.
 */
async function follow(page, figure, where, rows, names) {
  const box = await figure.boundingBox();
  assert.ok(box);
  for (const [name] of rows) {
    const label = await figure.locator("svg text", { hasText: name }).first().boundingBox();
    assert.ok(label, `${name} is not written`);
    for (const off of [-1.5, 1.5]) {
      const y = label.y + label.height / 2 + off;
      let read = false;
      for (let x = box.x + label.width; x < box.x + box.width && !read; x += 4) {
        await page.mouse.move(x, y);
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done())));
        const words = await tooltip(figure);
        read = words.includes(name) && names(words);
      }
      if (!read) fault(where, `no words ${off < 0 ? "over" : "under"} the middle of ${name}`);
    }
  }
}

/** Presses a key on the chart; what a screen reader is told, once it differs from `before`. */
async function press(page, figure, key, before) {
  const told = () =>
    figure.evaluate((element) => {
      const root = element.closest(".viz-chart") ?? element;
      return [...root.querySelectorAll("[aria-live]")].map((each) => each.textContent).join(" ");
    });
  await page.keyboard.press(key);
  for (let tries = 0; tries < 20; tries++) {
    const words = (await told()).trim();
    if (words !== "" && words !== before) return words;
    await page.waitForTimeout(100);
  }
  return (await told()).trim();
}

/** Longer than the browser waits to send the mouse's press and click that follow a finger. */
const AFTER_TOUCH = 400;

/** A mark of a chart a phone shows: where on it, and its words, read by a pointer that then leaves. */
async function markOf(page, figure, names) {
  await figure.scrollIntoViewIfNeeded();
  const { found, words, at } = await hover(page, figure, names);
  await page.mouse.move(1, 1);
  assert.ok(found && at, `"${words}" names no row to touch`);
  return { at, words };
}

/** Where a place on a chart is in the window now; it must be the chart's own there. */
async function placeOf(figure, at) {
  await figure.scrollIntoViewIfNeeded();
  const box = await figure.boundingBox();
  assert.ok(box);
  const place = { x: box.x + at.x, y: box.y + at.y };
  const own = await figure.evaluate(
    (element, { x, y }) => element.contains(document.elementFromPoint(x, y)),
    place,
  );
  assert.ok(own, `the chart is not what lies at ${Math.round(place.x)}, ${Math.round(place.y)}`);
  return place;
}

/**
 * That a tap on a mark opens its menu and leaves it open, twice: the
 * browser sends a mouse's press and click after the finger lifts, which
 * must neither close it nor choose from it. A tap beside it closes it, and
 * its action leads to the mark's rows and no others.
 */
async function tapTwice(page, chart, where) {
  const area = page.locator(".question-result").first();
  const figure = await figureIn(area);
  const { at, words } = await markOf(page, figure, chart.names);
  const wanted = chart.tapped(words);
  const menu = page.getByRole("menu", { name: "Explore this value" });
  const tap = async (which) => {
    const { x, y } = await placeOf(figure, at);
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(AFTER_TOUCH);
    const says = (await menu.count()) > 0 ? ((await menu.textContent()) ?? "") : "";
    console.log(`  ${which} tap on ${JSON.stringify(words)}: ${JSON.stringify(says)}`);
    assert.ok(says !== "", `the ${which} tap leaves no menu open`);
    holds(`${where}, the ${which} tap's menu`, says, [wanted.menu, wanted.action]);
    await inWindow(page, where);
  };
  await tap("first");
  await shot(page, `phone-tapped-${chart.key.toLowerCase()}`);
  const over = await menu.boundingBox();
  assert.ok(over && over.x > 6, "the menu leaves no margin beside it");
  await page.touchscreen.tap(3, over.y + over.height / 2);
  await page.waitForTimeout(AFTER_TOUCH);
  assert.equal(await menu.count(), 0, "a tap beside the menu leaves it open");
  await tap("second");
  await menu.getByRole("menuitem", { name: wanted.action, exact: true }).tap();
  const rows = page.locator(".question-result").getByRole("grid").first();
  await rows.getByText(wanted.shows, { exact: true }).first().waitFor();
  holds(`${where}, its rows`, (await rows.textContent()) ?? "", [wanted.shows], [wanted.hides]);
}

/**
 * How far a finger drawn 120 pixels from a mark moves the page: up, or down
 * where the page ends under the chart. Nothing either way where the chart
 * keeps the finger to itself; and a finger drawn chooses nothing, so no
 * menu opens.
 */
async function swipe(page, figure, names, where) {
  const { at } = await markOf(page, figure, names);
  const session = await page.context().newCDPSession(page);
  let moved = 0;
  for (const yDistance of [-120, 120]) {
    const { x, y } = await placeOf(figure, at);
    const before = (await figure.boundingBox())?.y ?? 0;
    await session.send("Input.synthesizeScrollGesture", {
      x,
      y,
      yDistance,
      gestureSourceType: "touch",
    });
    await page.waitForTimeout(AFTER_TOUCH);
    moved = Math.max(moved, Math.abs(((await figure.boundingBox())?.y ?? before) - before));
    if ((await page.getByRole("menu", { name: "Explore this value" }).count()) > 0) {
      fault(where, "a finger drawn from a mark opens its menu");
    }
    if (moved > 60) break;
  }
  await session.detach();
  return moved;
}

/** That the menu a tap opened is whole in the window: what is above or below it is out of reach. */
async function inWindow(page, where) {
  const box = await page.getByRole("menu", { name: "Explore this value" }).boundingBox();
  const high = page.viewportSize()?.height ?? 0;
  if (!box || box.y < 0 || box.y + box.height > high) {
    fault(where, `its menu, ${JSON.stringify(box)}, goes out of a window ${high} pixels high`);
  }
}

async function download(page, name, format) {
  await page.getByRole("button", { name: "Download", exact: true }).click();
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: format, exact: true }).click(),
  ]);
  const path = join(out, `${name}.${format.toLowerCase()}`);
  await file.saveAs(path);
  return readFileSync(path);
}

/** Runs one part of the walk; what it throws is a failure of that part alone. */
async function part(page, name, steps) {
  console.log(name);
  try {
    await steps();
  } catch (error) {
    fault(name, error instanceof Error ? error.message : String(error));
    await page.screenshot({ path: join(out, `failed-${name.replace(/\W+/g, "-")}.png`) });
    // A menu or a dialog left open would hold the next part.
    await page.keyboard.press("Escape").catch(() => {});
  }
}

function check(where, words, { describes = [], writes = [], loses = [], first, last, notice }) {
  holds(`${where}, described`, words.describes, describes);
  const drawn = words.writes.join(" | ");
  holds(`${where}, drawn`, drawn, writes);
  for (const each of loses) if (words.writes.includes(each)) fault(where, `still writes ${each}`);
  const names = shopsIn(words);
  if (first && names[0] !== first) fault(where, `${first} is not first in ${drawn}`);
  if (last && names.at(-1) !== last) fault(where, `${last} is not last in ${drawn}`);
  if (notice) holds(`${where}, under it`, words.notices, [notice]);
}

/** Chooses, sets, reads, and downloads one chart on its question. */
async function drawQuestion(page, chart) {
  const { key, type, title } = chart;
  const name = key.toLowerCase();
  await page.goto(`/question/${process.env[`PLACE_${key}`]}`);
  await page.getByRole("grid").first().waitFor();

  const area = page.locator(".question-result").first();
  await page.getByRole("button", { name: /^Chart type:/ }).click();
  const picker = page.getByRole("complementary", { name: "Visualizations" });
  await picker.getByRole("button", { name: type, exact: true }).click();
  await page.getByRole("button", { name: "Close Visualization" }).click();
  const chosen = await until(area, chart);
  check(`${title}, chosen`, chosen, chart);
  await shot(page, `${name}-1-chosen`);
  if (chart.before) {
    const { found, words } = await hover(page, await figureIn(area), chart.before);
    if (!found) fault(`${title}, pointed at`, `"${words}" names no row`);
  }

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const panel = page.locator(".question-result__panel--settings");
  await panel.waitFor();
  await chart.change(panel, page, await figureIn(area));
  const { after } = chart;
  check(`${title}, set`, await until(area, after), after);
  await shot(page, `${name}-2-set`);
  await page.getByRole("button", { name: "Close Settings" }).click();
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByRole("button", { name: "Save changes" }).waitFor({ state: "hidden" });

  // Read again from the server: the type and the setting were kept.
  await page.reload();
  const figure = await figureIn(area);
  check(`${title}, kept`, await until(area, after), after);
  const pointed = await hover(page, figure, chart.names);
  console.log(`  pointed at: ${JSON.stringify(pointed.words)}`);
  if (!pointed.found) fault(`${title}, pointed at`, `"${pointed.words}" names no row`);
  await shot(page, `${name}-3-pointed`);
  if (chart.lines) await follow(page, figure, `${title}, along a line`, chart.lines, chart.names);

  await page.mouse.move(2, 2);
  await figure.focus();
  const home = await press(page, figure, "Home", "");
  const next = await press(page, figure, "ArrowRight", home);
  const all = await press(page, figure, "i", next);
  console.log(`  Home: ${home}\n  Right: ${next}\n  i: ${all}`);
  if (!chart.names(home)) fault(`${title}, Home`, `"${home}" names no row`);
  if (!chart.names(next)) fault(`${title}, Right`, `"${next}" names no row`);
  if (home === next) fault(`${title}, Right`, `it says "${home}" again`);
  if (!chart.names(all)) fault(`${title}, i`, `"${all}" names no row`);
  await shot(page, `${name}-4-keys`);
  await page.keyboard.press("Escape");

  await area.getByRole("radio", { name: "Table" }).click();
  const grid = area.getByRole("grid").first();
  await grid.waitFor();
  holds(`${title}, as a table`, (await grid.textContent()) ?? "", chart.table);
  await area.getByRole("radio", { name: "Chart" }).click();
  check(`${title}, back from its table`, await until(area, after), after);

  const svg = (await download(page, name, "SVG")).toString("utf8");
  holds(`${title}, SVG`, svg, ["<svg", title, ...(after.writes ?? chart.writes)]);
  const png = await download(page, name, "PNG");
  if (png.subarray(1, 4).toString() !== "PNG" || png.length < 4_000) {
    fault(`${title}, PNG`, `${png.length} bytes that are no picture`);
  }
}

/** The sum of the numbers a pattern's groups find in a text. */
const total = (text, pattern) =>
  [...text.matchAll(pattern)].reduce(
    (sum, [, ...found]) => sum + Number(found.find((each) => each !== undefined)),
    0,
  );

/**
 * What is wrong in what a chart says at whatever size a card gives it: every
 * row of its answer is drawn or said to have no room, under the chart as
 * well, and one that draws them all says what it says on its question.
 */
function wrongOnCard(chart, words) {
  const { describes = chart.describes } = chart.after;
  const drawn = total(
    words.describes,
    /(\d+) (?:cells|segments?|ranges?) in|Map of (\d+) regions colored/g,
  );
  const left = total(
    words.describes,
    /(\d+) (?:earlier days are|rows? (?:is|are)) not shown, for want of room\./g,
  );
  const wrong = [];
  if (drawn * (chart.each ?? 1) + left !== chart.rows) {
    wrong.push(`${drawn} drawn and ${left} left out of ${chart.rows}: "${words.describes}"`);
  }
  if (left > 0) wrong.push(...wrongIn(words.notices, [`${left} `, "for want of room."]));
  else if (!words.describes.includes("There is no room for its key.")) {
    wrong.push(...wrongIn(words.describes, describes));
  }
  if (chart.notice) wrong.push(...wrongIn(words.notices, [chart.notice]));
  return wrong;
}

/**
 * Checks what a chart says on a card, once its size has settled: a notice
 * under it takes some of its height, and Herceg writes a chart's text
 * alternative again at most once a second.
 */
async function checkCard(where, chart, figure) {
  let words = await read(figure);
  for (let tries = 0; tries < 30 && wrongOnCard(chart, words).length > 0; tries++) {
    await new Promise((done) => setTimeout(done, 100));
    words = await read(figure);
  }
  for (const each of wrongOnCard(chart, words)) fault(where, each);
  return words;
}

async function walkBoard(page, size) {
  await page.goto(`/dashboard/${process.env.PLACE_BOARD}`);
  await page.waitForLoadState("networkidle");
  for (const chart of CHARTS) {
    const where = `${chart.title} on a card, ${size}`;
    await part(page, where, async () => {
      const card = page.getByRole("region", { name: chart.title, exact: true });
      await card.scrollIntoViewIfNeeded();
      const figure = await figureIn(card);
      const box = await figure.boundingBox();
      const words = await checkCard(where, chart, figure);
      console.log(
        `  ${Math.round(box?.width ?? 0)}×${Math.round(box?.height ?? 0)}: ${words.writes.join(" | ")}\n  ${words.notices}`,
      );
      if (size === "phone") {
        await shot(page, `phone-${chart.key.toLowerCase()}`);
        const moved = await swipe(page, figure, chart.names, where);
        console.log(`  swiped: the page moved ${Math.round(moved)} pixels`);
        if (moved < 60) fault(where, `a finger over it moves the page ${moved} pixels of 120`);
        return;
      }
      const pointed = await hover(page, figure, chart.names);
      if (!pointed.found) fault(`${where}, pointed at`, `"${pointed.words}" names no row`);
    });
  }
  await page.mouse.move(2, 2);
}

try {
  const { context, page } = await open({ viewport: LAPTOP, acceptDownloads: true });
  const send = async (path, body, method = body ? "POST" : "GET") => {
    const response = await context.request.fetch(`/api/v1/${path}`, {
      method,
      data: body,
      headers: { Origin: base, "X-Novi-Request": "1" },
    });
    assert.ok(response.ok(), `${path} returned ${response.status()}`);
    return response.json();
  };
  const person = {
    email: process.env.NOVI_SCREENSHOT_EMAIL,
    password: process.env.NOVI_SCREENSHOT_PASSWORD,
  };
  await send("auth/sign-in", person);

  for (const chart of CHARTS) await part(page, chart.title, () => drawQuestion(page, chart));

  await walkBoard(page, "least");
  await shot(page, "board-1-least");
  await part(page, "Full screen", async () => {
    await page.getByRole("button", { name: "Full screen", exact: true }).click();
    const leave = page.getByRole("button", { name: "Leave full screen" });
    await leave.waitFor();
    try {
      for (const chart of CHARTS) {
        const card = page.getByRole("region", { name: chart.title, exact: true });
        await checkCard(`${chart.title} in full screen`, chart, await figureIn(card));
      }
      await shot(page, "board-2-full-screen");
    } finally {
      // The parts after this one are the dashboard's in its page.
      await leave.click();
      await page.getByRole("button", { name: "Full screen", exact: true }).waitFor();
    }
  });
  for (const chart of CHARTS) {
    await part(page, `${chart.title}, expanded`, async () => {
      const options = page.getByRole("button", { name: `Options for ${chart.title}`, exact: true });
      await options.click();
      await page.getByRole("menuitem", { name: "Expand" }).click();
      const dialog = page.getByRole("dialog", { name: chart.title, exact: true });
      const where = `${chart.title}, expanded`;
      check(where, await read(await figureIn(dialog)), {
        ...chart,
        first: undefined,
        ...chart.after,
      });
      await shot(page, `board-3-expanded-${chart.key.toLowerCase()}`);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      const card = page.getByRole("region", { name: chart.title, exact: true });
      await options.click();
      await page.getByRole("menuitem", { name: "Show as table" }).click();
      await card.getByRole("grid").first().waitFor();
      await options.click();
      await page.getByRole("menuitem", { name: "Show as chart" }).click();
      await figureIn(card);
    });
  }

  const phone = await open({ viewport: PHONE, isMobile: true, hasTouch: true });
  await phone.context.addCookies(await context.cookies());
  for (const chart of CHARTS) {
    await part(phone.page, `${chart.title}, phone`, async () => {
      await phone.page.goto(`/question/${process.env[`PLACE_${chart.key}`]}`);
      const area = phone.page.locator(".question-result").first();
      await checkCard(`${chart.title}, phone`, chart, await figureIn(area));
      await shot(phone.page, `phone-question-${chart.key.toLowerCase()}`);
      await tapTwice(phone.page, chart, `${chart.title}, tapped`);
    });
  }
  await walkBoard(phone.page, "phone");
  await phone.context.close();

  await part(page, "Public link", async () => {
    const settings = await send("public-links/settings");
    if (!settings.enabled)
      await send("public-links/settings", { ...settings, enabled: true }, "PUT");
    const target = { kind: "dashboard", id: process.env.PLACE_BOARD };
    const { revision, seal } = await send("public-links/preview", target);
    const label = "Time and place";
    const made = await send("public-links", {
      target,
      revision,
      seal,
      label,
      ends: null,
      lifetime: 60,
    });
    for (const [size, options] of [
      ["laptop", { viewport: LAPTOP }],
      ["phone", { viewport: PHONE, isMobile: true, hasTouch: true }],
    ]) {
      const guest = await open(options, { visitor: true });
      await guest.page.goto(`/public#${made.token}`);
      await guest.page.getByRole("heading", { name: "Time and place" }).waitFor();
      for (const chart of CHARTS) {
        const where = `${chart.title}, visited on a ${size}`;
        await part(guest.page, where, async () => {
          const card = guest.page.getByRole("region", { name: chart.title, exact: true });
          await card.scrollIntoViewIfNeeded();
          const figure = await figureIn(card);
          await checkCard(where, chart, figure);
          if (size === "phone") return;
          const pointed = await hover(guest.page, figure, chart.names);
          if (!pointed.found) fault(`${where}, pointed at`, `"${pointed.words}" names no row`);
        });
      }
      await guest.page.evaluate(() => window.scrollTo(0, 0));
      await shot(guest.page, `public-${size}`, true);
      await guest.context.close();
    }
    const [link] = (await send("public-links")).links.filter((each) => each.id === made.id);
    await send(`public-links/${made.id}/stop`, { linkRevision: link.revision });
  });
  await context.close();
} catch (error) {
  fault("walkthrough", error instanceof Error ? error.stack : String(error));
} finally {
  await browser.close();
}

if (faults.length > 0) {
  console.error(`${faults.length} failed:\n${faults.join("\n")}`);
  process.exitCode = 1;
}
