// Checks that need the requests or the positions drawn on Canvas, in
// addition to the pictures and controls in base-map.steps.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const theme = process.env.NOVI_WALKTHROUGH_THEME;
const site = new URL(process.argv[process.argv.indexOf("--base") + 1]);
/** Where the tile stand-in listens: it prints the port it took. */
const standIn = new URL(process.env.NOVI_WALKTHROUGH_STAND_IN);
const local = `http://${site.hostname}:${standIn.port}`;
const credit = "© OpenStreetMap contributors";
const tiles = `${local}/probe/{z}/{x}/{y}.png`;
const map = {
  version: 1,
  tiles,
  darkTiles: tiles,
  referrerPolicy: "origin",
  maxZoom: 19,
  attribution: { text: credit, url: `${local}/credit` },
};

function recordFrame() {
  const canvas = CanvasRenderingContext2D.prototype;
  for (const name of ["arc", "drawImage", "clearRect"]) {
    const draw = canvas[name];
    canvas[name] = function (...args) {
      const element = this.canvas;
      if (!element.frame || name === "clearRect") element.frame = { points: [], tiles: [] };
      if (name === "arc") element.frame.points.push(args.slice(0, 3));
      if (name === "drawImage" && args[0].src) {
        element.frame.tiles.push({ url: args[0].src, x: args[1], y: args[2], width: args[3] });
      }
      return draw.apply(this, args);
    };
  }
}

const wrapping = { ...map, attribution: { ...map.attribution, text: "W".repeat(42) } };
const desktop = { width: 1280, height: 820 };
const phone = { width: 390, height: 844 };
const chart = ".viz-chart";

/** Wait for a frame with actual tiles, optionally at one particular level. */
async function drawn(page, selector = chart, level) {
  await page.waitForFunction(
    ({ selector, level }) => {
      const frame = document.querySelector(`${selector} canvas`)?.frame;
      return frame?.tiles.some(
        ({ url }) => !level || new URL(url).pathname.split("/")[2] === String(level),
      );
    },
    { selector, level },
  );
}

