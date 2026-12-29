import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, rmSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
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
 * - events: Black Friday each year, a five-day sale at each anniversary of
 *   the shop's opening, a three-week stock-out of outdoor goods in its third
 *   year, and, among the days page views are kept for, a two-day site outage
 *   and an email campaign;
 * - missing values: cities, discounts, and review comments are sometimes empty.
 *
 * Times are UTC, written as SQLite text (`YYYY-MM-DD HH:MM:SS`).
 *
 * Writing it is a good part of what a first start costs a small machine, so
 * the image has one made ahead (`ahead.ts`), which goes on past the day the
 * image was made: a first start copies it and takes off the days that have
 * not come. So a day's rows depend on the days before it alone, counted from
 * the day the shop opened, and never on the day the sample is made: what
 * does is in `endAt`, which every sample goes through.
 */

export interface SampleDatabaseOptions {
  /** Seeds every random choice. The same seed and the same day give the same database. */
  seed?: number;
  /** Told if the writer ends unexpectedly. */
  engineEnded?: (end: EngineEnd) => void;
  /** When the database is made, in epoch milliseconds; now when absent. Only its UTC day matters. */
  now?: number;
  /** The day the shop opened, in epoch milliseconds; three years before `now` when absent. */
  opened?: number;
  /** The file of one made ahead (`makeSampleAhead`); the image's when absent, and none in the source. */
  ahead?: string;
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
/** How many days past its own a sample made ahead holds. Each takes some 50 KB of the image. */
const AHEAD_DAYS = 183;
const SEED = 7;
const MADE_AHEAD = new URL("./ahead", import.meta.url);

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

const TABLES = ["customers", "products", "orders", "order_items", "reviews", "page_views"];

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
        host.pipe.call("write", temporary, {
          seed: options.seed ?? SEED,
          now: options.now ?? Date.now(),
          opened: options.opened,
          ahead: options.ahead ?? fileURLToPath(MADE_AHEAD),
        }),
      )
      .finally(() => host.kill());
    // SQLite was told not to wait for the disk, and after a power cut the file is there or not.
    const file = await open(temporary, "r+");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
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
const BY_HOUR = HOURS.map((weight, hour) => [hour, weight] as const);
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

const BY_COUNTRY = COUNTRIES.map((entry) => [entry, entry[1]] as const);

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

