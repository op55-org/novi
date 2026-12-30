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
//   --sizes <list>    desktop, laptop, narrow, phone, small, zoomed (a desktop window
//                     zoomed to 200%), guide (the guide's pictures) (default: desktop,phone)
//   --themes <list>   light, dark (default: light,dark)
//   --viewport-only   the window only, not the whole page
//   --strict          console errors and warnings fail the run, as page errors do,
//                     except those about requests the steps fail on purpose
//                     (see api-fail= and expect-error=)
//   --script <file>   read routes and their steps from a file as well (see
//                     below), after any given on the command line
//
// A route may carry steps after `|`, run in order before the shot:
//   "/dev/ui|click=text=Open a menu|wait=300"
//   steps: click=<selector>, hover=<selector>, focus=<selector>,
//          click-if-visible=<selector> (clicks it only if it shows at this
//            size: the menu button a phone has and a desktop hides),
//          press=<key>, type=<text>, scroll=<selector>,
//          settle (waits until the page is at rest: its fonts read, nothing
//            busy, nothing moving; each picture waits so by itself),
//          wait=<ms> (only where a check is that nothing happens: anything
//            else has an expect= or until= that says when to go on),
//          wheel=<pixels> or wheel=Control+<pixels> over the hovered element,
//          stand-in=<action> (ask the walkthrough's local service to
//            check what it saw or stop, from the driver outside the page),
//          tab-to=<selector> (presses Tab until focus is on what it matches,
//            as someone without a pointer reaches a control),
//          expect-focus=<selector> (waits until focus is on what it matches),
//          expect-value=<selector>::<text> (waits until the field it matches
//            holds exactly the text, so keys typed next follow what the page
//            put there: an accepted completion),
//          tree=<label>::<selector> (writes what it matches as assistive
//            technology is told it, Playwright's aria snapshot of roles,
//            names, and states, to <route>-<label>-<size>-<theme>.aria.yml),
//          expect=<selector> (waits until it is on the page),
//          expect-none=<selector> (waits until nothing matches it),
//          style=<css> (adds a style sheet, e.g. to unstick sticky bars),
//          element=<selector> (shoots that element, not the page),
//          name=<label> (names the file instead of a hash of the steps),
//          shot=<label> (shoots the page now, as <route>-<label>, and carries
//            on: a walkthrough shoots each state it passes; a route with
//            shot= or crop= steps is not shot again at its end),
//          crop=<label>::<selector>[::<selector>...] (shoots, as <route>-<label>,
//            the part of the window that holds the first match of each, with
//            a little room around: a popover with what it opened from),
//          goto=<path> (opens another page of the app),
//          fill=<selector>::<text> (replaces what a field holds; \n is a new line),
//          targets=<minimum pixels>::<containers> (check visible controls; the
//            minimum `design` is docs/design.md's: 44 on a touch screen, 24 elsewhere),
//          fits (fails when the page is wider than its window),
//          eval=<javascript> (runs in the page, awaited),
//          until=<javascript> (runs it in the page again and again until it
//            does not throw: a measurement of what is still coming),
//          hold=<selector>::<ms> (press and release by touch or mouse),
//          drag-start=<selector> (scrolls it into view, presses the mouse in it,
//            halfway across and near its top, and holds), drag-by=<dx>,<dy> (moves the held mouse by that many
//            pixels, in steps, so a shot can show a drag under way),
//          drag-end (lets go),
//          api-fail=<glob> (requests whose URL matches fail as if the server
//            could not be reached), api-hold=<glob> (they are held until
//            the glob is let go, to look at a page while it waits), online=<glob>
//            (undoes one of these for that glob, and sends what was held),
//            api-reset (undoes them all),
//          expect-error=<glob> (the browser's console errors about requests
//            whose URL matches are expected until the route ends: a failure
//            the walkthrough stages, such as a save someone else got ahead
//            of; errors about requests api-fail= fails are expected too),
//          sign-in=<email>::<password> (signs in as someone else from here on),
//          download=<selector> (clicks it, saves the file the page hands the
//            browser in the output directory under its own name, and checks
//            it: an .svg is one SVG document that runs and loads nothing, a
//            .png a PNG image, an .xlsx a whole Excel file, anything else not empty),
//          download-has=<text> (the last file downloaded holds the text: an
//            SVG's text, as a reader sees it),
//          svg-title-has=<text> (an SVG title, such as a mark's tooltip,
//            in the last download contains the text),
//          pointer=<selector>::<shows|none> (moves the mouse across it, a
//            grid of places, and fails unless the pointer cursor shows at
//            one of them, or, with none, if it shows at any: a chart whose
//            click can do something, and one whose click cannot)
//
// A script file holds routes and steps for long walkthroughs. A line that is
// not indented starts a route (and may carry steps after `|`); the indented
// lines under it are its steps, one per line or several joined by `|`; lines
// starting with "#" are comments. Selectors are Playwright's
// (role=button[name="Save"], text=Orders, css). `${NAME}` anywhere in a route
// or step is replaced by the environment variable NAME, for paths and
// accounts that differ between machines. `${NOVI_WALKTHROUGH_SIZE}` names
// the current viewport so its fixtures can have distinct names.
//
//   node scripts/screenshot.mjs --base http://localhost:5283 --viewport-only \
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
// A step that fails leaves the page as it was then: a picture of the window
// (<route>-failed-<size>-<theme>.png) and its roles and names, which is what
// a role= selector looks among (the same name, .aria.yml). The failure says
// which step it was and names both. What a password or another secret field
// holds, or was being given, is in none of them: it reads (hidden), what a
// variable filled in reads as the variable, and the picture covers the field.
// A content security policy violation fails the run, with or without
// --strict: each is printed with its directive and what the browser blocked,
// recorded from before the page's own scripts run.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { failureOf } from "./failed-step.ts";