async function settle(page) {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

/** Exercise the built page, with this installation's real session and a local tile stand-in. */
export async function checkMaps({
  base,
  api,
  cookie,
  places,
  cluster,
  pole,
  single,
  dashboard,
  scrolling,
  touched,
  smallCard,
  expanded,
}) {
  const save = async (baseMap) => {
    const { revision } = await api("GET", "settings");
    await api("PATCH", "settings", { revision, baseMap });
  };
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const problems = [];
    const open = async (viewport, touch = false) => {
      const page = await browser.newPage({
        viewport,
        hasTouch: touch,
        isMobile: touch,
        colorScheme: theme,
        deviceScaleFactor: viewport === phone ? 2 : 1,
      });
      page.setDefaultTimeout(15000);
      const [name, value] = cookie.split("=", 2);
      await page
        .context()
        .addCookies([{ name, value, url: base, httpOnly: true, sameSite: "Lax" }]);
      await page.addInitScript(recordFrame);
      const requests = [];
      page.on("request", (r) => {
        if (new URL(r.url()).port === standIn.port) requests.push(r.url());
      });
      page.on("pageerror", (error) => problems.push(error.message));
      page.on("console", (message) => {
        if (["error", "warning"].includes(message.type())) problems.push(message.text());
      });
      return { page, requests };
    };
    const { page, requests } = await open(desktop);
    const question = async (q) => {
      await page.goto(`${base}/question/${q.id}`);
      await page.locator(chart).waitFor();
    };
    const small = `[data-card-id="${smallCard.id}"] .viz-chart`;
    const dash = `${base}/dashboard/${dashboard.id}`;
    const north = `${dash}?~expand=${expanded.id}`;
    const notice = page.locator(".viz__notice");

    // Read the browser's policy diagnostics on a page with no map.
    await save({
      ...map,
      tiles: "https://Tiles.Example:443/{z}/{x}/{y}",
      darkTiles: "https://xn--bcher-kva.example:8443/{z}/{x}/{y}",
    });
    await page.goto(`${base}/admin/settings`);
    await page.getByLabel("Tile address", { exact: true }).waitFor();
    await save({ ...map, tiles: "https://192.0.2.1:443/{z}/{x}/{y}" });
    await page.reload();
    await page.getByLabel("Tile address", { exact: true }).waitFor();

    // The stand-in refuses cookies on every request, expanded hosts included.
    // This installation is named localhost. Give the expanded IPv4
    // host a cookie too, so the stand-in catches credentials there.
    await page
      .context()
      .addCookies([{ name: "map_probe", value: "present", url: standIn.origin, httpOnly: true }]);
    const split = `http://{s}.0.0.1:${standIn.port}/probe/{z}/{x}/{y}.png`;
    await save({ ...map, tiles: split, darkTiles: split, subdomains: ["127"] });
    await question(single);
    await drawn(page);
    await save(map);
    // A map saved through another alias before reaching this host.
    // Keep the served CSP intact and reproduce that snapshot on the page.
    const pageURL = `${base}/question/${single.id}`;
    await page.route(
      pageURL,
      async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replace(
          /(name="novi-base-map" content=")[^"]+/,
          (_, prefix) => prefix + encodeURIComponent(JSON.stringify({ ...map, crossOrigin: null })),
        );
        await route.fulfill({ response, body });
      },
      { times: 1 },
    );
    requests.length = 0;
    await question(single);
    await notice.filter({ hasText: /did not load/ }).waitFor();
    assert.equal(requests.length, 0, "The viewer's own host received a request without CORS");
    for (const viewport of [desktop, phone]) {
      await page.setViewportSize(viewport);
      await page.goto("about:blank");
      requests.length = 0;
      await page.goto(north);
      await page.locator(".dash-expanded [role=figure]").waitFor();
      await page.locator(small).waitFor({ state: "attached" });
      await settle(page);
      assert.equal(requests.length, 0, "A map behind an expanded answer started loading");
      await page.keyboard.press("Escape");
      await drawn(page, small);
      assert(requests.length > 0);
      await question(cluster);
      await drawn(page);
      const zoom = page.getByRole("button", { name: "Zoom in" });
      for (let i = 0; i < 25; i++) {
        const { points, tiles } = await page
          .locator(`${chart} canvas`)
          .first()
          .evaluate((c) => c.frame);
        assert(points.length, "The cluster left the map during zoom");
        if (tiles.some((tile) => tile.url.includes("/19/"))) break;
        await zoom.click();
        await settle(page);
      }
      await drawn(page, chart, 19);
      assert(
        await page
          .locator(`${chart} canvas`)
          .first()
          .evaluate((c) => c.frame.points.length),
      );
      await question(pole);
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByText(/within 80° of the equator/).waitFor();
    }

    // At 820 px the preset still fits, but a longer credit needs a wider card.
    await save(wrapping);
    await page.setViewportSize({ width: 820, height: 820 });
    await page.goto(dash);
    await page
      .getByRole("region", { name: "Small", exact: true })
      .locator(".viz__notice")
      .filter({ hasText: /needs more room/ })
      .waitFor();
    await page.setViewportSize({ width: 1560, height: 820 });
    await drawn(page, small);

    await save({ ...map, darkTiles: tiles.replace("probe", "broken") });
    await page.emulateMedia({ colorScheme: "light" });
    await question(single);
    await drawn(page);
    for (let round = 0; round < 2; round++) {
      requests.length = 0;
      await page.emulateMedia({ colorScheme: "dark" });
      await notice.filter({ hasText: /did not load/ }).waitFor();
      assert.equal(
        requests.some((url) => url.includes("/broken/")),
        round === 0,
      );
      await page.emulateMedia({ colorScheme: "light" });
      await drawn(page);
      assert.equal(await notice.count(), 0);
    }
    await page.emulateMedia({ colorScheme: "dark" });
    requests.length = 0;
    await question(single);
    await notice.filter({ hasText: /did not load/ }).waitFor();
    assert(
      requests.some((url) => url.includes("/broken/")),
      "Reopening did not retry the service",
    );
    await page.emulateMedia({ colorScheme: theme });
    await save(null);
    await question(single);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByText(/administrator needs to set up a street map/).waitFor();
    await checkCredit({ page, save, question, places, small, dash });
    await checkWorld(page, question, places);
    for (const viewport of [desktop, phone]) {
      const view = await open(viewport);
      await checkQueue(view.page, view.requests, `${base}/dashboard/${scrolling.id}`);
      await view.page.close();
    }
    const mouse = await open(desktop);
    await checkMouse(mouse.page, `${base}/dashboard/${scrolling.id}`);
    await mouse.page.close();
    for (const check of [checkFinger, checkPlace]) {
      const finger = await open(phone, true);
      await check(finger.page, `${base}/dashboard/${touched.id}`);
      await finger.page.close();
    }
    assert.deepEqual(problems, []);
    console.log(`Checked tile requests, coverage, zoom, layout and theme recovery in ${theme}`);
  } finally {
    await browser.close();
    await save(null);
  }
}

