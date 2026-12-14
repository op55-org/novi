import { z } from "zod";
import { placeNameSchema } from "./common.ts";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** The link and each expanded template must be absolute, without credentials. */
function address(text: string): URL | null {
  if (/[\s\p{Cc}\\]/u.test(text) || !/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(text)) return null;
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/**
 * The origins of one template. URL accepts punctuation in hosts that has
 * meaning in a policy, even through percent escapes. Check the parsed host
 * too, and give the policy only literal origins, never any of the path.
 */
function origins(template: string, labels: readonly string[]): string[] | "ipv6" | null {
  if (labels.length > 8 || template.length > 2048) return null;
  const match = /^https?:\/\/([^/?#]+)([^#]*)$/i.exec(template);
  if (!match) return null;
  const [, host = "", path = ""] = match;
  const split = host.startsWith("{s}.");
  if (/[{}]/.test(split ? host.slice(4) : host)) return null;
  if (/[{}]/.test(path.replace(/\{[zxyr]\}/g, ""))) return null;
  if (!["{z}", "{x}", "{y}"].every((token) => path.includes(token))) return null;

  const result = [];
  for (const label of split ? labels : [""]) {
    const url = address(template.replace("{s}", label));
    if (!url || url.hostname.length > 253 || url.port === "0") return null;
    const name = url.hostname;
    // CSP host sources cannot represent an IPv6 literal, even a loopback address.
    if (name.startsWith("[")) return "ipv6";
    if (!name.split(".").every((part) => LABEL.test(part))) return null;
    if (url.protocol === "http:" && name !== "localhost" && !/^127\.\d+\.\d+\.\d+$/.test(name))
      return null;
    result.push(url.origin);
  }
  return result;
}

const source = z.strictObject({
  version: z.literal(1),
  tiles: z.string().max(2048),
  darkTiles: z.string().max(2048).optional(),
  attribution: z.strictObject({
    text: placeNameSchema("The credit"),
    url: z
      .string()
      .max(2048)
      .refine(
        (text) => address(text) !== null,
        "Give the credit's link starting with https:// or http://.",
      ),
  }),
  tileSize: z.union([z.literal(256), z.literal(512)]).optional(),
  maxZoom: z.number().int().min(0).max(30).optional(),
  subdomains: z
    .array(z.string().regex(LABEL, "Give each subdomain as one name, such as a or b."))
    .min(1)
    .max(8)
    .optional(),
  crossOrigin: z.literal("anonymous").nullable().optional(),
  // No choice sends the page's path or query to another site.
  referrerPolicy: z
    .enum([
      "no-referrer",
      "same-origin",
      "origin",
      "strict-origin",
      "origin-when-cross-origin",
      "strict-origin-when-cross-origin",
    ])
    .optional(),
});

/** A public tile service and its credit. Only the operator may open a loopback port to HTTP. */
export const baseMapSchema = source.superRefine((map, context) => {
  const split = map.tiles.includes("{s}") || map.darkTiles?.includes("{s}") === true;
  if (split !== (map.subdomains !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["subdomains"],
      message: split
        ? "List the subdomains to use for {s}."
        : "Remove the subdomains or start the host with {s}.",
    });
  }
  for (const key of ["tiles", "darkTiles"] as const) {
    const text = map[key];
    if (text === undefined) continue;
    const expanded = origins(text, map.subdomains ?? ["a"]);
    if (!Array.isArray(expanded)) {
      context.addIssue({
        code: "custom",
        path: [key],
        message:
          expanded === "ipv6"
            ? "Use a host name instead of an IPv6 address for map tiles."
            : "Give an https:// tile address with {z}, {x} and {y} in its path or query. Only {s}. may start the host.",
      });
    }
  }
});

/** The instance's base map, as every viewer receives it. */
export type BaseMap = z.infer<typeof baseMapSchema>;

/** The exact origins needed for both themes. A malformed source admits none. */
export function tileOrigins(map: BaseMap): string[] {
  const result = new Set<string>();
  for (const text of [map.tiles, map.darkTiles]) {
    if (text === undefined) continue;
    const expanded = origins(text, map.subdomains ?? []);
    if (!Array.isArray(expanded) || !expanded.length) return [];
    for (const origin of expanded) result.add(origin);
  }
  return [...result];
}

/**
 * Check each address of a parsed map against the origins Novi serves.
 * The server also checks its operator's HTTP exceptions. The browser
 * knows its own origin, including aliases unknown to the server.
 */
export function tileAddressIssues(
  map: BaseMap,
  sites: readonly URL[],
  loopback?: readonly { host: string; port: number }[],
): { field: "tiles" | "darkTiles"; message: string }[] {
  const issues = [];
  for (const field of ["tiles", "darkTiles"] as const) {
    const text = map[field];
    if (text === undefined) continue;
    const expanded = origins(text, map.subdomains ?? []);
    if (!Array.isArray(expanded) || !expanded.length) {
      issues.push({ field, message: "Give a valid tile address." });
      continue;
    }
    for (const origin of expanded) {
      const url = new URL(origin);
      // Anonymous CORS still sends same-origin cookies. Without CORS a
      // host-only session cookie travels across ports and schemes too.
      if (sites.some((site) => site.origin === origin)) {
        issues.push({
          field,
          message: "Serve tiles under another host name, or use another port with CORS turned on.",
        });
        break;
      }
      if (
        map.crossOrigin === null &&
        sites.some((site) => site.hostname.replace(/\.$/, "") === url.hostname)
      ) {
        issues.push({
          field,
          message:
            "Turn on CORS at the tile service and check Request tiles with CORS, or serve tiles under a different host name from Novi.",
        });
        break;
      }
      if (
        loopback &&
        url.protocol === "http:" &&
        !loopback.some(({ host, port }) => host === url.hostname && port === Number(url.port || 80))
      ) {
        issues.push({
          field,
          message:
            "Use HTTPS for tiles. A local HTTP test needs the host and port in NOVI_BASE_MAP_LOOPBACK_HTTP.",
        });
        break;
      }
    }
  }
  return issues;
}
