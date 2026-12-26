// A proxy in front of Novi that has signed people in already, as its
// administrator and its people meet it, on a desktop and on a phone.
//
// Which addresses Novi believes such a proxy from is the operator's to say,
// when the server starts (NOVI_SIGN_IN_PROXIES), so this starts servers of
// its own, one after another on one data directory:
//
// 1. No address listed: the form says whose word it takes, Check says why
//    this server takes none, and the provider cannot be turned on.
// 2. Every address listed: the server does not start, and says why.
// 3. The proxy's address listed: trying it, turning it on, then arriving
//    signed in with nothing to press, signing out, going on, and what
//    follows when the proxy names someone else, or no one.
// 4. Another address listed: the same requests, from the same proxy, sign
//    no one in, and the sign-in page says nothing of headers.
//
// The stand-in proxy is here too. A browser is given it as its own proxy,
// so it sees Novi at Novi's address, as people do whose proxy stands there.
// It passes requests to that address alone: nothing leaves the machine.
//
// Every browser behind it sends, with each request, the very headers Novi is
// told to read, naming someone else, by every way their names are spelled.
// The proxy takes them all away before it sets its own, as Novi asks of one;
// the walkthrough ends by checking that each was sent and taken away.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { freePort, SERVER, setUp, startServer, stopWhenEnding } from "../servers.mjs";

stopWhenEnding();

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const out = option("--out");
const theme = option("--themes");
mkdirSync(out, { recursive: true });
const dataDir = join(out, "data");
const administrator = {
  email: process.env.NOVI_SCREENSHOT_EMAIL,
  password: process.env.NOVI_SCREENSHOT_PASSWORD,
};

const SIZES = [
  { name: "laptop", viewport: { width: 1280, height: 820 } },
  {
    name: "phone",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  },
];
/** The provider's name, which a person reads: nothing in it says how it works. */
const PROVIDER = "Acme account";
/** Words the sign-in page never says: how someone might be named to Novi is not a visitor's to know. */
const HOW = /header|proxy|x-acme/i;
const MAY_NOT = /takes no proxy's word for who someone is.*NOVI_SIGN_IN_PROXIES/;

const port = String(await freePort());
const base = `http://localhost:${port}`;
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
/** The Novi running now. */
let novi = null;

/** Starts Novi on the data directory, believing a proxy at the addresses `listed`. */
async function start(name, listed) {
  await novi?.stop();
  novi = await startServer(dataDir, join(out, `${name}.log`), {
    NOVI_PORT: port,
    NOVI_SIGN_IN_PROXIES: listed,
  });
}

/** What each header Novi reads would say, were a visitor believed. */
const FORGED = {
  user: administrator.email,
  email: administrator.email,
  name: "Mallory",
  groups: "forged",
};
const MALLORY = /mallory|forged/i;
/** Those headers by every spelling: with dashes, with underscores, and with both. */
const FORGED_HEADERS = Object.fromEntries(
  Object.entries(FORGED).flatMap(([what, value]) =>
    [`x-acme-${what}`, `x_acme_${what}`, `x-acme_${what}`, `x_acme-${what}`].map((name) => [
      name,
      value,
    ]),
  ),
);
/** The names the proxy has taken away from what browsers sent. */
const taken = new Set();

/** `headers` without those `dropped` matches. */
const without = (headers, dropped) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.test(name)));
/** What a message says of its own connection, which is not the next one's. */
const CONNECTION = /^(connection|keep-alive|proxy-.*)$/;

/** The headers that name someone, however they are spelled. */
const NAMES = /^x[-_]acme[-_]/;

/**
 * The proxy: it takes the headers that name someone out of every request,
 * and sets them for the `person` it has signed in, if any.
 */