/** What is particular about `day`, in a shop that opened on `start`. */
function eventsOn(day: number, start: number): DayEvents {
  const events: DayEvents = {
    orders: 1,
    pageViews: 1,
    emailViews: 1,
    promotion: 0,
    outOfStock: null,
  };
  const open = Math.round((day - start) / DAY);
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
  if (open >= 365 && open % 365 < 5) {
    events.orders = 2.8;
    events.pageViews = 2.4;
    events.emailViews = 4;
    events.promotion = 0.2;
  }
  // Outdoor goods out of stock for three weeks.
  if (open >= 795 && open <= 816) events.outOfStock = 2;
  // The last two come again, so that the days page views are kept for have
  // one of each however long after three years the sample ends.
  // The site was down for most of two days.
  if (open >= 1049 && (open - 1049) % 120 < 2) {
    events.orders = 0.12;
    events.pageViews = 0.15;
  }
  // An email campaign.
  if (open >= 1075 && (open - 1075) % 60 === 0) {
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

/** The UTC day of an instant, as its first moment. */
const dayOf = (ms: number) => Math.floor(ms / DAY) * DAY;

/** Works on the database at `path`, which nobody has yet: one cut off is thrown away whole. */
function working<T>(path: string, work: (db: DatabaseSync) => T): T {
  // Loaded here, not at the top, so that importing the package does not load
  // `node:sqlite` (and print its experimental warning) before it is needed.
  const sqlite = process.getBuiltinModule("node:sqlite");
  // Rows are written after those they name, and taken off with them.
  const db = new sqlite.DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; BEGIN");
    const result = work(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Writes the sample as it is on the day of `now`: from the one made ahead
 * at `ahead`, where that is there, holds the day, and nothing else is asked.
 */
function writeSample(
  path: string,
  {
    seed,
    now,
    opened,
    ahead,
  }: { seed: number; now: number; opened: number | undefined; ahead: string },
): Record<string, number> {
  const end = dayOf(now);
  if (seed === SEED && opened === undefined && existsSync(ahead)) {
    try {
      copyFileSync(ahead, path);
      // A copy has the rights of the file it is made of, which may be for reading alone.
      chmodSync(path, 0o600);
      const rows = working(path, (db) => {
        const start = Number(db.prepare("PRAGMA user_version").get()?.user_version) * DAY;
        const past = (end - start) / DAY - HISTORY_DAYS;
        return past >= 0 && past <= AHEAD_DAYS ? endAt(db, start, end) : null;
      });
      if (rows !== null) return rows;
    } catch {
      // One that cannot be used is not needed: the sample is written whole.
    }
    rmSync(path, { force: true });
  }
  const start = opened === undefined ? end - HISTORY_DAYS * DAY : dayOf(opened);
  return working(path, (db) => {
    writeDays(db, seed, start, end - PAGE_VIEW_DAYS * DAY, end);
    return endAt(db, start, end);
  });
}

/**
 * Writes a sample made ahead to `path`: of a shop that has been open for
 * three years on the day of `now`, with the days after it. The day it
 * opened is kept as the file's `user_version`, in days since 1970.
 */
export function writeSampleAhead(path: string, now: number): void {
  const today = dayOf(now);
  const start = today - HISTORY_DAYS * DAY;
  working(path, (db) => {
    writeDays(db, SEED, start, today - PAGE_VIEW_DAYS * DAY, today + AHEAD_DAYS * DAY);
    db.exec(`PRAGMA user_version = ${start / DAY}`);
  });
}

/**
 * Ends the history of a shop that opened on `start` with the day before
 * `end`: takes off what is later, and the page views that are too old, and
 * has the last days' orders on their way. The rows of each table after.
 */
function endAt(db: DatabaseSync, start: number, end: number): Record<string, number> {
  const today = isoDate(end);
  const views = (day: number) => ((day - start) / DAY) * VIEWS_A_DAY;
  const run = (sql: string, ...values: (string | number)[]) => db.prepare(sql).run(...values);
  run("DELETE FROM page_views WHERE id < ?", views(end - PAGE_VIEW_DAYS * DAY));
  run("DELETE FROM page_views WHERE id >= ?", views(end));
  run("DELETE FROM reviews WHERE created_at >= ?", today);
  const last = db.prepare("SELECT max(id) AS id FROM orders WHERE created_at < ?").get(today)?.id;
  run("DELETE FROM order_items WHERE order_id > ?", Number(last));
  run("DELETE FROM orders WHERE id > ?", Number(last));
  run("DELETE FROM customers WHERE signup_date >= ?", today);
  run(
    `UPDATE orders SET status = CASE
        WHEN created_at >= ? THEN CASE WHEN id * 37 % 100 < 70 THEN 'Processing' ELSE 'Shipped' END
        WHEN id * 37 % 100 < 75 THEN 'Shipped'
        WHEN id * 37 % 100 < 95 THEN 'Completed'
        ELSE 'Processing'
      END
      WHERE created_at >= ? AND status <> 'Cancelled'`,
    isoDate(end - DAY),
    isoDate(end - 6 * DAY),
  );
  db.exec("PRAGMA user_version = 0; ANALYZE");
  return Object.fromEntries(
    TABLES.map((table) => [
      table,
      Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n),
    ]),
  );
}

/**
 * Writes every day of a shop from `start`, the day it opened, to the one
 * before `end`, and its page views from `viewsFrom`.
 */
function writeDays(
  db: DatabaseSync,
  seed: number,
  start: number,
  viewsFrom: number,
  end: number,
): void {
  const random = new Random(seed);
  db.exec(SCHEMA);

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
    const [country, , cities] = random.weighted(BY_COUNTRY);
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
    const progress = (day - start) / (HISTORY_DAYS * DAY);
    const date = new Date(day);
    const events = eventsOn(day, start);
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
    const repeats = random.poisson(Math.max(0, demand * random.between(0.9, 1.1) - firsts.length));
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

    const mobileShare = 0.18 + 0.22 * progress;
    const socialShare = 0.03 + 0.05 * progress;
    const categoryWeights = CATEGORIES.map(
      (category, index) =>
        [
          index,
          category.share * monthly(category.season, day) * (events.outOfStock === index ? 0.12 : 1),
        ] as const,
    );
    const times = buyers
      .map(() => {
        const hour = random.weighted(BY_HOUR);
        return day + hour * HOUR + random.int(0, 3_599_999);
      })
      .sort((a, b) => a - b);
    buyers.forEach((customer, index) => {
      const at = times[index] ?? day;
      const id = ++orderCount;
      const outcome = random.next();
      const status = outcome < 0.05 ? "Cancelled" : outcome < 0.11 ? "Returned" : "Completed";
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
      else if (customer.plan === "Premium" && random.chance(0.9)) discount = cents(subtotal * 0.1);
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
      if (status !== "Cancelled" && random.chance(0.24)) {
        const { product } = random.pick(bought);
        const reviewedAt = at + random.int(3, 21) * DAY + random.int(0, 20) * HOUR;
        let rating = Math.min(5, Math.max(1, Math.round(random.normal(product.quality, 0.9))));
        if (status === "Returned") rating = Math.min(rating, random.pick([1, 2, 2, 3]));
        const comment = random.chance(0.7) ? random.pick(COMMENTS[rating] ?? []) : null;
        reviewsLater.push({
          day: reviewedAt,
          values: [product.id, customer.id, rating, comment, isoDateTime(reviewedAt)],
        });
      }
    });
  }

  // Reviews in the order they were written.
  reviewsLater.sort((a, b) => a.day - b.day);
  const insertReview = db.prepare(
    "INSERT INTO reviews (id, product_id, customer_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  let reviewId = 0;
  for (const review of reviewsLater) insertReview.run(++reviewId, ...review.values);

  writePageViews(db, seed, viewsFrom, end, start);
  db.exec(INDEXES);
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

/**
 * The ids each day's page views have to themselves, from the day the shop
 * opened: one for each hour, source, device, and page.
 */
const VIEWS_A_DAY = 24 * 60;

/**
 * Hourly sessions and views by page, source, and device, from `from` to
 * `end`. Each day has a random source of its own, since a sample made ahead
 * loses its first days too.
 */
function writePageViews(
  db: DatabaseSync,
  seed: number,
  from: number,
  end: number,
  start: number,
): void {
  const insert = db.prepare(
    "INSERT INTO page_views (id, viewed_at, page, source, device, views, sessions) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (let day = from; day < end; day += DAY) {
    const open = (day - start) / DAY;
    const random = new Random(seed + 1 + open);
    let id = open * VIEWS_A_DAY;
    const progress = open / HISTORY_DAYS;
    const events = eventsOn(day, start);
    const mobile = 0.5 + 0.08 * progress;
    const devices: (readonly [string, number])[] = [
      ["Mobile", mobile],
      ["Desktop", 0.93 - mobile],
      ["Tablet", 0.07],
    ];
    const daily =
      14 *
      (50 / 14) ** progress *
      monthly(MONTHS, day) *
      (WEEKDAYS[new Date(day).getUTCDay()] ?? 1) *
      events.pageViews *
      36;
    HOURS.forEach((weight, hour) => {
      const at = isoDateTime(day + hour * HOUR);
      const sessions = (daily * weight) / HOUR_TOTAL;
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
            for (let i = 0; i < visits; i++) if (random.chance(share)) reached++;
            if (reached === 0) continue;
            const views = Math.max(
              reached,
              Math.round(reached * depth * random.between(0.85, 1.15)),
            );
            insert.run(id++, at, page, source, device, views, reached);
          }
        }
      }
    });
  }
}
