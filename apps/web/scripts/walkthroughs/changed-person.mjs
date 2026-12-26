// Two tabs of one browser. One has asked who is signed in and waits for the
// app's code, as on a slow network; in the other the person signs out and
// someone else signs in. The first opens as whoever is signed in now, and
// shows nothing of whoever was.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const base = option("--base");
const out = option("--out");
mkdirSync(out, { recursive: true });

const ada = {
  email: process.env.NOVI_SCREENSHOT_EMAIL,
  password: process.env.NOVI_SCREENSHOT_PASSWORD,
};
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
try {
  const send = async (context, path, data) => {
    const response = await context.request.post(`${base}/api/v1/${path}`, {
      data,
      headers: { Origin: base, "X-Novi-Request": "1" },
    });
    assert.ok(response.ok(), `${path} returned ${response.status()}`);
    return response.json();
  };
  const bo = { email: `bo-${randomUUID()}@example.test`, password: randomUUID() };
  const inviting = await browser.newContext();
  await send(inviting, "auth/sign-in", ada);
  const invited = await send(inviting, "users", { email: bo.email, name: "Bo Second" });
  await inviting.close();
  const joining = await browser.newContext();
  await send(joining, "auth/link/complete", {
    token: invited.invitation.url.split("#token=")[1],
    password: bo.password,
  });
  await joining.close();

  for (const viewport of [
    { width: 1280, height: 820 },
    { width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({
      baseURL: base,
      viewport,
      hasTouch: viewport.width === 390,
      colorScheme: option("--themes"),
      reducedMotion: "reduce",
    });
    await send(context, "auth/sign-in", ada);
    const open = async () => {
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      page.on("pageerror", (error) => errors.push(error.message));
      return page;
    };
    const waiting = await open();
    const other = await open();

    let release;
    const released = new Promise((resolve) => {
      release = resolve;
    });
    await waiting.route("**/assets/*.js", async (route) => {
      await released;
      await route.continue();
    });
    try {
      await waiting.goto("/account", { waitUntil: "commit" });
      // What the page asked before the app's code is here. Read from a copy: the answer itself is
      // left for the app, and until it is read the browser does not say it has all come.
      await waiting.waitForFunction(() => window.noviStatus !== undefined);
      const early = await waiting.evaluate(async () => (await window.noviStatus).clone().json());
      assert.equal(early.me.user.email, ada.email);

      await other.goto("/account");
      await other.getByText(ada.email).first().waitFor();
      await other.getByRole("button", { name: "Sign out", exact: true }).click();
      await other.getByRole("textbox", { name: "Email" }).fill(bo.email);
      await other.locator('input[type="password"]').fill(bo.password);
      await other.getByRole("button", { name: "Sign in", exact: true }).click();
      await other.waitForURL(`${base}/`);
    } finally {
      release();
    }

    await waiting.locator(".account__facts").getByText(bo.email).waitFor();
    assert.equal(await waiting.getByText(ada.email).count(), 0);
    await waiting.screenshot({ path: join(out, `${viewport.width}-opened.png`) });
    console.log(`${viewport.width}: the tab that waited opened as the person signed in since.`);
    await context.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