async function startProxy() {
  const proxy = { person: null, address: "", close: () => server.close() };
  const server = createServer((incoming, answer) => {
    const url = URL.canParse(incoming.url) ? new URL(incoming.url) : null;
    if (url?.origin !== base) {
      answer.writeHead(403).end();
      return;
    }
    for (const name of Object.keys(incoming.headers)) if (NAMES.test(name)) taken.add(name);
    const headers = without(without(incoming.headers, CONNECTION), NAMES);
    if (proxy.person) {
      headers["x-acme-user"] = proxy.person.address;
      headers["x-acme-email"] = proxy.person.address;
      headers["x-acme-name"] = proxy.person.name;
      headers["x-acme-groups"] = "analysts, staff";
    }
    // A connection for each request: one kept open would outlive the Novi it leads to.
    const onward = request(url, { method: incoming.method, headers, agent: false }, (reply) => {
      answer.writeHead(reply.statusCode, without(reply.headers, CONNECTION));
      reply.pipe(answer);
    });
    onward.on("error", () => answer.destroy());
    answer.on("close", () => onward.destroy());
    incoming.pipe(onward);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  proxy.address = `http://127.0.0.1:${server.address().port}`;
  return proxy;
}

/**
 * A page in a browser of its own, through `proxy` when given one, going on
 * with the cookies of `state`. What it should not say is kept in `errors`,
 * but for the answers `expected` matches (by address).
 */
async function open(size, { proxy, state, expected } = {}) {
  const { name, ...device } = size;
  const context = await browser.newContext({
    ...device,
    baseURL: base,
    colorScheme: theme,
    reducedMotion: "reduce",
    ...(proxy ? { proxy: { server: proxy.address }, extraHTTPHeaders: FORGED_HEADERS } : {}),
    ...(state ? { storageState: state } : {}),
  });
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) =>
      console.error(`Blocked by ${event.effectiveDirective}: ${event.blockedURI}`),
    );
    // Whether the sign-in page showed at any moment, however briefly.
    new MutationObserver(() => {
      if (document.querySelector(".auth")) window.signInShown = true;
    }).observe(document, { childList: true, subtree: true });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => errors.push(`${name}: ${error.message}`));
  page.on("console", (entry) => {
    if (!["warning", "error"].includes(entry.type())) return;
    if (expected?.test(entry.location().url)) return;
    errors.push(`${name}: ${entry.text()} (${entry.location().url})`);
  });
  return page;
}

const button = (page, name) => page.getByRole("button", { name, exact: true });
const heading = (page, name) => page.getByRole("heading", { name }).first().waitFor();
const says = (page, words) => page.getByText(words).first().waitFor();

/** A picture of the page as it is, which must fit its window, with controls the design's size. */
async function shot(
  page,
  size,
  name,
  controls = ".auth, .signin-form, .signin-trial, .signin-kinds",
) {
  await page.evaluate(() => document.fonts.ready);
  // Two frames, so what the last step changed is drawn.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  const path = join(out, `${name}-${size.name}-${theme}.png`);
  await page.screenshot({ path, animations: "disabled" });
  console.log(path);
  const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.ok(over <= 0, `${name} on a ${size.name} is ${over}px wider than its window.`);
  const small = await page.locator(controls).evaluateAll(
    (roots, least) =>
      roots
        .flatMap((root) => [
          ...root.querySelectorAll('button, a, summary, .ui-input, .ui-choice, [role="combobox"]'),
        ])
        .filter((control) => control.checkVisibility())
        .map((control) => ({ control, box: control.getBoundingClientRect() }))
        .filter(({ box }) => Math.min(box.width, box.height) < least)
        .map(
          ({ control, box }) => `${box.width} × ${box.height}: ${control.outerHTML.slice(0, 120)}`,
        ),
    size.hasTouch ? 44 : 24,
  );
  assert.deepEqual(small, [], `${name} on a ${size.name} has controls too small to press.`);
}

/** Signs in on the sign-in page with a password, as the administrator. */
async function signInWithPassword(page) {
  await page.goto("/auth/sign-in");
  await page.getByLabel("Email").fill(administrator.email);
  await page.getByLabel("Password", { exact: true }).fill(administrator.password);
  await button(page, "Sign in").click();
  await heading(page, /^Hello/);
}

const openProvider = async (page) => {
  await page.goto("/admin/sign-in");
  await page.getByRole("link", { name: PROVIDER }).click();
  await heading(page, PROVIDER);
};

/** The sign-in page, saying nothing of how a proxy names people; its words. */
async function signInPage(page) {
  await heading(page, /^Sign in to/);
  await page.getByLabel("Email").waitFor();
  const words = await page.locator("main").textContent();
  assert.doesNotMatch(words, HOW);
  return words;
}