async function checkCredit({ page, save, question, places, small, dash }) {
  const edge = await places("South west", "SELECT 'A' AS city, -80 AS latitude, -180 AS longitude");
  for (const text of [credit, "W".repeat(255)]) {
    await save({ ...map, attribution: { ...map.attribution, text } });
    for (const viewport of [{ width: 1050, height: 820 }, desktop, phone]) {
      await page.setViewportSize(viewport);
      await page.goto(dash);
      // On a phone even the smallest card gets a full row.
      const noRoom = text !== credit && viewport !== phone;
      await clearCredit(page, small, text, noRoom);
      await question(edge);
      await clearCredit(page, chart, text);
    }
  }
  await save(map);
}

async function checkWorld(page, question, places) {
  const world = await places(
    "Three continents",
    "SELECT 'Paris' AS city, 48.85 AS latitude, 2.35 AS longitude UNION ALL SELECT 'Sydney', -33.867, 151.21 UNION ALL SELECT 'New York', 40.7128, -74.006",
  );
  for (const viewport of [{ width: 1366, height: 800 }, desktop, phone]) {
    await page.setViewportSize(viewport);
    await question(world);
    await drawn(page);
    await page.waitForLoadState("networkidle");
    const canvas = page.locator(`${chart} canvas`).first();
    const out = page.getByRole("button", { name: "Zoom out" });
    const { tiles: initial, points: original } = await canvas.evaluate((c) => c.frame);
    const width = initial[0].width;
    assert.equal(original.length, 3);
    if (await out.isEnabled()) await out.click();
    await settle(page);
    assert.equal(
      await canvas.evaluate((c) => c.frame.tiles[0].width),
      width,
      "Zoomed out past the world",
    );
    for (let i = 0; i < 10; i++) {
      const { tiles, points } = await canvas.evaluate((c) => c.frame);
      assert.deepEqual(points, original, "Panning moved the fitted world");
      assert(tiles.length, "Panning lost the whole world");
      assert.equal(
        new Set(tiles.map((t) => t.url)).size,
        tiles.length,
        "A tile repeats across the world",
      );
      const pan = page.getByRole("button", { name: "Pan right" });
      if (await pan.isEnabled()) await pan.click();
      await settle(page);
    }
    await canvas.scrollIntoViewIfNeeded();
    const box = await canvas.boundingBox();
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 4, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.75, y, { steps: 8 });
    await page.mouse.up();
    await settle(page);
    assert.deepEqual(
      await canvas.evaluate((c) => c.frame.points),
      original,
      "Dragging moved the fitted world",
    );
  }
}

// Hold the first six requests until the map is hidden, then check that
// the same chart resumes its queue without requesting those tiles again.
async function checkQueue(page, requests, dash) {
  for (const mode of ["covered", "offscreen"]) {
    await page.goto("about:blank");
    requests.length = 0;
    const release = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const pattern = "**/probe/**";
    await page.route(pattern, async (route) => {
      if (requests.length >= 6) ready.resolve();
      await release.promise;
      await route.continue();
    });
    try {
      await page.goto(dash, { waitUntil: "domcontentloaded" });
      await Promise.race([ready.promise, page.waitForTimeout(10000)]);
      assert.equal(requests.length, 6);
      const canvas = await page.locator(".viz-chart canvas").first().elementHandle();
      if (mode === "covered") {
        await page.keyboard.press("Control+k");
        await page.getByRole("dialog").waitFor();
      } else {
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForFunction(
          () => document.querySelector(".viz-chart canvas")?.getBoundingClientRect().bottom < 0,
        );
      }
      await settle(page);
      release.resolve();
      await page.waitForLoadState("networkidle");
      assert.equal(requests.length, 6, "A hidden chart started its next batch");
      if (mode === "covered") await page.keyboard.press("Escape");
      else await page.evaluate(() => window.scrollTo(0, 0));
      await drawn(page, ".dash-card .viz-chart");
      // The next batch is asked for some frames after the chart is uncovered: wait for
      // the count, not for a quiet network, which a busy machine reaches first.
      for (let tries = 0; requests.length <= 6 && tries < 100; tries++) {
        await page.waitForTimeout(100);
      }
      assert(requests.length > 6, "The visible chart did not resume");
      await page.waitForLoadState("networkidle");
      assert(await canvas.evaluate((el) => el.isConnected), "The chart was replaced");
      assert.equal(new Set(requests).size, requests.length, "A tile was requested twice");
      console.log(
        `${mode} at ${page.viewportSize().width}px: 6 held, 6 hidden, ${requests.length} after resuming`,
      );
    } finally {
      release.resolve();
      await page.unroute(pattern);
    }
  }
}

