import type { BaseType, SemanticType } from "@novi/core";
import { typeFamily } from "@novi/core";

/**
 * What sync says about a column it has not seen before: a name people can
 * read, and what the column probably means. Administrators can change both;
 * sync never overwrites their edits.
 */

/** Words written in capitals whatever the column's own case. */
const ACRONYMS = new Set([
  "api",
  "csv",
  "gps",
  "html",
  "http",
  "https",
  "id",
  "ids",
  "ip",
  "iso",
  "json",
  "kpi",
  "mrr",
  "arr",
  "pdf",
  "roi",
  "sku",
  "sla",
  "sql",
  "ssn",
  "uid",
  "url",
  "urls",
  "utc",
  "utm",
  "uuid",
  "vat",
  "xml",
]);

/**
 * The words of a database name: split at `_`, `-`, `.`, spaces, and case
 * changes (`customerID` is `customer` and `ID`; `HTTPStatus` is `HTTP` and
 * `Status`). A name in capitals only (`ORDER_DATE`) is read as lower case.
 */
export function words(name: string): string[] {
  const text = /[a-z]/.test(name) ? name : name.toLowerCase();
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_.\-/]+/)
    .filter((word) => word !== "");
}

/**
 * A display name for a table or column: `created_at` is "Created at",
 * `customerID` is "Customer ID", `order_items` is "Order items".
 */
export function humanize(name: string): string {
  const parts = words(name).map((word) => {
    const lower = word.toLowerCase();
    if (ACRONYMS.has(lower))
      return lower === "ids" ? "IDs" : lower === "urls" ? "URLs" : lower.toUpperCase();
    // Capitals kept from the name itself (HTTP in HTTPStatus) stay as they are.
    if (word.length > 1 && word === word.toUpperCase() && /[A-Z]/.test(word)) return word;
    return lower;
  });
  if (parts.length === 0) return name;
  const [first, ...rest] = parts as [string, ...string[]];
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(" ");
}

export interface InferenceInput {
  name: string;
  baseType: BaseType;
  primaryKey: boolean;
  /** Whether the database declares a foreign key on it. */
  foreignKey: boolean;
}

const has = (list: readonly string[], word: string | undefined) =>
  word !== undefined && list.includes(word);

const CURRENCY = [
  "price",
  "total",
  "amount",
  "cost",
  "revenue",
  "subtotal",
  "tax",
  "fee",
  "fees",
  "discount",
  "balance",
  "salary",
  "income",
  "payment",
  "spend",
  "sales",
  "profit",
  "budget",
];
const CREATED = ["created", "creation", "inserted"];
const UPDATED = ["updated", "modified", "changed"];

/**
 * The semantic type a column's name and type suggest, or null. Keys come
 * from the database's own keys; the rest from words of the name that mean
 * the same thing in most schemas.
 */
export function inferSemanticType(column: InferenceInput): SemanticType | null {
  if (column.primaryKey) return "key";
  if (column.foreignKey) return "foreign-key";
  const parts = words(column.name).map((word) => word.toLowerCase());
  const joined = parts.join("_");
  const last = parts.at(-1);
  const family = typeFamily(column.baseType);
  if (joined === "id") return "key";

  if (family === "temporal") {
    if (parts.some((word) => CREATED.includes(word)) || joined === "date_created")
      return "created-at";
    if (parts.some((word) => UPDATED.includes(word)) || joined === "last_modified")
      return "updated-at";
    if (joined === "dob" || parts.includes("birth") || parts.includes("birthday"))
      return "birth-date";
    return null;
  }

  if (family === "number") {
    if (has(["latitude", "lat"], last)) return "latitude";
    if (has(["longitude", "lng", "lon", "long"], last)) return "longitude";
    if (has(["percent", "pct", "percentage"], last)) return "percentage";
    if (has(["quantity", "qty"], last)) return "quantity";
    if (has(["score", "rating"], last)) return "score";
    if (has(["duration", "elapsed"], last)) return "duration";
    if (has(["zip", "zipcode", "postcode"], last) || joined.endsWith("postal_code"))
      return "postal-code";
    if (has(["count", "id", "number", "rate", "ratio"], last)) return null;
    if (parts.some((word) => CURRENCY.includes(word))) return "currency";
    return null;
  }

  if (family === "string") {
    if (parts.includes("email") || joined === "e_mail") return "email";
    const image = parts.some((word) =>
      ["avatar", "image", "photo", "picture", "thumbnail", "logo", "icon"].includes(word),
    );
    if (image && (has(["url", "link", "src", "href"], last) || parts.length === 1))
      return "image-url";
    if (has(["url", "link", "website", "homepage", "href"], last)) return "url";
    if (has(["country"], last) || joined === "country_code") return "country";
    if (has(["state", "province", "region"], last)) return "region";
    if (has(["city", "town"], last)) return "city";
    if (has(["zip", "zipcode", "postcode"], last) || joined.endsWith("postal_code"))
      return "postal-code";
    if (has(["name", "username"], last)) return "name";
    if (has(["title"], last)) return "title";
    if (has(["description"], last)) return "description";
    if (has(["category", "status", "type", "kind", "segment", "tier"], last)) return "category";
  }
  return null;
}