/** 1. No proxy is listed: the form, and why it cannot be used here. */
async function unlisted(size) {
  const page = await open(size, { expected: /\/sign-in-providers(\/[^/]+\/enabled)?$/ });
  await signInWithPassword(page);
  await page.goto("/admin/sign-in/new");
  await page.getByRole("link", { name: "Proxy header" }).click();
  const header = page.getByLabel("Header with the person's name or address");
  await header.waitFor();
  // What it trusts is said beside the one setting that turns on it, and is not the form's to widen.
  await says(page, /Novi believes it from the addresses in NOVI_SIGN_IN_PROXIES alone/);
  await says(page, /The proxy must remove it from every request it receives/);
  const explained = page.locator(".signin-form :is(.ui-field__help, .ui-choice__description)");
  assert.equal(await explained.filter({ visible: true }).count(), 1);
  assert.equal(await header.inputValue(), "", "No header is filled in for anyone.");
  await shot(page, size, "01-new");
  await page.getByLabel("Name", { exact: true }).fill(PROVIDER);
  if (size === SIZES[0]) {
    // One anyone may send, as browsers and every proxy do, is refused.
    await header.fill("X-Forwarded-For");
    await button(page, "Add provider").click();
    await says(page, /X-Forwarded-For is a header requests carry for other reasons/);
    await shot(page, size, "02-refused-header");
  }
  await header.fill("X-Acme-User");
  await page.getByLabel(/^Header with their email/).fill("X-Acme-Email");
  await page.getByLabel(/^Header with their full name/).fill("X-Acme-Name");
  await page.getByLabel(/^Header with their groups/).fill("X-Acme-Groups");
  await button(page, "Check").click();
  await says(page, "Novi cannot use this provider");
  await says(page, MAY_NOT);
  await page.locator(".signin-form__result").scrollIntoViewIfNeeded();
  await shot(page, size, "03-no-proxy-listed");
  if (size === SIZES[0]) {
    await button(page, "Add provider").click();
    await heading(page, PROVIDER);
  } else {
    // Added at the other size: what is typed here is left.
    page.once("dialog", (dialog) => dialog.accept());
    await openProvider(page);
  }
  await button(page, "Turn on").click();
  await says(page, `Novi could not turn on ${PROVIDER}`);
  await shot(page, size, "04-not-turned-on");
  await button(page, "Turn on").waitFor();
  await page.context().close();
}

/** 2. Every address listed: Novi does not start, and says plainly what that would mean. */
function everyAddress() {
  for (const listed of ["0.0.0.0/0", "::/0"]) {
    const started = spawnSync(process.execPath, ["src/main.ts"], {
      cwd: SERVER,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        NOVI_DATA_DIR: dataDir,
        NOVI_PORT: port,
        NOVI_SITE_URL: base,
        NOVI_SIGN_IN_PROXIES: listed,
      },
    });
    assert.equal(started.status, 1, `Novi started with ${listed} listed.`);
    const said = `NOVI_SIGN_IN_PROXIES: "${listed}" is too many machines: each could sign in as anyone.`;
    // A line of its log, as whatever else it says.
    const { msg } = JSON.parse(started.stdout.trim().split("\n").at(-1));
    assert.ok(msg.includes(said), msg);
    console.log(msg);
  }
}

