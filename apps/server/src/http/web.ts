import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import type { BaseMap } from "@novi/core";
import type { Hono } from "hono";
import type { AppEnv } from "./router.ts";

/**
 * Serving the built web app from the same origin as the API. Files under
 * `assets/` have content hashes in their names and are cached for a year;
 * the build's other files are served by their exact names, each in the
 * compressed form the build left beside it (`.br`, `.gz`) where the
 * browser takes it (`apps/web/precompress.ts`); every other path gets the
 * page, `index.html`, so the app's own router handles it
 * (the single-page fallback), but for paths that are never pages
 * (`NOT_PAGES`), which answer what their routes say or a plain `404`: a
 * client following discovery under `/.well-known/`, or calling under the
 * agents' endpoint, never reads the app's page.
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
      .filter(
        (entry) => entry.isFile() && entry.name !== "index.html" && entry.name !== "public.html",
      )
      .map((entry) => entry.name),
  );
}

/**
 * Paths no page is at: the API, the agents' endpoint and what is under it,
 * and the well-known locations of discovery (RFC 8615), which answer what
 * a route there says, or `404`.
 */
const NOT_PAGES = /^\/(api|mcp|\.well-known)(\/|$)/;

/** Whether a path is one the page may answer. */
export const isPagePath = (path: string): boolean => !NOT_PAGES.test(path);

/** What a page's document and headers take from the installation's settings, read for each page. */
export interface PageSettings {
  /** The sites that may frame a visitor's page. */
  frameSites: () => Promise<string[]>;
  /** The street map's source, or null when none is set up or the settings cannot be read yet. */
  baseMap: () => Promise<BaseMap | null>;
}

/** Mounts the web app when `dist` holds a build; returns whether it did. */
export function mountWebApp(
  app: Hono<AppEnv>,
  dist: string | null,
  { frameSites, baseMap }: PageSettings,
): boolean {
  if (dist === null || !existsSync(join(dist, "index.html"))) return false;
  const files = serveStatic<AppEnv>({ root: dist, precompressed: true });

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
    if (!isPagePath(c.req.path)) return next();
    // Read on each request, so a rebuild is served without a restart.
    const visitor = c.req.path === "/public";
    let page = await readFile(join(dist, visitor ? "public.html" : "index.html"), "utf8");
    if (visitor) c.set("frameSites", await frameSites());
    if (NONCE_META.test(page)) {
      const nonce = makeNonce();
      page = page.replace(NONCE_META, `<meta name="novi-style-nonce" nonce="${nonce}"`);
      c.set("styleNonce", nonce);
    }
    // A page keeps its policy until reloaded. Read the source once for both,
    // so a second server or a concurrent edit cannot give it a different one.
    // A visitor's page draws no street map: it is given no source, and its
    // image policy admits no tile origin.
    const map = visitor ? null : await baseMap();
    if (map) {
      c.set("baseMap", map);
      const encoded = encodeURIComponent(JSON.stringify(map));
      page = page.replace("</head>", `<meta name="novi-base-map" content="${encoded}"></head>`);
    }
    c.header("Cache-Control", "no-store");
    return c.html(page);
  });
  return true;
}