const here = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(here, "..");
const repoRoot = resolve(webDir, "../..");

const SIZES = {
  desktop: { viewport: { width: 1280, height: 800 } },
  laptop: { viewport: { width: 1280, height: 820 } },
  narrow: { viewport: { width: 800, height: 820 } },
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
  // A 1280 by 800 window at 200% zoom: half the CSS pixels, each drawn twice as large.
  zoomed: { viewport: { width: 640, height: 400 }, deviceScaleFactor: 2 },
  // The window of the guide's pictures: narrow enough that its words can still be read
  // where a page of the guide shows the picture smaller, and sharp on a dense screen.
  guide: { viewport: { width: 1080, height: 760 }, deviceScaleFactor: 2 },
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
    if (!/^\s/.test(line)) specs.push(line.trim());
    else if (specs.length === 0)
      throw new Error(`${path}: a step before any route: ${line.trim()}`);
    else specs[specs.length - 1] += `|${line.trim().replace(/^\|/, "")}`;
  }
  return specs;
}

/** A route with its viewport and environment variables filled in. */
function withEnvironment(spec, size) {
  return spec.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => {
    if (name === "NOVI_WALKTHROUGH_SIZE") return size;
    const value = process.env[name];
    if (value === undefined) throw new Error(`The route needs the environment variable ${name}.`);
    return value;
  });
}

/** What `withEnvironment` fills in for `spec`, by name, and what signing in is given. */
function variablesOf(spec) {
  const names = [...spec.matchAll(/\$\{([A-Z0-9_]+)\}/g)].map(([, name]) => name);
  return Object.fromEntries(
    [...names, "NOVI_SCREENSHOT_PASSWORD", "NOVI_SCREENSHOT_SETUP_TOKEN"]
      .filter((name) => process.env[name])
      .map((name) => [name, process.env[name]]),
  );
}

/** A step's text as it is typed: a new line is written `\n` in a step. */
const withNewLines = (text) => text.replaceAll("\\n", "\n");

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

/** How long a picture waits for a page to come to rest before it is taken all the same. */
const REST_TIMEOUT = 5_000;

/**
 * Waits until the page is at rest: its fonts read, nothing on it busy or out
 * of date, no transition under way, and what the last step changed drawn. A
 * page that is `waiting` for an answer the steps hold is not asked to be done.
 */
