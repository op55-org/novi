import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";
import type { AppEnv } from "./router.ts";

/**
 * Serving the built web app from the same origin as the API. Files under
 * `assets/` have content hashes in their names and are cached for a year;
 * the build's other files are served by their exact names; every other
 * path gets the page, `index.html`, so the app's own router handles it
 * (the single-page fallback).
 *
 * Each response of the page carries a style nonce of its own: the page
 * holds a placeholder in `<meta name="novi-style-nonce">`, its only nonce,
 * which is replaced with a fresh nonce that the content security policy
 * then names in `style-src` alone (`http/security.ts`). So the page is
 * never stored by a cache, and never served as a file: under any spelling
 * of its name (a file system may ignore case), it is the page with its
 * nonce.
 */

/** Where `pnpm build` puts the web app, relative to this file. */
export const DEFAULT_WEB_DIST = fileURLToPath(new URL("../../../web/dist", import.meta.url));

/** The page's meta tag for the style nonce, with the placeholder the build left in it. */
const NONCE_META = /<meta name="novi-style-nonce" nonce="([^"]*)"/;

/** 128 random bits, as base64 text: what a nonce in a policy must be. */
function makeNonce(): string {
  return randomBytes(16).toString("base64");
}

/**
 * The files at the top of the build that are served as they are, by name:
 * every file there but the page. Read on each request, as the page is.
 */
async function topFiles(dist: string): Promise<Set<string>> {
  const entries = await readdir(dist, { withFileTypes: true });
  return new Set(
    entries
      .filter((entry) => entry.isFile() && entry.name !== "index.html")
      .map((entry) => entry.name),
  );
}

/** Mounts the web app when `dist` holds a build; returns whether it did. */
export function mountWebApp(app: Hono<AppEnv>, dist: string | null): boolean {
  if (dist === null || !existsSync(join(dist, "index.html"))) return false;
  const files = serveStatic<AppEnv>({ root: dist });

  app.use("/assets/*", async (c, next) => {
    await next();
    // A file found here has no caching of its own yet; the page, which
    // answers a missing asset, has its own and keeps it.
    if (c.res.status === 200 && !c.res.headers.has("Cache-Control"))
      c.header("Cache-Control", "public, max-age=31536000, immutable");
  });
  app.use("*", async (c, next) => {
    const path = c.req.path;
    if (path.startsWith("/assets/")) return files(c, next);
    // A file at the top by its exact name; the page is none of them.
    const name = path.slice(1);
    if (!name.includes("/") && (await topFiles(dist)).has(name)) return files(c, next);
    return next();
  });
  app.get("*", async (c, next) => {
    if (c.req.path.startsWith("/api/")) return next();
    // Read on each request, so a rebuild is served without a restart.
    let page = await readFile(join(dist, "index.html"), "utf8");
    if (NONCE_META.test(page)) {
      const nonce = makeNonce();
      page = page.replace(NONCE_META, `<meta name="novi-style-nonce" nonce="${nonce}"`);
      c.set("styleNonce", nonce);
    }
    c.header("Cache-Control", "no-store");
    return c.html(page);
  });
  return true;
}
