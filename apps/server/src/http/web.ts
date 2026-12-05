import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";
import type { AppEnv } from "./router.ts";

/**
 * Serving the built web app from the same origin as the API. Files under
 * `assets/` have content hashes in their names and are cached for a year;
 * every other path that is not a file gets `index.html`, so the app's own
 * router handles it (the single-page fallback).
 */

/** Where `pnpm build` puts the web app, relative to this file. */
export const DEFAULT_WEB_DIST = fileURLToPath(new URL("../../../web/dist", import.meta.url));

/** Mounts the web app when `dist` holds a build; returns whether it did. */
export function mountWebApp(app: Hono<AppEnv>, dist: string | null): boolean {
  if (dist === null || !existsSync(join(dist, "index.html"))) return false;

  app.use("/assets/*", async (c, next) => {
    await next();
    if (c.res.status === 200) c.header("Cache-Control", "public, max-age=31536000, immutable");
  });
  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/api/")) return next();
    return serveStatic<AppEnv>({ root: dist })(c, next);
  });
  app.get("*", async (c, next) => {
    if (c.req.path.startsWith("/api/")) return next();
    c.header("Cache-Control", "no-cache");
    return serveStatic<AppEnv>({ root: dist, path: "index.html" })(c, next);
  });
  return true;
}