/** Opens a dashboard's first map: its canvas, and where its points are drawn now. */
async function firstMap(page, dash) {
  const card = ".dash-card .viz-chart";
  await page.goto(dash);
  await drawn(page, card);
  await page.waitForLoadState("networkidle");
  const canvas = page.locator(`${card} canvas`).first();
  await canvas.scrollIntoViewIfNeeded();
  const points = async () => {
    await settle(page);
    return canvas.evaluate((c) => c.frame.points.map(([x, y]) => [x, y]));
  };
  const scrolled = () => page.evaluate(() => window.scrollY);
  return { chart: page.locator(card).first(), canvas, points, scrolled };
}

/** How far apart the first and the last of some points are, as the map's scale spreads them. */
const spread = (points) =>
  Math.hypot(points[0][0] - points.at(-1)[0], points[0][1] - points.at(-1)[1]);

/** How far every point moved, where they all moved alike: the view was panned, not zoomed. */
function panned(before, after) {
  const [x, y] = [after[0][0] - before[0][0], after[0][1] - before[0][1]];
  assert.equal(after.length, before.length);
  after.forEach((point, at) => {
    assert(Math.abs(point[0] - before[at][0] - x) < 1, "The points moved apart");
    assert(Math.abs(point[1] - before[at][1] - y) < 1, "The points moved apart");
  });
  return { x, y };
}

/** A mouse drags the map, and the page stays. */
async function checkMouse(page, dash) {
  const { canvas, points, scrolled } = await firstMap(page, dash);
  const [before, at] = [await points(), await scrolled()];
  const box = await canvas.boundingBox();
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 4];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 60, y + 40, { steps: 8 });
  await page.mouse.up();
  const moved = panned(before, await points());
  assert(Math.abs(moved.x + 60) < 2 && Math.abs(moved.y - 40) < 2, "A mouse did not drag the map");
  assert.equal(await scrolled(), at, "A mouse's drag scrolled the page");
}

/** Longer than a browser waits, after a finger lifts, to send the mouse's events of a tap. */
const AFTER_TAP = 500;

/**
 * Draws a finger 150 pixels up from a place on the map: how far the page
 * scrolled. The finger begins on the map itself, not on what covers it.
 */
async function swipe(page, { canvas, scrolled }, [x, y]) {
  const at = await scrolled();
  const box = await canvas.boundingBox();
  const start = { x: box.x + x, y: box.y + y };
  assert(await hits(canvas, start), "The finger does not begin on the map");
  const session = await page.context().newCDPSession(page);
  await session.send("Input.synthesizeScrollGesture", {
    ...start,
    yDistance: -150,
    gestureSourceType: "touch",
  });
  await session.detach();
  return (await scrolled()) - at;
}

/** Whether a point of the window is on the map's figure, with nothing over it. */
const hits = (canvas, { x, y }) =>
  canvas.evaluate(
    (element, at) =>
      document.elementFromPoint(at.x, at.y)?.closest("[role=figure]") ===
      element.closest("[role=figure]"),
    { x, y },
  );

/**
 * A finger drawn over the map scrolls the page and leaves the map where it
 * was; a tap shows the map's buttons, which zoom and move it.
 */
