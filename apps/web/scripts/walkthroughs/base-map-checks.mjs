// Checks that need the requests or the positions drawn on Canvas, in
// addition to the pictures and controls in base-map.steps.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const theme = process.env.NOVI_WALKTHROUGH_THEME;
const site = new URL(process.argv[process.argv.indexOf("--base") + 1]);
const local = `http://${site.hostname}:3186`;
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
  smallCard,
  expanded,
}) {
  const save = async (baseMap) => {
    const { revision } = await api("GET", "settings");
    await api("PATCH", "settings", { revision, baseMap });
  };
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({ viewport: desktop, colorScheme: theme });
    page.setDefaultTimeout(15000);
    const [name, value] = cookie.split("=", 2);
    await page.context().addCookies([{ name, value, url: base, httpOnly: true, sameSite: "Lax" }]);
    await page.addInitScript(recordFrame);
    const requests = [];
    const problems = [];
    page.on("request", (r) => {
      if (new URL(r.url()).port === "3186") requests.push(r.url());
    });
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (["error", "warning"].includes(message.type())) problems.push(message.text());
    });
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
      .addCookies([
        { name: "map_probe", value: "present", url: "http://127.0.0.1:3186", httpOnly: true },
      ]);
    const split = "http://{s}.0.0.1:3186/probe/{z}/{x}/{y}.png";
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
    await save(map);
    if (process.env.NOVI_HERCEG_MAP_CHECKS) {
      await checkHerceg({ page, save, question, places, small, dash, requests });
    }
    assert.deepEqual(problems, []);
    console.log(`Checked tile requests, coverage, zoom, layout and theme recovery in ${theme}`);
  } finally {
    await browser.close();
    await save(null);
  }
}

// Enable these independently when the renderer supports a credit strip,
// one world and pausing a mounted map. The normal walkthrough still runs.
async function checkHerceg({ page, save, question, places, small, dash, requests }) {
  const checks = process.env.NOVI_HERCEG_MAP_CHECKS.split(",");
  if (checks.includes("credit")) {
    const edge = await places(
      "South west",
      "SELECT 'A' AS city, -80 AS latitude, -180 AS longitude",
    );
    for (const text of [credit, "W".repeat(255)]) {
      await save({ ...map, attribution: { ...map.attribution, text } });
      for (const viewport of [{ width: 1050, height: 820 }, phone]) {
        await page.setViewportSize(viewport);
        await page.goto(dash);
        await clearCredit(page, small);
        await question(edge);
        await clearCredit(page, chart);
      }
    }
    await save(map);
  }
  if (checks.includes("world")) {
    const world = await places(
      "Three continents",
      "SELECT 'Paris' AS city, 48.85 AS latitude, 2.35 AS longitude UNION ALL SELECT 'Sydney', -33.867, 151.21 UNION ALL SELECT 'New York', 40.7128, -74.006",
    );
    await page.setViewportSize({ width: 1366, height: 800 });
    await question(world);
    await drawn(page);
    await page.waitForLoadState("networkidle");
    const canvas = page.locator(`${chart} canvas`).first();
    const out = page.getByRole("button", { name: "Zoom out" });
    const width = await canvas.evaluate((c) => c.frame.tiles[0].width);
    if (await out.isEnabled()) await out.click();
    await settle(page);
    assert.equal(
      await canvas.evaluate((c) => c.frame.tiles[0].width),
      width,
      "Zoomed out past the world",
    );
    for (let i = 0; i < 10; i++) {
      const { tiles, points } = await canvas.evaluate((c) => c.frame);
      if (!i) assert.equal(points.length, 3);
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
  }
  for (const mode of ["covered", "offscreen"]) {
    if (!checks.includes(mode)) continue;
    // The small card cannot fit a credit at this width. Only the large
    // card asks for tiles, with a second batch queued behind the first.
    await page.setViewportSize({ width: 820, height: 700 });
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
      await page.waitForLoadState("networkidle");
      assert(requests.length > 6, "The visible chart did not resume");
    } finally {
      release.resolve();
      await page.unroute(pattern);
    }
  }
}

async function clearCredit(page, selector) {
  const root = page.locator(selector);
  await root.locator("[role=figure]").waitFor();
  await page.waitForLoadState("networkidle");
  if (!(await root.locator("a").count())) {
    assert.match(await root.evaluate((el) => el.closest(".viz").textContent), /needs more room/);
    await root.locator("svg path").first().waitFor({ state: "attached" });
    return;
  }
  await drawn(page, selector);
  const clear = await root.evaluate((el) => {
    const canvas = el.querySelector("canvas");
    const box = canvas.getBoundingClientRect();
    const credit = el.querySelector("a").parentElement.getBoundingClientRect();
    return (
      canvas.frame.points.length === 1 &&
      canvas.frame.points.every(
        ([x, y, r]) => y + box.top + r < credit.top || x + box.left - r > credit.right,
      )
    );
  });
  assert(clear, "The credit covers a point");
}