async function settle(page, waiting) {
  await page.evaluate(() => document.fonts.ready);
  if (!waiting) {
    await page
      .waitForFunction(
        () =>
          document.querySelector('[aria-busy="true"], [data-stale]:not([data-stale="false"])') ===
            null &&
          document
            .getAnimations()
            .every(
              (each) =>
                each.playState !== "running" || each.effect?.getTiming().iterations === Infinity,
            ),
        null,
        { timeout: REST_TIMEOUT },
      )
      .catch(() => {});
  }
  // Two frames, so what the last step changed is drawn.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

/** Runs `script` in the page until it does not throw. */
async function evalUntil(page, script) {
  const until = Date.now() + EXPECT_TIMEOUT;
  for (;;) {
    try {
      return await page.evaluate(script);
    } catch (error) {
      if (Date.now() > until) throw error;
      await page.waitForTimeout(100);
    }
  }
}

/**
 * The steps that wait for what they need by themselves: a route that begins
 * with one is waited for until it is at rest, and not until its network is.
 */
const WAITS_ITSELF = /^(expect|expect-focus|expect-value|until|click|fill|sign-in|tree|crop)=/;

/** Waits until nothing matches a selector (any of Playwright's). */
async function expectNone(page, selector) {
  const until = Date.now() + EXPECT_TIMEOUT;
  while ((await page.locator(selector).count()) > 0) {
    if (Date.now() > until) throw new Error(`${selector} is still on the page.`);
    await page.waitForTimeout(100);
  }
}

/** A URL glob as Playwright reads one (`**` any text, `*` any text without `/`, `?` one character). */
function globPattern(glob) {
  let pattern = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "*" && glob[i + 1] === "*") {
      pattern += ".*";
      i++;
    } else if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += ".";
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`);
}

/** Splits `a::b` into its two parts. */
function pair(value, step) {
  const at = value.indexOf("::");
  if (at === -1) throw new Error(`${step} needs two parts separated by ::.`);
  return [value.slice(0, at), value.slice(at + 2)];
}

/**
 * What is wrong with a file the page handed the browser, or null: an SVG
 * must be one well-formed SVG document with nothing that runs or loads
 * (read by the page's own parser), a PNG must be a PNG with a size, an
 * Excel file a ZIP file written to its end with a sheet in it.
 */
async function downloadFault(page, path) {
  if (statSync(path).size === 0) return "it is empty";
  if (path.endsWith(".png")) {
    const bytes = readFileSync(path);
    const signature = "89504e470d0a1a0a";
    if (bytes.subarray(0, 8).toString("hex") !== signature) return "it is not a PNG";
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    console.log(`  ${path}: ${width} by ${height} pixels`);
    return width > 0 && height > 0 ? null : "it has no size";
  }
  if (path.endsWith(".xlsx")) {
    const bytes = readFileSync(path);
    const end = bytes.subarray(-22).toString("latin1");
    const whole = bytes.toString("latin1", 0, 4) === "PK\x03\x04" && end.startsWith("PK\x05\x06");
    return whole && bytes.includes("xl/worksheets/sheet1.xml") ? null : "it is no Excel file";
  }
  if (!path.endsWith(".svg")) return null;
  return page.evaluate(
    (text) => {
      const document = new DOMParser().parseFromString(text, "image/svg+xml");
      if (document.querySelector("parsererror")) return "it is not well-formed";
      if (document.documentElement.localName !== "svg") return "it is not an SVG document";
      if (document.querySelector("script, foreignObject, style")) return "it holds what runs";
      for (const element of document.querySelectorAll("*")) {
        for (const attribute of element.attributes) {
          if (/^on/i.test(attribute.name)) return `it holds an event attribute (${attribute.name})`;
          if (/href$/i.test(attribute.name) && !/^(#|data:image\/)/.test(attribute.value)) {
            return `it links elsewhere (${attribute.value})`;
          }
        }
      }
      return null;
    },
    readFileSync(path, "utf8"),
  );
}

/** Keep SVG labels separate from titles that appear only on hover. */
async function downloadedText(page, path, titles) {
  const text = readFileSync(path, "utf8");
  if (!path.endsWith(".svg")) {
    if (titles) throw new Error(`Expected an SVG download, got ${path}.`);
    return text;
  }
  return page.evaluate(
    ({ svg, selector }) =>
      [...new DOMParser().parseFromString(svg, "image/svg+xml").querySelectorAll(selector)]
        .map((element) => element.textContent)
        .join(selector === "title" ? "\n" : " "),
    { svg: text, selector: titles ? "title" : "text" },
  );
}

/**
 * Runs a route's steps; returns the selector of the element to shoot, if a
 * step names one. `shoot(label)` takes a picture of the page as it is, and
 * `crop(label, selectors)` of the part that holds what they match.
 */
async function runSteps(page, steps, { base, shoot, crop, tree, expected, held, out }) {
  let element = null;
  /** Where the mouse is held, during a drag. */
  let pointer = null;
  /** The last file downloaded. */
  let downloaded = null;
  for (const step of steps) {
    const at = step.indexOf("=");
    const name = at === -1 ? step : step.slice(0, at);
    const value = at === -1 ? "" : step.slice(at + 1);
    if (name === "shot") await shoot(value);
    // Not waiting for the network to settle: a held request never does.
    else if (name === "goto") await page.goto(`${base}${value}`, { waitUntil: "load" });
    else if (name === "fill") {
      const [selector, text] = pair(value, "fill");
      await page.locator(selector).first().fill(withNewLines(text));
    } else if (name === "api-fail") {
      expected.push(globPattern(value));
      await page.route(value, (route) => route.abort("failed"));
    } else if (name === "expect-error") expected.push(globPattern(value));
    else if (name === "wheel") {
      const control = value.startsWith("Control+");
      if (control) await page.keyboard.down("Control");
      try {
        await page.mouse.wheel(0, Number(value.replace(/^Control\+/, "")));
      } finally {
        if (control) await page.keyboard.up("Control");
      }
    } else if (name === "stand-in") {
      const response = await fetch(`${process.env.NOVI_WALKTHROUGH_STAND_IN}/${value}`, {
        method: "POST",
      });
      const result = await response.text();
      if (!response.ok) throw new Error(result);
      console.log(result);
    } else if (name === "api-hold") {
      const hold = Promise.withResolvers();
      held.set(value, hold.resolve);
      await page.route(value, async (route) => {
        await hold.promise;
        // The page may have stopped waiting for it, or gone.
        await route.continue().catch(() => {});
      });
    } else if (name === "api-reset") await letAllGo(page, held);
    else if (name === "sign-in") {
      const [email, password] = pair(value, "sign-in");
      await signInAs(page.context(), base, email, password);
    } else if (name === "click") await page.locator(value).first().click();
    else if (name === "click-if-visible") {
      const target = page.locator(value).first();
      if (await target.isVisible()) await target.click();
    } else if (name === "hover") await page.locator(value).first().hover();
    else if (name === "pointer") {
      const [selector = "", want = ""] = value.split("::");
      if (want !== "shows" && want !== "none")
        throw new Error(`pointer= takes shows or none, not ${want}.`);
      const target = page.locator(selector).first();
      await target.scrollIntoViewIfNeeded();
      const box = await target.boundingBox();
      if (!box) throw new Error(`Nothing matches ${selector} to move the pointer across.`);
      let shown = false;
      for (let row = 1; row < 8 && !shown; row++) {
        for (let column = 1; column < 16 && !shown; column++) {
          const x = box.x + (box.width * column) / 16;
          const y = box.y + (box.height * row) / 8;
          await page.mouse.move(x, y);
          // The cursor a chart sets as the pointer moves: its own element's,
          // which those under the pointer take, two frames on.
          shown = await page.evaluate(
            ([x, y]) =>
              new Promise((done) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => {
                    const at = document.elementFromPoint(x, y);
                    done(at !== null && getComputedStyle(at).cursor === "pointer");
                  }),
                ),
              ),
            [x, y],
          );
        }
      }
      if (want === "shows" && !shown) throw new Error(`No pointer shows over ${selector}.`);
      if (want === "none" && shown) throw new Error(`A pointer shows over ${selector}.`);
    } else if (name === "focus") await page.locator(value).first().focus();
    else if (name === "scroll") await page.locator(value).first().scrollIntoViewIfNeeded();
    else if (name === "press") await page.keyboard.press(value);
    else if (name === "tab-to") await tabTo(page, value);
    else if (name === "expect-focus") await expectFocus(page, value);
    else if (name === "expect-value") {
      const [selector, text] = pair(value, "expect-value");
      await expectValue(page, selector, text);
    } else if (name === "tree") {
      const [label, selector] = pair(value, "tree");
      await tree(label, selector);
    } else if (name === "crop") {
      const [label, ...selectors] = value.split("::");
      await crop(label, selectors);
    } else if (name === "type") await page.keyboard.type(value);
    else if (name === "settle") await settle(page, held.size > 0);
    else if (name === "wait") await page.waitForTimeout(Number(value));
    else if (name === "expect")
      await page.locator(value).first().waitFor({ state: "attached", timeout: EXPECT_TIMEOUT });
    else if (name === "expect-none") await expectNone(page, value);
    else if (name === "style") await addStyle(page, value);
    else if (name === "element") element = value;
    else if (name === "targets") {
      const [minimum, selector] = pair(value, name);
      const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
      const least = minimum === "design" ? (touch ? 44 : 24) : Number(minimum);
      await page.locator(selector).evaluateAll((roots, pixels) => {
        let count = 0;
        for (const root of roots) {
          const control = 'button, a, summary, .ui-input, .ui-choice, [role="combobox"]';
          for (const el of [root, ...root.querySelectorAll(control)]) {
            if (!el.matches(control) || !el.checkVisibility()) continue;
            count++;
            const { width, height } = el.getBoundingClientRect();
            if (Math.min(width, height) < pixels)
              throw new Error(
                `Target ${width} × ${height} is below ${pixels}px: ${el.outerHTML.slice(0, 140)}`,
              );
          }
        }
        if (!count) throw new Error("No visible controls to measure.");
      }, least);
    } else if (name === "fits") {
      const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (over > 0) throw new Error(`The page is ${over}px wider than its window.`);
    } else if (name === "eval") await page.evaluate(value);
    else if (name === "until") await evalUntil(page, value);
    else if (name === "hold") {
      const [selector, ms] = pair(value, name);
      const box = await page.locator(selector).boundingBox();
      if (!box) throw Error(`${selector} is not on the page.`);
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      if (await page.evaluate(() => matchMedia("(pointer: coarse)").matches)) {
        const client = await page.context().newCDPSession(page);
        try {
          await client.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x, y }],
          });
          await page.waitForTimeout(Number(ms));
          await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        } finally {
          await client.detach();
        }
      } else await page.mouse.click(x, y, { delay: Number(ms) });
    } else if (name === "drag-start") {
      // In view first: a press outside the window reaches nothing, and nothing is dragged.
      const target = page.locator(value).first();
      await target.scrollIntoViewIfNeeded();
      const box = await target.boundingBox();
      if (box === null) throw new Error(`${value} is not on the page.`);
      const at = { x: box.x + box.width / 2, y: box.y + Math.min(box.height / 2, 20) };
      await page.mouse.move(at.x, at.y);
      await page.mouse.down();
      pointer = at;
    } else if (name === "drag-by") {
      if (!pointer) throw new Error("drag-by needs a drag-start before it.");
      const [dx, dy] = value.split(",").map(Number);
      pointer = { x: pointer.x + (dx ?? 0), y: pointer.y + (dy ?? 0) };
      await page.mouse.move(pointer.x, pointer.y, { steps: 12 });
    } else if (name === "drag-end") {
      await page.mouse.up();
      pointer = null;
    } else if (name === "online") {
      // New requests pass by themselves before those held are sent.
      await page.unroute(value);
      held.get(value)?.();
      held.delete(value);
    } else if (name === "download") {
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: EXPECT_TIMEOUT }),
        page.locator(value).first().click(),
      ]);
      downloaded = join(out, download.suggestedFilename());
      await download.saveAs(downloaded);
      console.log(downloaded);
      const fault = await downloadFault(page, downloaded);
      if (fault) throw new Error(`The file downloaded, ${downloaded}: ${fault}.`);
    } else if (name === "download-has" || name === "svg-title-has") {
      if (!downloaded) throw new Error(`${name} needs a download before it.`);
      const text = await downloadedText(page, downloaded, name === "svg-title-has");
      if (!text.includes(value)) throw new Error(`${downloaded} does not say "${value}".`);
    } else if (name === "name") continue;
    else throw new Error(`Unknown step ${name}.`);
  }
  return element;
}

/** Stops failing and holding requests, and sends what was held. */
async function letAllGo(page, held) {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  for (const go of held.values()) go();
  held.clear();
}

/** How many times `tab-to=` presses Tab before it gives up: more stops than any page has. */
const TAB_LIMIT = 300;

/** Whether focus is on an element `locator` matches. */
const focusedIn = (locator) =>
  locator.evaluateAll((elements) => elements.some((element) => element === document.activeElement));

/** What has focus, for a failure's message. */
const focusedName = (page) =>
  page.evaluate(() => {
    const at = document.activeElement;
    if (!at || at === document.body) return "nothing";
    const named = at.getAttribute("aria-label") ?? at.textContent?.trim().slice(0, 60) ?? "";
    return `${at.getAttribute("role") ?? at.tagName.toLowerCase()} "${named}"`;
  });

/** Presses Tab until focus is on what `selector` matches. */
async function tabTo(page, selector) {
  const target = page.locator(selector);
  for (let presses = 0; presses < TAB_LIMIT; presses++) {
    if (await focusedIn(target)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`Tab never reached ${selector}; focus is on ${await focusedName(page)}.`);
}

/** Waits until focus is on what `selector` matches. */
async function expectFocus(page, selector) {
  const target = page.locator(selector);
  const until = Date.now() + EXPECT_TIMEOUT;
  while (!(await focusedIn(target))) {
    if (Date.now() > until)
      throw new Error(`Focus is not on ${selector}; it is on ${await focusedName(page)}.`);
    await page.waitForTimeout(50);
  }
}

/** Waits until the field `selector` matches holds exactly `text`: its value, or an editable element's text. */
async function expectValue(page, selector, text) {
  const target = page.locator(selector).first();
  const until = Date.now() + EXPECT_TIMEOUT;
  for (;;) {
    const held = await target
      .inputValue({ timeout: 1000 })
      .catch(() => target.textContent({ timeout: 1000 }))
      .catch(() => null);
    if (held === text) return;
    if (Date.now() > until)
      throw new Error(`${selector} holds ${JSON.stringify(held)}, not ${JSON.stringify(text)}.`);
    await page.waitForTimeout(50);
  }
}

/**
 * Adds a style sheet to the page, carrying the page's style nonce where it
 * has one: the content security policy refuses a `<style>` element without it.
 */
async function addStyle(page, css) {
  await page.evaluate((content) => {
    const style = document.createElement("style");
    const meta = document.querySelector('meta[name="novi-style-nonce"]');
    const nonce = meta?.nonce || meta?.getAttribute("nonce");
    if (nonce) style.nonce = nonce;
    style.textContent = content;
    document.head.append(style);
  }, css);
}

/**
 * Has every content security policy violation in a context's pages reported
 * to `report`, from before the pages' own scripts run.
 */
async function watchPolicy(context, report) {
  await context.exposeBinding("__noviPolicyViolation", (_source, violation) => report(violation));
  await context.addInitScript(() => {
    document.addEventListener(
      "securitypolicyviolation",
      (event) => {
        window.__noviPolicyViolation({
          directive: event.effectiveDirective,
          blocked: event.blockedURI,
          source: event.sourceFile,
          line: event.lineNumber,
          column: event.columnNumber,
          sample: event.sample,
          element: event.target instanceof Element ? event.target.outerHTML.slice(0, 200) : "",
        });
      },
      true,
    );
  });
}

/** A policy violation as one line: what was refused, by which directive, and where. */
function describeViolation(violation) {
  const where = violation.source
    ? ` at ${violation.source}:${violation.line}:${violation.column}`
    : "";
  const sample = violation.sample ? ` ("${violation.sample}")` : "";
  const element = violation.element ? ` on ${violation.element}` : "";
  return `${violation.directive} refused ${violation.blocked || "inline"}${sample}${where}${element}`;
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

/** The room left around what `crop=` shoots, in CSS pixels. */
const CROP_MARGIN = 12;

/** The part of the window that holds the first match of each selector. */
async function cropOf(page, selectors) {
  const viewport = page.viewportSize();
  let [left, top, right, bottom] = [viewport.width, viewport.height, 0, 0];
  for (const selector of selectors) {
    const target = page.locator(selector).first();
    await target.waitFor({ state: "visible", timeout: EXPECT_TIMEOUT });
    const box = await target.boundingBox();
    if (box === null) throw new Error(`${selector} is not on the page.`);
    left = Math.min(left, box.x - CROP_MARGIN);
    top = Math.min(top, box.y - CROP_MARGIN);
    right = Math.max(right, box.x + box.width + CROP_MARGIN);
    bottom = Math.max(bottom, box.y + box.height + CROP_MARGIN);
  }
  left = Math.max(0, Math.floor(left));
  top = Math.max(0, Math.floor(top));
  right = Math.min(viewport.width, Math.ceil(right));
  bottom = Math.min(viewport.height, Math.ceil(bottom));
  if (right <= left || bottom <= top) throw new Error(`${selectors.join(", ")} is out of view.`);
  return { x: left, y: top, width: right - left, height: bottom - top };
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
  await signInAs(context, base, email, password);
}

async function signInAs(context, base, email, password) {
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
        await watchPolicy(context, (violation) => {
          failures++;
          console.log(`  policy violation: ${describeViolation(violation)}`);
        });
        await signIn(context, base);
        const page = await context.newPage();
        /** URL patterns of requests the route's steps fail on purpose. */
        const expected = [];
        /** What sends the requests held for each glob. */
        const held = new Map();
        page.on("console", (message) => {
          const type = message.type();
          if (type !== "error" && type !== "warning") return;
          const url = message.location().url ?? "";
          if (type === "error" && expected.some((pattern) => pattern.test(url))) {
            console.log(`  console error, expected: ${message.text()}`);
            return;
          }
          if (options.strict) failures++;
          console.log(`  console ${type}: ${message.text()}`);
        });
        page.on("pageerror", (error) => {
          failures++;
          console.log(`  page error: ${error.message}`);
        });
        for (const written of options.routes) {
          const spec = withEnvironment(written, size);
          const [route, ...steps] = spec.split("|");
          if (WAITS_ITSELF.test(steps[0] ?? "")) {
            await page.goto(`${base}${route}`, { waitUntil: "load" });
            await settle(page, false);
          } else {
            await page.goto(`${base}${route}`, { waitUntil: "networkidle" });
            // Past the 200 ms before skeletons show, so a loading page looks loaded or loading, not blank.
            await page.waitForTimeout(400);
          }
          const picture = (label) =>
            join(options.out, `${slug(route)}-${label}-${size}-${theme}.png`);
          const shoot = async (label) => {
            await settle(page, held.size > 0);
            // A whole page is shot from its top: shot scrolled, fixed elements land mid-page.
            if (options.fullPage) await page.evaluate(() => window.scrollTo(0, 0));
            const path = picture(label);
            await page.screenshot({ path, fullPage: options.fullPage });
            console.log(path);
          };
          const crop = async (label, selectors) => {
            await settle(page, held.size > 0);
            const path = picture(label);
            await page.screenshot({ path, clip: await cropOf(page, selectors) });
            console.log(path);
          };
          const tree = async (label, selector) => {
            const target = page.locator(selector).first();
            await target.waitFor({ state: "attached", timeout: EXPECT_TIMEOUT });
            const path = join(options.out, `${slug(route)}-${label}-${size}-${theme}.aria.yml`);
            writeFileSync(path, `${await target.ariaSnapshot()}\n`);
            console.log(path);
          };
          // The step under way, counted from 1: said by its number and as it was written, before
          // variables, which may be a password, are filled in.
          let at = 0;
          const inTurn = (function* () {
            for (const step of steps) {
              at++;
              yield step;
            }
          })();
          const failed = async (error) => {
            const [, name, first, second] =
              /^(fill|sign-in)=(.*?)::(.*)$/s.exec(steps[at - 1]) ?? [];
            throw await failureOf(page, {
              error,
              step: `At step ${at} of ${steps.length} of ${written.split("|")[0]} (${size}, ${theme}): ${written.split("|")[at]}`,
              fills: name === "fill" ? { selector: first, text: withNewLines(second) } : undefined,
              secrets: name === "sign-in" ? [second] : [],
              variables: variablesOf(written),
              files: join(options.out, `${slug(route)}-failed-${size}-${theme}`),
            });
          };
          const element = await runSteps(page, inTurn, {
            base,
            shoot,
            crop,
            tree,
            expected,
            held,
            out: options.out,
          }).catch(failed);
          await letAllGo(page, held);
          expected.length = 0;
          if (steps.some((step) => /^(shot|crop)=/.test(step)) && !element) continue;
          const name = `${fileName(written)}-${size}-${theme}.png`;
          const path = join(options.out, name);
          if (element) {
            at = steps.lastIndexOf(`element=${element}`) + 1;
            await shootElement(page, element, path).catch(failed);
          } else await page.screenshot({ path, fullPage: options.fullPage });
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
