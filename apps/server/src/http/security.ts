import { NoviError } from "@novi/core";
import type { MiddlewareHandler } from "hono";
import { secureHeaders } from "hono/secure-headers";
import type { Config } from "../config.ts";
import type { AppEnv } from "./router.ts";

/**
 * Security headers and the cross-site request check.
 *
 * The content security policy allows scripts and styles from the site
 * itself only. Herceg sets a few inline `style` attributes, which
 * `style-src-attr 'unsafe-inline'` allows; inline scripts stay forbidden.
 */
export function securityHeaders(config: Config): MiddlewareHandler<AppEnv> {
  return secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'", "data:"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      imgSrc: ["'self'", "data:", "blob:"],
      objectSrc: ["'none'"],
      scriptSrc: ["'self'"],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'"],
      styleSrcAttr: ["'unsafe-inline'"],
      workerSrc: ["'self'", "blob:"],
    },
    strictTransportSecurity: config.site.secure ? "max-age=31536000; includeSubDomains" : false,
    xFrameOptions: "DENY",
    referrerPolicy: "same-origin",
    crossOriginEmbedderPolicy: false,
  });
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
