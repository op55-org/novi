import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { HostLauncher } from "../host/process.ts";
import type { EngineEnd } from "../types.ts";
import { Random } from "./random.ts";
import {
  CATEGORIES,
  COMMENTS,
  COUNTRIES,
  EMAIL_DOMAINS,
  FIRST_NAMES,
  LAST_NAMES,
  PLANS,
  VARIANTS,
} from "./vocabulary.ts";

/**
 * The sample database: a small online shop selling kitchen, home, outdoor,
 * electronic, stationery, and apparel goods, with about three years of
 * history ending the day before it is made. It is what a new installation
 * shows first, so it is built to make charts with real shapes:
 *
 * - growth of about 3.5 times over the three years;
 * - weekly rhythm (Sundays busiest) and yearly seasons (a holiday peak, a
 *   January lull, outdoor goods in summer, stationery at back-to-school);
 * - events: Black Friday each year, a five-day anniversary sale about
 *   fourteen months back, a three-week stock-out of outdoor goods, a
 *   two-day site outage about six weeks back, and an email campaign three
 *   weeks back;
 * - missing values: cities, discounts, and review comments are sometimes empty.
 *
 * Times are UTC, written as SQLite text (`YYYY-MM-DD HH:MM:SS`).
 */

export interface SampleDatabaseOptions {
  /** Seeds every random choice. The same seed and the same day give the same database. */
  seed?: number;
  /** Told if the writer ends unexpectedly. */
  engineEnded?: (end: EngineEnd) => void;
  /** When the database is made, in epoch milliseconds; now when absent. Only its UTC day matters. */
  now?: number;
}

