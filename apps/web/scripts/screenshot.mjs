#!/usr/bin/env node
// Screenshots of the web app in light and dark, at desktop and phone widths,
// for looking at your own work. Uses the system's Chrome through
// playwright-core (no browser is downloaded).
//
//   node scripts/screenshot.mjs [options] <route>...
//
//   --base <url>      a running app (`pnpm dev`); without it, a preview of the
//                     built app (`pnpm build` first) is started and stopped
//   --out <dir>       where to write (default: tmp/screenshots at the repository root)
//   --sizes <list>    desktop, narrow, phone, small (default: desktop,phone)
//   --themes <list>   light, dark (default: light,dark)
//   --viewport-only   the window only, not the whole page
//   --strict          console errors and warnings fail the run, as page errors do
//   --script <file>   read routes and their steps from a file (see below), after
//                     any given on the command line
//
// A route may carry steps after `|`, run in order before the shot:
//   "/dev/ui|click=text=Open a menu|wait=300"
//   steps: click=<selector>, hover=<selector>, focus=<selector>,
//          press=<key>, type=<text>, wait=<ms>, scroll=<selector>,
//          expect=<selector> (waits until it is on the page),
//          expect-none=<selector> (waits until nothing matches it),
//          style=<css> (adds a style sheet, e.g. to unstick sticky bars),
//          element=<selector> (shoots that element, not the page),
//          name=<label> (names the file instead of a hash of the steps),
//          shot=<label> (shoots the window now, as <label>-<size>-<theme>.png,
//          and carries on: a walkthrough shoots each state it passes),
//          eval=<javascript> (runs in the page, awaited),
//          offline=<url glob> (requests to it fail, as with no network),
//          delay=<url glob>=<ms> (requests to it wait that long first),
//          online=<url glob> (undoes offline= or delay= for it)
//
// A script file holds routes and steps for long walkthroughs: a line that
// starts with "/" is a route, the indented lines under it are its steps,
// and lines starting with "#" are comments. Selectors are Playwright's
// (role=button[name="Save"], text=Orders, css).
//
//   node scripts/screenshot.mjs --base http://localhost:5283 \
//     --script scripts/walkthroughs/question.txt --sizes desktop,narrow
//
// A whole page taller than about 16,000 pixels does not come out whole:
// shoot its sections with `element=` instead. An element is shot at the top
// of a window as tall as it is, wherever it is on the page.
//
// Pages behind sign-in need a session: set NOVI_SCREENSHOT_EMAIL and
// NOVI_SCREENSHOT_PASSWORD and the script signs in first. On a new
// installation, NOVI_SCREENSHOT_SETUP_TOKEN (from the setup link the server
// logs) creates that person as the first administrator before anything is
// shot; the link works once, so later runs leave it out.
//
// Console errors and page errors are printed, so a broken page is noticed.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(here, "..");
const repoRoot = resolve(webDir, "../..");

const SIZES = {
  desktop: { viewport: { width: 1280, height: 800 } },
  narrow: { viewport: { width: 900, height: 800 } },
  phone: {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  },
  small: {
    viewport: { width: 320, height: 720 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  },
};

/** How long `expect=` and `expect-none=` wait, in milliseconds. */
const EXPECT_TIMEOUT = 30_000;

function parseArgs(argv) {
  const options = {
    base: null,
    out: join(repoRoot, "tmp/screenshots"),
    sizes: ["desktop", "phone"],
    themes: ["light", "dark"],
    fullPage: true,
    strict: false,
    routes: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value.`);
      return value;
    };
    if (arg === "--base") options.base = next().replace(/\/$/, "");
    else if (arg === "--out") options.out = resolve(next());
    else if (arg === "--sizes") options.sizes = next().split(",");
    else if (arg === "--themes") options.themes = next().split(",");
    else if (arg === "--viewport-only") options.fullPage = false;
    else if (arg === "--strict") options.strict = true;
    else if (arg === "--script") options.routes.push(...readScript(next()));
    else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}.`);
    else options.routes.push(arg);
  }
  for (const size of options.sizes) if (!(size in SIZES)) throw new Error(`Unknown size ${size}.`);
  if (options.routes.length === 0) options.routes.push("/dev/ui");
  return options;
}

