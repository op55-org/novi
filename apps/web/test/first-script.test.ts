import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { authRoutes } from "@novi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { call, endRequests, isUnreachable } from "../src/api/index.ts";

/**
 * The page's first script asks who is signed in while the app's code is on
 * its way, and the app's first request for it takes that answer: one
 * request, sent as the app would send it.
 */

const STATUS = { setupRequired: false, signedIn: false, siteName: "Novi", methods: [] };
const answer = (siteName: string) =>
  new Response(JSON.stringify({ ...STATUS, siteName }), {
    headers: { "Content-Type": "application/json" },
  });

/** Runs `public/first.js` as the page does, over `fetch`. */
async function firstScript(): Promise<void> {
  const text = await readFile(join(import.meta.dirname, "../public/first.js"), "utf8");
  new Function(text)();
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.noviStatus = undefined;
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
});

describe("the page's first script", () => {
  it("asks who is signed in as the app does, and the app does not ask again", async () => {
    const sent = vi.fn<typeof fetch>(async () => answer("Early"));
    vi.stubGlobal("fetch", sent);
    await firstScript();
    expect(await call(authRoutes.status)).toMatchObject({ siteName: "Early" });
    expect(sent).toHaveBeenCalledTimes(1);

    // Only the first request is that one's: the next is sent, and is the same request.
    sent.mockImplementation(async () => answer("Later"));
    expect(await call(authRoutes.status)).toMatchObject({ siteName: "Later" });
    expect(sent).toHaveBeenCalledTimes(2);
    const [early, own] = sent.mock.calls;
    expect(early?.[0]).toBe(own?.[0]);
    expect(own?.[1]).toMatchObject({ ...early?.[1], method: "GET" });
  });

  it("leaves a request that failed to the app, which says so and can ask again", async () => {
    const sent = vi.fn<typeof fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", sent);
    await firstScript();
    const error = await call(authRoutes.status).catch((caught: unknown) => caught);
    expect(isUnreachable(error)).toBe(true);
    sent.mockImplementation(async () => answer("Novi"));
    expect(await call(authRoutes.status)).toMatchObject({ siteName: "Novi" });
  });

  it("is not answered for once the session it asked in has ended", async () => {
    const sent = vi.fn<typeof fetch>(async () => answer("Before"));
    vi.stubGlobal("fetch", sent);
    await firstScript();
    endRequests();
    sent.mockImplementation(async () => answer("After"));
    expect(await call(authRoutes.status)).toMatchObject({ siteName: "After" });
  });

  it("applies the theme chosen, and none for the system's", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer("Novi")),
    );
    await firstScript();
    expect(document.documentElement.dataset.theme).toBeUndefined();
    window.localStorage.setItem("novi.theme", "dark");
    await firstScript();
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});