async function checkFinger(page, dash) {
  const map = await firstMap(page, dash);
  const { chart, canvas, points } = map;
  const bar = chart.getByRole("toolbar", { name: "Map" });
  const seen = () => bar.evaluate((each) => getComputedStyle(each).opacity === "1");
  assert(!(await seen()), "The buttons show before the map is touched");
  const before = await points();
  const { width, height } = await canvas.boundingBox();
  const down = await swipe(page, map, [width / 2, height / 2]);
  assert(down > 100, `A finger drawn 150 pixels over the map moved the page ${down}`);
  assert.deepEqual(await points(), before, "The finger moved the map too");

  // A corner no point stands in, so the tap asks for nothing but the buttons.
  await canvas.scrollIntoViewIfNeeded();
  const now = await canvas.boundingBox();
  await page.touchscreen.tap(now.x + 12, now.y + 12);
  await page.waitForFunction(
    (each) => getComputedStyle(each).opacity === "1",
    await bar.elementHandle(),
  );
  await bar.getByRole("button", { name: "Zoom out" }).tap();
  const zoomed = await points();
  assert(spread(zoomed) < spread(before) - 2, "Zoom out did not zoom the map");
  await bar.getByRole("button", { name: "Pan right" }).tap();
  const { x, y } = panned(zoomed, await points());
  assert(x < -10 && Math.abs(y) < 1, `Pan right moved the points ${x}, ${y}`);
  assert(await seen(), "The buttons went away while they were used");
  console.log(`A finger moved the page ${down} pixels, and the buttons the map`);
}

/**
 * A finger on a place of the map, the first of its rows: drawn from there
 * it scrolls the page and opens nothing; a tap opens the place's menu, which
 * a tap elsewhere closes, and which leads to its rows once the finger is off.
 */
async function checkPlace(page, dash) {
  const menu = page.getByRole("menu", { name: "Explore this value" });
  const map = await firstMap(page, dash);
  const { canvas, points } = map;
  const [place] = await points();
  const down = await swipe(page, map, place);
  await page.waitForTimeout(AFTER_TAP);
  assert(down > 100, `A finger drawn 150 pixels from a place moved the page ${down}`);
  assert.equal(await menu.count(), 0, "A finger drawn from a place opened its menu");

  const tap = async () => {
    await canvas.scrollIntoViewIfNeeded();
    const box = await canvas.boundingBox();
    const at = { x: box.x + place[0], y: box.y + place[1] };
    assert(await hits(canvas, at), "The tap is not on the map");
    await page.touchscreen.tap(at.x, at.y);
    await page.waitForTimeout(AFTER_TAP);
    assert(await menu.isVisible(), "The menu of a place tapped does not stay open");
  };
  await tap();
  // The page's margin, which the menu leaves clear however much of the map it covers.
  const over = await menu.boundingBox();
  assert(over.x > 6, "The menu leaves no margin beside it");
  await page.touchscreen.tap(3, over.y + over.height / 2);
  await page.waitForTimeout(AFTER_TAP);
  assert.equal(await menu.count(), 0, "A tap outside left the menu open");

  await tap();
  await menu.getByRole("menuitem", { name: "See these cities", exact: true }).tap();
  const rows = page.locator(".question-result").getByRole("grid").first();
  await rows.getByText("Madrid", { exact: true }).waitFor();
  assert.equal(await rows.getByText("Vigo", { exact: true }).count(), 0, "Other cities' rows");
  console.log(`A finger from a place moved the page ${down} pixels, and a tap led to its rows`);
}

async function clearCredit(page, selector, text, noRoom = false) {
  const root = page.locator(selector);
  await root.locator("[role=figure]").waitFor();
  await page.waitForLoadState("networkidle");
  if (noRoom) {
    assert.equal(await root.locator("a").count(), 0);
    assert.equal(await root.locator("canvas").count(), 0);
    assert.match(await root.evaluate((el) => el.closest(".viz").textContent), /needs more room/);
    await root.locator("svg path").first().waitFor({ state: "attached" });
    return;
  }
  await drawn(page, selector);
  const link = root.getByRole("link", { name: text, exact: true });
  assert.equal(await link.getAttribute("href"), map.attribution.url);
  assert.equal(await link.evaluate((a) => a.tabIndex), 0);
  const clear = await root.evaluate((el) => {
    const canvas = el.querySelector("canvas");
    const box = canvas.getBoundingClientRect();
    const strip = el.querySelector("a").parentElement;
    const credit = strip.getBoundingClientRect();
    return (
      strip.scrollWidth <= strip.clientWidth &&
      credit.bottom <= box.bottom &&
      canvas.frame.points.length === 1 &&
      canvas.frame.points.every(([, y, r]) => y + box.top + r < credit.top)
    );
  });
  assert(clear, "The credit covers a point");
}
