import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";
import type { AppEnv } from "./router.ts";

/**
 * Serving the built web app from the same origin as the API. Files under
 * `assets/` have content hashes in their names and are cached for a year;
 * every other path that is not a file gets the page, `index.html`, so the
 * app's own router handles it (the single-page fallback).
 *
 * Each response of the page carries a style nonce of its own: the build
 * writes a placeholder (Vite's `html.cspNonce`, in a
 * `<meta property="csp-nonce">` and on the page's tags), which is replaced
 * with a fresh nonce that the content security policy then names
 * (`http/security.ts`). So the page is never stored by a cache.
 */

/** Where `pnpm build` puts the web app, relative to this file. */
export const DEFAULT_WEB_DIST = fileURLToPath(new URL("../../../web/dist", import.meta.url));

/** The placeholder the build wrote, read from the meta tag Vite adds for it. */
const NONCE_META = /<meta property="csp-nonce" nonce="([^"]+)"/;

/** 128 random bits, as base64 text: what a nonce in a policy must be. */
function makeNonce(): string {
  return randomBytes(16).toString("base64");
}

/** Mounts the web app when `dist` holds a build; returns whether it did. */
export function mountWebApp(app: Hono<AppEnv>, dist: string | null): boolean {
  if (dist === null || !existsSync(join(dist, "index.html"))) return false;

  app.use("/assets/*", async (c, next) => {
    await next();
    // A file found here has no caching of its own yet; the page, which
    // answers a missing asset, has its own and keeps it.
    if (c.res.status === 200 && !c.res.headers.has("Cache-Control"))
      c.header("Cache-Control", "public, max-age=31536000, immutable");
  });
  app.use("*", async (c, next) => {
    // The page itself is never served as a file: it needs its nonce.
    if (c.req.path.startsWith("/api/") || c.req.path.endsWith("/") || c.req.path === "/index.html")
      return next();
    return serveStatic<AppEnv>({ root: dist })(c, next);
  });
  app.get("*", async (c, next) => {
    if (c.req.path.startsWith("/api/")) return next();
    // Read on each request, so a rebuild is served without a restart.
    let page = await readFile(join(dist, "index.html"), "utf8");
    const placeholder = NONCE_META.exec(page)?.[1];
    if (placeholder !== undefined) {
      const nonce = makeNonce();
      page = page.replaceAll(`nonce="${placeholder}"`, `nonce="${nonce}"`);
      c.set("styleNonce", nonce);
    }
    c.header("Cache-Control", "no-store");
    return c.html(page);
  });
  return true;
}