/** What `createSampleDatabase` wrote. */
export interface SampleDatabaseSummary {
  path: string;
  /** Rows per table. */
  rows: Record<string, number>;
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
const HISTORY_DAYS = 1095;
/** `page_views` is hourly, so it covers fewer days to keep the file small. */
const PAGE_VIEW_DAYS = 180;

const SCHEMA = `
CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  country TEXT NOT NULL,
  city TEXT,
  signup_date DATE NOT NULL,
  plan TEXT NOT NULL
);
CREATE TABLE products (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  price DECIMAL(10, 2) NOT NULL,
  cost DECIMAL(10, 2) NOT NULL
);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers (id),
  status TEXT NOT NULL,
  created_at DATETIME NOT NULL,
  channel TEXT NOT NULL,
  discount DECIMAL(10, 2),
  total DECIMAL(10, 2) NOT NULL
);
CREATE TABLE order_items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders (id),
  product_id INTEGER NOT NULL REFERENCES products (id),
  quantity INTEGER NOT NULL,
  unit_price DECIMAL(10, 2) NOT NULL
);
CREATE TABLE reviews (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products (id),
  customer_id INTEGER NOT NULL REFERENCES customers (id),
  rating INTEGER NOT NULL,
  comment TEXT,
  created_at DATETIME NOT NULL
);
CREATE TABLE page_views (
  id INTEGER PRIMARY KEY,
  viewed_at DATETIME NOT NULL,
  page TEXT NOT NULL,
  source TEXT NOT NULL,
  device TEXT NOT NULL,
  views INTEGER NOT NULL,
  sessions INTEGER NOT NULL
);`;

const INDEXES = `
CREATE INDEX orders_customer ON orders (customer_id);
CREATE INDEX orders_created ON orders (created_at);
CREATE INDEX order_items_order ON order_items (order_id);
CREATE INDEX order_items_product ON order_items (product_id);
CREATE INDEX reviews_product ON reviews (product_id);`;

const writer = new HostLauncher<ReturnType<typeof sampleWriter>>(
  new URL("./sample.ts", import.meta.url),
);
/**
 * How long writing the sample may take before its process counts as hanging, in milliseconds.
 * It is a second's work of a whole processor, and a container may be given a twentieth of one.
 */
const WRITE_MS = 300_000;

/** A host writes only the temporary file. Publication and cleanup belong to the parent. */
export default function sampleWriter() {
  return {
    /** Answered once the process has loaded, which has a time of its own to take. */
    ready() {},
    write: writeSample,
  };
}

/** Writes the sample database to `path`, replacing what is there. */
export async function createSampleDatabase(
  path: string,
  options: SampleDatabaseOptions = {},
): Promise<SampleDatabaseSummary> {
  await mkdir(dirname(path), { recursive: true });
  // Servers sharing a folder may write it at the same moment: each to a file of its own.
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const host = await writer.start(0, {}, (child) => child.pipe.call("ready"), {
      of: path,
      ended: options.engineEnded,
    });
    const rows = await host
      .within(
        WRITE_MS,
        host.pipe.call("write", temporary, options.seed ?? 7, options.now ?? Date.now()),
      )
      .finally(() => host.kill());
    await rename(temporary, path);
    return { path, rows };
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

const pad = (value: number) => String(value).padStart(2, "0");

function isoDate(ms: number): string {
  const date = new Date(ms);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function isoDateTime(ms: number): string {
  const date = new Date(ms);
  return `${isoDate(ms)} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

/** The day after the fourth Thursday of November of `year`. */
function blackFriday(year: number): number {
  const first = Date.UTC(year, 10, 1);
  const weekday = new Date(first).getUTCDay();
  const thursday = 1 + ((4 - weekday + 7) % 7);
  return Date.UTC(year, 10, thursday + 22);
}

/** Overall demand by month, January first, before category seasons. */
const MONTHS = [0.85, 0.88, 0.95, 0.97, 1.0, 0.95, 0.9, 0.92, 1.0, 1.05, 1.22, 1.38];
/** Demand by weekday, Sunday first. */
const WEEKDAYS = [1.12, 1.06, 1.0, 0.98, 0.96, 0.9, 0.95];
/** Orders by hour of the day (UTC). */
const HOURS = [
  0.3, 0.2, 0.15, 0.1, 0.1, 0.15, 0.3, 0.5, 0.7, 0.9, 1, 1.1, 1.25, 1.2, 1.05, 1, 1, 1.05, 1.2, 1.4,
  1.5, 1.4, 1, 0.6,
];
const HOUR_TOTAL = HOURS.reduce((sum, weight) => sum + weight, 0);

/** A month's value from `table`, eased between neighbouring months so there are no steps at month ends. */
function monthly(table: readonly number[], ms: number): number {
  const date = new Date(ms);
  const position = date.getUTCMonth() + (date.getUTCDate() - 15) / 30;
  const index = Math.floor(position);
  const fraction = position - index;
  const at = (i: number) => table[((i % 12) + 12) % 12] ?? 1;
  return at(index) * (1 - fraction) + at(index + 1) * fraction;
}

// ---------------------------------------------------------------------------
// The business
// ---------------------------------------------------------------------------

interface Product {
  id: number;
  category: number;
  price: number;
  /** How well people like it, around 4 of 5. */
  quality: number;
  popularity: number;
}

interface Customer {
  id: number;
  plan: string;
  /** How likely the customer is to come back, 0 to 1. */
  loyalty: number;
}

/** Days that are not like the others, as multipliers and discounts. */
interface DayEvents {
  orders: number;
  pageViews: number;
  emailViews: number;
  /** The share taken off orders that use the day's promotion, or 0. */
  promotion: number;
  /** A category whose sales almost stop (a stock-out), if any. */
  outOfStock: number | null;
}

function eventsOn(day: number, end: number): DayEvents {
  const events: DayEvents = {
    orders: 1,
    pageViews: 1,
    emailViews: 1,
    promotion: 0,
    outOfStock: null,
  };
  const before = Math.round((end - day) / DAY);
  const date = new Date(day);
  const friday = blackFriday(date.getUTCFullYear());
  const sinceFriday = Math.round((day - friday) / DAY);
  if (sinceFriday >= 0 && sinceFriday <= 3) {
    events.orders = [2.4, 1.7, 1.5, 2.0][sinceFriday] ?? 1;
    events.pageViews = events.orders * 0.9;
    events.promotion = 0.15;
  }
  if (date.getUTCMonth() === 11) {
    const dayOfMonth = date.getUTCDate();
    if (dayOfMonth === 24) events.orders = 0.6;
    if (dayOfMonth === 25) events.orders = 0.35;
    if (dayOfMonth === 26) events.orders = 0.7;
  }
  // The anniversary sale.
  if (before >= 426 && before <= 430) {
    events.orders = 2.8;
    events.pageViews = 2.4;
    events.emailViews = 4;
    events.promotion = 0.2;
  }
  // Outdoor goods out of stock for three weeks.
  if (before >= 279 && before <= 300) events.outOfStock = 2;
  // The site was down for most of two days.
  if (before === 45 || before === 46) {
    events.orders = 0.12;
    events.pageViews = 0.15;
  }
  // An email campaign.
  if (before === 20) {
    events.orders = 1.4;
    events.emailViews = 6;
  }
  return events;
}

function asciiOf(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ı/g, "i")
    .replace(/[^A-Za-z]/g, "")
    .toLowerCase();
}

const cents = (value: number) => Math.round(value * 100) / 100;

/** A shop price: whole, or ending in .50 or .99. */
function shopPrice(random: Random, value: number): number {
  const whole = Math.max(1, Math.floor(value));
  return whole + random.pick([0, 0.5, 0.99, 0.99]);
}

function writeSample(path: string, seed: number, now: number): Record<string, number> {
  const random = new Random(seed);
  const end = Math.floor(now / DAY) * DAY;
  const start = end - HISTORY_DAYS * DAY;
  // Loaded here, not at the top, so that importing the package does not load
  // `node:sqlite` (and print its experimental warning) before it is needed.
  const sqlite = process.getBuiltinModule("node:sqlite");
  const db = new sqlite.DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;");
    db.exec(SCHEMA);
    db.exec("BEGIN");
    const counts: Record<string, number> = {};

    // Products.
    const products: Product[] = [];
    const insertProduct = db.prepare(
      "INSERT INTO products (id, name, category, price, cost) VALUES (?, ?, ?, ?, ?)",
    );
    CATEGORIES.forEach((category, categoryIndex) => {
      for (const good of category.goods) {
        const variants = random.int(1, 3);
        const colors = random.shuffle(VARIANTS).slice(0, variants);
        const base = random.between(category.price[0], category.price[1]);
        for (const color of colors) {
          const price = shopPrice(random, base * random.between(0.95, 1.08));
          const product: Product = {
            id: products.length + 1,
            category: categoryIndex,
            price,
            quality: random.between(3.6, 4.7),
            popularity: random.next() ** 2 * 4 + 0.2,
          };
          products.push(product);
          const name = variants === 1 ? good : `${good} (${color})`;
          insertProduct.run(
            product.id,
            name,
            category.name,
            price,
            cents(price * random.between(0.35, 0.62)),
          );
        }
      }
    });
    counts.products = products.length;
    const byCategory = CATEGORIES.map((_, index) =>
      products
        .filter((product) => product.category === index)
        .map((product) => [product, product.popularity] as const),
    );

    // Customers sign up over time and place their first order a few days later.
    const insertCustomer = db.prepare(
      "INSERT INTO customers (id, name, email, country, city, signup_date, plan) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const emails = new Set<string>();
    const firstOrders = new Map<number, Customer[]>();
    const returning: Customer[] = [];
    let customerCount = 0;
    const addCustomer = (day: number) => {
      const first = random.pick(FIRST_NAMES);
      const last = random.pick(LAST_NAMES);
      const [country, , cities] = random.weighted(
        COUNTRIES.map((entry) => [entry, entry[1]] as const),
      );
      const plan = random.weighted(PLANS);
      let local = `${asciiOf(first)}.${asciiOf(last)}`;
      for (let n = 2; emails.has(local); n++) local = `${asciiOf(first)}.${asciiOf(last)}${n}`;
      emails.add(local);
      const customer: Customer = { id: ++customerCount, plan, loyalty: random.between(0.15, 1) };
      insertCustomer.run(
        customer.id,
        `${first} ${last}`,
        `${local}@${random.pick(EMAIL_DOMAINS)}`,
        country,
        random.chance(0.04) ? null : random.pick(cities),
        isoDate(day),
        plan,
      );
      if (random.chance(0.72)) {
        const delay = Math.min(30, Math.floor(-Math.log(1 - random.next()) * 4));
        const orderDay = day + delay * DAY;
        if (orderDay < end)
          firstOrders.set(orderDay, [...(firstOrders.get(orderDay) ?? []), customer]);
      }
    };

    const insertOrder = db.prepare(
      "INSERT INTO orders (id, customer_id, status, created_at, channel, discount, total) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const insertItem = db.prepare(
      "INSERT INTO order_items (id, order_id, product_id, quantity, unit_price) VALUES (?, ?, ?, ?, ?)",
    );
    const reviewsLater: { day: number; values: (string | number | null)[] }[] = [];
    let orderCount = 0;
    let itemCount = 0;
    const planWeight: Record<string, number> = { Free: 1, Plus: 2, Premium: 3.5 };

    for (let day = start; day < end; day += DAY) {
      const progress = (day - start) / (end - start);
      const date = new Date(day);
      const events = eventsOn(day, end);
      const demand =
        14 *
        (50 / 14) ** progress *
        monthly(MONTHS, day) *
        (WEEKDAYS[date.getUTCDay()] ?? 1) *
        events.orders;
      // A launch: many sign-ups in the first weeks.
      const launch = progress < 0.03 ? 6 : 1;
      const signups = random.poisson(demand * 0.33 * launch * random.between(0.85, 1.15));
      for (let i = 0; i < signups; i++) addCustomer(day);

      const firsts = firstOrders.get(day) ?? [];
      firstOrders.delete(day);
      const repeats = random.poisson(
        Math.max(0, demand * random.between(0.9, 1.1) - firsts.length),
      );
      const buyers: Customer[] = [...firsts];
      for (let i = 0; i < repeats && returning.length > 0; i++) {
        for (let attempt = 0; attempt < 8; attempt++) {
          const candidate = random.pick(returning);
          if (random.chance(((planWeight[candidate.plan] ?? 1) / 3.5) * candidate.loyalty)) {
            buyers.push(candidate);
            break;
          }
        }
      }
      returning.push(...firsts);

      const age = Math.round((end - day) / DAY);
      const mobileShare = 0.18 + 0.22 * progress;
      const socialShare = 0.03 + 0.05 * progress;
      const categoryWeights = CATEGORIES.map(
        (category, index) =>
          [
            index,
            category.share *
              monthly(category.season, day) *
              (events.outOfStock === index ? 0.12 : 1),
          ] as const,
      );
      const times = buyers
        .map(() => {
          const hour = random.weighted(HOURS.map((weight, h) => [h, weight] as const));
          return day + hour * HOUR + random.int(0, 3_599_999);
        })
        .sort((a, b) => a - b);
      buyers.forEach((customer, index) => {
        const at = times[index] ?? day;
        const id = ++orderCount;
        let status = "Completed";
        if (age <= 1) status = random.chance(0.7) ? "Processing" : "Shipped";
        else if (age <= 6)
          status = random.weighted([
            ["Shipped", 75],
            ["Completed", 20],
            ["Processing", 5],
          ]);
        const outcome = random.next();
        if (outcome < 0.05) status = "Cancelled";
        else if (outcome < 0.11 && age > 6) status = "Returned";
        const channel = random.weighted([
          ["Website", 1 - mobileShare - socialShare - 0.13],
          ["Mobile app", mobileShare],
          ["Marketplace", 0.13],
          ["Social", socialShare],
        ]);
        const lines = random.weighted([
          [1, 50],
          [2, 27],
          [3, 13],
          [4, 6],
          [5, 4],
        ]);
        const priceLevel = 0.9 + 0.1 * progress;
        let subtotal = 0;
        const bought: { product: Product; quantity: number; unitPrice: number }[] = [];
        for (let line = 0; line < lines; line++) {
          const category = random.weighted(categoryWeights);
          const product = random.weighted(byCategory[category] ?? []);
          const quantity = random.weighted([
            [1, 80],
            [2, 15],
            [3, 5],
          ]);
          const unitPrice = cents(product.price * priceLevel);
          subtotal += unitPrice * quantity;
          bought.push({ product, quantity, unitPrice });
        }
        let discount: number | null = null;
        if (events.promotion > 0 && random.chance(0.75))
          discount = cents(subtotal * events.promotion);
        else if (customer.plan === "Premium" && random.chance(0.9))
          discount = cents(subtotal * 0.1);
        else if (random.chance(0.07)) {
          discount = random.chance(0.5) ? Math.min(5, cents(subtotal)) : cents(subtotal * 0.1);
        }
        insertOrder.run(
          id,
          customer.id,
          status,
          isoDateTime(at),
          channel,
          discount,
          cents(subtotal - (discount ?? 0)),
        );
        for (const line of bought) {
          insertItem.run(++itemCount, id, line.product.id, line.quantity, line.unitPrice);
        }
        if ((status === "Completed" || status === "Returned") && random.chance(0.24)) {
          const { product } = random.pick(bought);
          const reviewedAt = at + random.int(3, 21) * DAY + random.int(0, 20) * HOUR;
          if (reviewedAt < end) {
            let rating = Math.min(5, Math.max(1, Math.round(random.normal(product.quality, 0.9))));
            if (status === "Returned") rating = Math.min(rating, random.pick([1, 2, 2, 3]));
            const comment = random.chance(0.7) ? random.pick(COMMENTS[rating] ?? []) : null;
            reviewsLater.push({
              day: reviewedAt,
              values: [product.id, customer.id, rating, comment, isoDateTime(reviewedAt)],
            });
          }
        }
      });
    }
    counts.customers = customerCount;
    counts.orders = orderCount;
    counts.order_items = itemCount;

    // Reviews in the order they were written.
    reviewsLater.sort((a, b) => a.day - b.day);
    const insertReview = db.prepare(
      "INSERT INTO reviews (id, product_id, customer_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    let reviewId = 0;
    for (const review of reviewsLater) insertReview.run(++reviewId, ...review.values);
    counts.reviews = reviewsLater.length;

    counts.page_views = writePageViews(db, random, end - PAGE_VIEW_DAYS * DAY, end, start);
    db.exec("COMMIT");
    db.exec(INDEXES);
    db.exec("ANALYZE");
    return counts;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

const SOURCES: readonly (readonly [string, number])[] = [
  ["Search", 0.4],
  ["Direct", 0.3],
  ["Social", 0.2],
  ["Email", 0.1],
];
/** Pages, the share of sessions that reach each, and views per visiting session. */
const PAGES: readonly (readonly [string, number, number])[] = [
  ["Home", 0.62, 1.2],
  ["Category", 0.48, 1.6],
  ["Product", 0.71, 2.4],
  ["Cart", 0.14, 1.3],
  ["Checkout", 0.06, 1.1],
];

/** Hourly sessions and views by page, source, and device, from `from` to `end`. */
function writePageViews(
  db: DatabaseSync,
  random: Random,
  from: number,
  end: number,
  start: number,
): number {
  const insert = db.prepare(
    "INSERT INTO page_views (id, viewed_at, page, source, device, views, sessions) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  let count = 0;
  for (let hour = from; hour < end; hour += HOUR) {
    const day = Math.floor(hour / DAY) * DAY;
    const progress = (day - start) / (end - start);
    const events = eventsOn(day, end);
    const hourOfDay = new Date(hour).getUTCHours();
    const sessions =
      14 *
      (50 / 14) ** progress *
      monthly(MONTHS, day) *
      (WEEKDAYS[new Date(day).getUTCDay()] ?? 1) *
      events.pageViews *
      ((HOURS[hourOfDay] ?? 1) / HOUR_TOTAL) *
      36;
    const mobile = 0.5 + 0.08 * progress;
    const devices: (readonly [string, number])[] = [
      ["Mobile", mobile],
      ["Desktop", 0.93 - mobile],
      ["Tablet", 0.07],
    ];
    for (const [source, sourceShare] of SOURCES) {
      const boost = source === "Email" ? events.emailViews : 1;
      for (const [device, deviceShare] of devices) {
        const visits = random.poisson(sessions * sourceShare * deviceShare * boost);
        if (visits === 0) continue;
        // Mobile visitors and social traffic reach the cart less often.
        const intent =
          (device === "Mobile" ? 0.8 : 1) *
          (source === "Social" ? 0.7 : source === "Email" ? 1.3 : 1);
        for (const [page, reach, depth] of PAGES) {
          const share = page === "Cart" || page === "Checkout" ? reach * intent : reach;
          let reached = 0;
          for (let i = 0; i < visits; i++) if (random.chance(Math.min(1, share))) reached++;
          if (reached === 0) continue;
          const views = Math.max(reached, Math.round(reached * depth * random.between(0.85, 1.15)));
          insert.run(++count, isoDateTime(hour), page, source, device, views, reached);
        }
      }
    }
  }
  return count;
}