/** The routes of a script file, each with its steps, as `route|step|step` specs. */
function readScript(path) {
  const specs = [];
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trimEnd();
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (line.startsWith("/")) specs.push([line.trim()]);
    else if (specs.length > 0) specs[specs.length - 1].push(line.trim());
    else throw new Error(`${path}: a step before any route: ${line.trim()}`);
  }
  return specs.map((spec) => spec.join("|"));
}

/** Starts `vite preview` of the built app and resolves with its URL and a way to stop it. */
async function startPreview() {
  const port = 4300 + Math.floor(Math.random() * 500);
  const child = spawn("npx", ["vite", "preview", "--port", String(port), "--strictPort"], {
    cwd: webDir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://localhost:${port}`;
  for (let attempt = 0; attempt < 50; attempt++) {
    await new Promise((done) => setTimeout(done, 200));
    try {
      const response = await fetch(base);
      if (response.ok) return { base, stop: () => child.kill() };
    } catch {
      // Not listening yet.
    }
  }
  child.kill();
  throw new Error("The preview did not start. Run `pnpm --filter @novi/web build` first.");
}

const slug = (route) =>
  route
    .replace(/^\//, "")
    .replace(/[#?].*$/, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60) || "home";

/**
 * A file name for a route and its steps: the path, the anchor (a gallery
 * section), and the `name=` step if there is one, else a short hash of the
 * rest, so two specs of one route do not overwrite each other.
 */
function fileName(spec) {
  const [route, ...steps] = spec.split("|");
  const anchor = /#([A-Za-z][\w-]*)$/.exec(route)?.[1];
  const named = steps.find((step) => step.startsWith("name="))?.slice(5);
  const plain = steps.length === 0 && (!/[?#]/.test(route) || anchor);
  const extra = named ?? (plain ? null : createHash("sha1").update(spec).digest("hex").slice(0, 8));
  return [slug(route), anchor, extra].filter(Boolean).join("-");
}

/** Waits until nothing matches a selector (any of Playwright's). */
async function expectNone(page, selector) {
  const until = Date.now() + EXPECT_TIMEOUT;
  while ((await page.locator(selector).count()) > 0) {
    if (Date.now() > until) throw new Error(`${selector} is still on the page.`);
    await page.waitForTimeout(100);
  }
}

/**
 * Runs a route's steps; returns the selector of the element to shoot, if a
 * step names one. `shoot(label)` takes a `shot=` step's picture.
 */
async function runSteps(page, steps, shoot) {
  let element = null;
  for (const step of steps) {
    const at = step.indexOf("=");
    const name = at === -1 ? step : step.slice(0, at);
    const value = at === -1 ? "" : step.slice(at + 1);
    if (name === "click") await page.locator(value).first().click();
    else if (name === "hover") await page.locator(value).first().hover();
    else if (name === "focus") await page.locator(value).first().focus();
    else if (name === "scroll") await page.locator(value).first().scrollIntoViewIfNeeded();
    else if (name === "press") await page.keyboard.press(value);
    else if (name === "type") await page.keyboard.type(value);
    else if (name === "wait") await page.waitForTimeout(Number(value));
    else if (name === "expect")
      await page.locator(value).first().waitFor({ state: "attached", timeout: EXPECT_TIMEOUT });
    else if (name === "expect-none") await expectNone(page, value);
    else if (name === "style") await page.addStyleTag({ content: value });
    else if (name === "element") element = value;
    else if (name === "shot") await shoot(value);
    else if (name === "eval") await page.evaluate(value);
    else if (name === "offline") await page.route(value, (route) => route.abort("failed"));
    else if (name === "delay") {
      const split = value.lastIndexOf("=");
      const ms = Number(value.slice(split + 1));
      await page.route(value.slice(0, split), async (route) => {
        await new Promise((done) => setTimeout(done, ms));
        await route.continue().catch(() => {});
      });
    } else if (name === "online") await page.unroute(value);
    else if (name === "name") continue;
    else throw new Error(`Unknown step ${name}.`);
  }
  return element;
}

/**
 * Shoots one element. Chrome draws a capture far down a long page wrongly,
 * so the element is scrolled to the top of a window made as tall as it is,
 * and the window is shot; the window's size is put back afterwards.
 */
async function shootElement(page, selector, path) {
  const element = page.locator(selector).first();
  await element.scrollIntoViewIfNeeded();
  const box = await element.boundingBox();
  if (box === null) throw new Error(`${selector} is not on the page.`);
  const viewport = page.viewportSize();
  const top = await page.evaluate((y) => window.scrollY + y, box.y);
  await page.setViewportSize({ width: viewport.width, height: Math.ceil(box.height) });
  await page.evaluate((y) => window.scrollTo(0, y), top);
  // Two frames for anything that follows the window's size.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  const at = await element.boundingBox();
  await page.screenshot({
    path,
    clip: { x: at?.x ?? box.x, y: at?.y ?? 0, width: box.width, height: box.height },
  });
  await page.setViewportSize(viewport);
}

/** Creates the first administrator of a new installation, when given its setup token. */
async function setUp(browser, base) {
  const token = process.env.NOVI_SCREENSHOT_SETUP_TOKEN;
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!token || !email || !password) return;
  const context = await browser.newContext();
  const response = await context.request.post(`${base}/api/v1/setup`, {
    headers: { Origin: base, "X-Novi-Request": "1" },
    data: { token, email, password, name: "Ada Admin" },
  });
  await context.close();
  if (!response.ok())
    throw new Error(`Setting up failed: ${response.status()} ${await response.text()}`);
}

async function signIn(context, base) {
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password) return;
  const response = await context.request.post(`${base}/api/v1/auth/sign-in`, {
    headers: { Origin: base, "X-Novi-Request": "1" },
    data: { email, password },
  });
  if (!response.ok())
    throw new Error(`Signing in failed: ${response.status()} ${await response.text()}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  mkdirSync(options.out, { recursive: true });
  const preview = options.base ? null : await startPreview();
  const base = options.base ?? preview.base;
  const browser = await chromium.launch({ channel: "chrome" });
  let failures = 0;
  try {
    await setUp(browser, base);
    for (const size of options.sizes) {
      for (const theme of options.themes) {
        const context = await browser.newContext({
          ...SIZES[size],
          colorScheme: theme,
          reducedMotion: "reduce",
        });
        await signIn(context, base);
        const page = await context.newPage();
        page.on("console", (message) => {
          const type = message.type();
          if (type !== "error" && type !== "warning") return;
          if (options.strict) failures++;
          console.log(`  console ${type}: ${message.text()}`);
        });
        page.on("pageerror", (error) => {
          failures++;
          console.log(`  page error: ${error.message}`);
        });
        for (const spec of options.routes) {
          const [route, ...steps] = spec.split("|");
          await page.goto(`${base}${route}`, { waitUntil: "networkidle" });
          await page.evaluate(() => document.fonts.ready);
          // Past the 200 ms before skeletons show, so a loading page looks loaded or loading, not blank.
          await page.waitForTimeout(400);
          const shoot = async (label) => {
            const path = join(options.out, `${label}-${size}-${theme}.png`);
            // Two frames, so what the last step changed is drawn.
            await page.evaluate(
              () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
            );
            await page.screenshot({ path });
            console.log(path);
          };
          const element = await runSteps(page, steps, shoot);
          if (steps.some((step) => step.startsWith("shot="))) continue;
          const name = `${fileName(spec)}-${size}-${theme}.png`;
          const path = join(options.out, name);
          if (element) await shootElement(page, element, path);
          else await page.screenshot({ path, fullPage: options.fullPage });
          console.log(`${join(options.out, name)}`);
        }
        await context.close();
      }
    }
  } finally {
    await browser.close();
    preview?.stop();
  }
  if (failures > 0) {
    console.error(`${failures} error${failures === 1 ? "" : "s"} on the pages shot.`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
