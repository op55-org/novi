import { NoviError } from "@novi/core";
import type { MiddlewareHandler } from "hono";
import { secureHeaders } from "hono/secure-headers";
import type { Config } from "../config.ts";
import type { AppEnv } from "./router.ts";

/**
 * Security headers and the cross-site request check.
 *
 * The content security policy allows scripts, styles, fonts, images, and
 * workers from the site itself only, and no inline script or style, with
 * one exception for images and one for styles. Images may also come from
 * a `blob:` address, which only the page's own scripts can make: a chart
 * is saved as a PNG by drawing its SVG picture, as an image from such an
 * address, on a canvas. For styles, a page Novi serves names a nonce made
 * for that response alone (`styleNonce` in the context, set by the page's
 * handler), and the policy admits a `<style>` element only if it carries
 * it.
 * Libraries the app uses add `<style>` elements as it runs (the scroll lock
 * of dialogs and menus, a select's list, a dashboard card being dragged);
 * the app gives them the nonce. No `style` attribute is admitted: the app
 * and Herceg size and place elements through the CSSOM, which the policy
 * does not govern. Scripts take no nonce.
 */
const POLICY: readonly (readonly [string, readonly string[]])[] = [
  ["default-src", ["'self'"]],
  ["base-uri", ["'self'"]],
  ["connect-src", ["'self'"]],
  ["font-src", ["'self'"]],
  ["form-action", ["'self'"]],
  ["frame-ancestors", ["'none'"]],
  // The chart's picture is drawn from an image the page made (a `blob:` address) to save it as PNG.
  ["img-src", ["'self'", "blob:"]],
  ["object-src", ["'none'"]],
  ["script-src", ["'self'"]],
  ["script-src-attr", ["'none'"]],
  ["style-src", ["'self'"]],
  ["style-src-attr", ["'none'"]],
  ["worker-src", ["'self'"]],
];

/**
 * The content security policy of a response; a page's `styleNonce`, which
 * must be base64 text, is added to `style-src`.
 */
export function contentSecurityPolicy(styleNonce?: string, frameSites?: readonly string[]): string {
  return POLICY.map(([directive, sources]) => {
    if (directive === "frame-ancestors" && frameSites?.length)
      return `frame-ancestors ${frameSites.join(" ")}`;
    const all =
      directive === "style-src" && styleNonce ? [...sources, `'nonce-${styleNonce}'`] : sources;
    return `${directive} ${all.join(" ")}`;
  }).join("; ");
}

/** The security headers of every response, the content security policy among them. */
export function securityHeaders(config: Config): MiddlewareHandler<AppEnv> {
  const others = secureHeaders({
    strictTransportSecurity: config.site.secure ? "max-age=31536000; includeSubDomains" : false,
    xFrameOptions: "DENY",
    referrerPolicy: "same-origin",
    crossOriginEmbedderPolicy: false,
  });
  return async (c, next) => {
    await others(c, next);
    // Written after the handler, which is what makes a page's nonce.
    const sites = c.get("frameSites");
    if (c.req.path === "/public" || c.req.path.startsWith("/api/v1/public/")) {
      c.res.headers.set("X-Robots-Tag", "noindex, nofollow");
      c.res.headers.set("Referrer-Policy", "no-referrer");
      c.res.headers.set("Cache-Control", "no-store");
      if (sites?.length) c.res.headers.delete("X-Frame-Options");
    }
    c.res.headers.set("Content-Security-Policy", contentSecurityPolicy(c.get("styleNonce"), sites));
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Refuses a state-changing API request unless it carries `Origin` equal to
 * the site's own origin and `X-Novi-Request: 1`. Browsers send `Origin` on
 * every cross-site request and cannot add the custom header to one without
 * a CORS preflight, which Novi never answers. A missing or `null` origin is
 * refused: sign-in and sign-out are protected like everything else.
 */
export function crossSiteCheck(config: Config): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method)) {
      const origin = c.req.header("origin");
      if (origin === undefined || origin !== config.site.origin) {
        throw new NoviError(
          "forbidden",
          origin === undefined || origin === "null"
            ? "This request did not say which site it came from, so it was refused."
            : `This request came from ${origin}, not from ${config.site.origin}, so it was refused. If Novi is served at another address, set NOVI_SITE_URL to it.`,
        );
      }
      if (c.req.header("x-novi-request") !== "1") {
        throw new NoviError(
          "forbidden",
          "This request lacks the header X-Novi-Request: 1 that Novi's own pages send, so it was refused.",
        );
      }
    }
    await next();
  };
}