/** 3a. Listed: the administrator, through the proxy, sets who gets in and tries it. */
async function administer(size, proxy) {
  proxy.person = { address: administrator.email, name: "Ada Admin" };
  const page = await open(size, { proxy });
  await signInWithPassword(page);
  await openProvider(page);
  if (size === SIZES[0]) {
    await page.getByRole("radio", { name: `Anyone ${PROVIDER} signs in` }).click();
    await page.getByRole("switch", { name: /^People who have an account here/ }).click();
    await page.getByRole("switch", { name: /^Addresses at these domains/ }).click();
    await page.getByRole("textbox", { name: "Domains" }).fill("example.com");
    await page.keyboard.press("Enter");
    await button(page, "Save changes").click();
    await page.locator("button:disabled", { hasText: "Save changes" }).waitFor();
  }
  await button(page, "Check").click();
  await says(page, "Novi can use this provider");
  await button(page, "Try it").click();
  await says(page, /Join Ada Admin's account .* by its address, and sign them in\./);
  await says(page, `Claims from ${PROVIDER}`);
  // What the proxy says of them, whole, and nothing of what the browser sent.
  const claims = await page.getByRole("region", { name: "Try it" }).textContent();
  for (const said of ["Ada Admin", administrator.email, "analysts", "staff"]) {
    assert.ok(claims.includes(said), `The trial does not show ${said}.`);
  }
  assert.doesNotMatch(claims, MALLORY);
  await button(page, "Actions for groups").scrollIntoViewIfNeeded();
  await shot(page, size, "05-tried");
  if (size === SIZES.at(-1)) {
    await button(page, "Turn on").click();
    await button(page, "Turn off").waitFor();
    await page.evaluate(() => scrollTo(0, 0));
    await shot(page, size, "06-on");
  }
  await page.context().close();
}

/** 3b. Someone the proxy has signed in: in and out. Resolves with the cookies they leave with. */
async function arrive(size, proxy) {
  const named = (name) => ({ address: `${name}-${size.name}@example.com`.toLowerCase(), name });
  const page = await open(size, { proxy });
  // The page is left before the proxy names someone else, so no request of its own is on its way.
  const next = async (person) => {
    await page.goto("about:blank");
    proxy.person = person;
    await page.goto("/");
  };

  await next(named("Bo"));
  await heading(page, "Hello, Bo");
  assert.equal(await page.evaluate(() => window.signInShown === true), false);
  assert.equal(new URL(page.url()).pathname, "/");
  await shot(page, size, "07-arrived");
  await page.goto("/account");
  const profile = page.getByRole("region", { name: "Profile" });
  await profile.getByText(PROVIDER).waitFor();
  await profile.getByText(named("Bo").address).waitFor();
  assert.doesNotMatch(await page.locator("body").textContent(), MALLORY);
  await shot(page, size, "08-account");

  // Signing out is of Novi, in this browser, and lasts until they ask to go on.
  await button(page, "Sign out").click();
  await button(page, `Continue with ${PROVIDER}`).waitFor();
  await signInPage(page);
  await shot(page, size, "09-signed-out");
  await page.goto("/");
  await button(page, `Continue with ${PROVIDER}`).waitFor();
  await signInPage(page);
  await button(page, `Continue with ${PROVIDER}`).click();
  await heading(page, "Hello, Bo");

  // A session is its person's: a request that names another, or no one, ends it.
  await next(named("Cam"));
  await heading(page, "Hello, Cam");
  await next(null);
  await signInPage(page);
  assert.equal(await button(page, `Continue with ${PROVIDER}`).count(), 0);
  await shot(page, size, "10-no-one-named");

  await next(named("Bo"));
  await heading(page, "Hello, Bo");
  const state = await page.context().storageState();
  await page.context().close();
  return state;
}

/** 4. The proxy is not at an address listed: what it says of people counts for nothing. */
async function elsewhere(size, proxy, state) {
  proxy.person = { address: `bo-${size.name}@example.com`, name: "Bo" };
  // Someone who was signed in through it, and someone new.
  const pages = [];
  for (const cookies of [state, undefined]) {
    const page = await open(size, { proxy, state: cookies });
    await page.goto("/");
    pages.push(await signInPage(page));
    assert.equal(await button(page, `Continue with ${PROVIDER}`).count(), 0);
    assert.equal(await page.getByRole("alert").count(), 0);
    if (cookies === undefined) await shot(page, size, "11-not-believed");
    await page.context().close();
  }
  assert.equal(pages[0], pages[1]);
  // The administrator, whose own way in goes on beside it, is told why.
  const page = await open(size, { proxy });
  await signInWithPassword(page);
  await openProvider(page);
  await button(page, "Try it").click();
  await says(page, /names no one, or did not come from an address this provider believes/);
  await page.getByRole("region", { name: "Try it" }).scrollIntoViewIfNeeded();
  await shot(page, size, "12-tried-elsewhere");
  await page.context().close();
}

const proxies = [];
try {
  await start("server-none", "");
  await setUp(base, novi.token);
  for (const size of SIZES) await unlisted(size);
  await novi.stop();
  novi = null;

  everyAddress();

  for (const _ of SIZES) proxies.push(await startProxy());
  // This machine's own addresses: where the stand-in's connections come from.
  await start("server-listed", "127.0.0.1, ::1");
  for (const [index, size] of SIZES.entries()) await administer(size, proxies[index]);
  const states = [];
  for (const [index, size] of SIZES.entries()) states.push(await arrive(size, proxies[index]));

  // An address set aside for examples (RFC 5737), which is no machine's.
  await start("server-elsewhere", "192.0.2.7");
  for (const [index, size] of SIZES.entries()) await elsewhere(size, proxies[index], states[index]);

  assert.deepEqual([...taken].sort(), Object.keys(FORGED_HEADERS).sort());
  assert.deepEqual(errors, []);
} finally {
  if (errors.length > 0) console.log(errors.join("\n"));
  await browser.close();
  for (const proxy of proxies) proxy.close();
  await novi?.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
