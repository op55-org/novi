import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  collect,
  createSampleDatabase,
  type EngineEnd,
  type IntrospectedTable,
  sqliteDriver,
} from "../src/index.ts";
import makeSampleAhead from "../src/sample/ahead.ts";
import { contextFor } from "./support/languages.ts";
import { TEST_RUN } from "./support/run-id.ts";

const base = mkdtempSync(join(tmpdir(), "novi-sample-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 5, 15, 30);
const TABLES = ["customers", "products", "orders", "order_items", "reviews", "page_views"];

/** A digest of every row of every table, in id order. */
function digest(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  const hash = createHash("sha256");
  for (const table of TABLES) {
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY id`).all())
      hash.update(JSON.stringify(row));
  }
  db.close();
  return hash.digest("hex");
}

/** How many rows of each table one database has and another has not. */
function missing(path: string, other: string): Record<string, unknown> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.prepare("ATTACH ? AS other").run(other);
    return Object.fromEntries(
      TABLES.map((table) => {
        const rows = `SELECT * FROM main.${table} EXCEPT SELECT * FROM other.${table}`;
        return [table, db.prepare(`SELECT count(*) AS n FROM (${rows})`).get()?.n];
      }),
    );
  } finally {
    db.close();
  }
}

describe("createSampleDatabase", () => {
  const path = join(base, "sample.db");
  let summary: Awaited<ReturnType<typeof createSampleDatabase>>;

  it("writes a small business's three years, compactly", async () => {
    summary = await createSampleDatabase(path, { now: NOW });
    expect(statSync(path).size).toBeLessThan(30_000_000);
    expect(summary.rows.orders).toBeGreaterThan(20_000);
    expect(summary.rows.customers).toBeGreaterThan(5_000);
    expect(summary.rows.order_items).toBeGreaterThan(summary.rows.orders ?? 0);
    expect(summary.rows.products).toBeGreaterThan(50);
    expect(summary.rows.reviews).toBeGreaterThan(1_000);
    expect(summary.rows.page_views).toBeGreaterThan(10_000);
  });

  it("gives the same database for the same seed, and another for another", async () => {
    const again = join(base, "again.db");
    const other = join(base, "other.db");
    await Promise.all([
      createSampleDatabase(again, { now: NOW }),
      createSampleDatabase(other, { now: NOW, seed: 8 }),
    ]);
    expect(digest(again)).toBe(digest(path));
    expect(digest(other)).not.toBe(digest(path));
  });

  it("is, from one made ahead, what is made on the day itself, while that one lasts", async () => {
    const ahead = join(base, "ahead.db");
    await makeSampleAhead(ahead, NOW);
    chmodSync(ahead, 0o444);
    const opened = NOW - 1095 * DAY;
    for (const { days, same } of [
      { days: 0, same: { opened } },
      { days: 40, same: { opened } },
      { days: 183, same: { opened } },
      // It does not hold these: a shop that opened three years before is made.
      { days: 184, same: {} },
      { days: -1, same: {} },
    ]) {
      const now = NOW + days * DAY;
      const [cut, made] = [join(base, `cut${days}.db`), join(base, `made${days}.db`)];
      const [fromAhead, whole] = await Promise.all([
        createSampleDatabase(cut, { now, ahead }),
        createSampleDatabase(made, { now, ...same }),
      ]);
      expect(fromAhead.rows, `${days} days on`).toEqual(whole.rows);
      expect(Object.values(missing(cut, made)), `${days} days on`).toEqual(TABLES.map(() => 0));
    }
  });

  it("is made whole where the one made ahead cannot be used", async () => {
    const ahead = join(base, "damaged.db");
    writeFileSync(ahead, "cut short");
    const [cut, made] = [join(base, "instead.db"), join(base, "whole.db")];
    const [instead, whole] = await Promise.all([
      createSampleDatabase(cut, { now: NOW, ahead }),
      createSampleDatabase(made, { now: NOW }),
    ]);
    expect(instead.rows).toEqual(whole.rows);
  });

  it("keeps its foreign keys", () => {
    const db = new DatabaseSync(path, { readOnly: true });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const orphans = db
      .prepare(
        "SELECT (SELECT count(*) FROM orders WHERE customer_id NOT IN (SELECT id FROM customers)) + (SELECT count(*) FROM order_items WHERE order_id NOT IN (SELECT id FROM orders)) AS n",
      )
      .get();
    expect(orphans?.n).toBe(0);
    db.close();
  });

  it("ends the day before it is made and spans about three years", () => {
    const db = new DatabaseSync(path, { readOnly: true });
    const span = db
      .prepare("SELECT min(created_at) AS first, max(created_at) AS last FROM orders")
      .get();
    expect(String(span?.last) < "2026-12-05").toBe(true);
    expect(String(span?.last) >= "2026-12-04").toBe(true);
    expect(String(span?.first) < "2023-12-10").toBe(true);
    const signedUpLate = db
      .prepare(
        "SELECT count(*) AS n FROM orders o JOIN customers c ON c.id = o.customer_id WHERE c.signup_date > substr(o.created_at, 1, 10)",
      )
      .get();
    expect(signedUpLate?.n).toBe(0);
    db.close();
  });

  it("has shapes worth charting: growth, a holiday peak, and missing values", () => {
    const db = new DatabaseSync(path, { readOnly: true });
    const count = (sql: string) => Number(db.prepare(sql).get()?.n);
    const firstYear = count("SELECT count(*) AS n FROM orders WHERE created_at < '2024-12-01'");
    const lastYear = count("SELECT count(*) AS n FROM orders WHERE created_at >= '2025-12-01'");
    expect(lastYear / firstYear).toBeGreaterThan(1.8);
    const november = count("SELECT count(*) AS n FROM orders WHERE created_at LIKE '2025-11%'");
    const january = count("SELECT count(*) AS n FROM orders WHERE created_at LIKE '2026-01%'");
    expect(november).toBeGreaterThan(january);
    expect(count("SELECT count(*) AS n FROM customers WHERE city IS NULL")).toBeGreaterThan(0);
    expect(count("SELECT count(*) AS n FROM orders WHERE discount IS NULL")).toBeGreaterThan(0);
    expect(count("SELECT count(*) AS n FROM reviews WHERE comment IS NULL")).toBeGreaterThan(0);
    expect(count("SELECT count(DISTINCT status) AS n FROM orders")).toBe(5);
    expect(count("SELECT count(*) AS n FROM customers WHERE name LIKE 'Customer%'")).toBe(0);
    expect(count("SELECT count(*) AS n FROM customers WHERE email NOT LIKE '%@example.%'")).toBe(0);
    db.close();
  });

  it("reads through the SQLite driver with its keys and row counts", async () => {
    const connection = await sqliteDriver().connect(
      { path },
      contextFor("sqlite", { fileRoots: [base] }),
    );
    try {
      const tables: IntrospectedTable[] = [];
      for await (const page of connection.introspect()) tables.push(...page);
      expect(tables.map((table) => table.name).sort()).toEqual([...TABLES].sort());
      const items = tables.find((table) => table.name === "order_items");
      expect(items?.foreignKeys.map((key) => [key.column, key.references.table])).toEqual(
        expect.arrayContaining([
          ["order_id", "orders"],
          ["product_id", "products"],
        ]),
      );
      expect(items?.rowEstimate).toBe(summary.rows.order_items);
      const created = tables
        .find((table) => table.name === "orders")
        ?.columns.find((column) => column.name === "created_at");
      expect(created).toMatchObject({ baseType: "datetime", temporalStorage: "iso-text" });
      const handle = await connection.run(
        {
          kind: "sql",
          text: "SELECT category, sum(quantity * unit_price) AS revenue FROM order_items JOIN products ON products.id = product_id GROUP BY category ORDER BY revenue DESC",
          params: [],
        },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
      );
      const result = await collect(handle, {
        maxRows: 100,
        maxBytes: 1_000_000,
        timeZone: "UTC",
        sourceTimeZone: "UTC",
      });
      expect(result.rowCount).toBe(6);
    } finally {
      await connection.close();
    }
  });

  it("keeps the published sample and removes the temporary file if the writer dies", async () => {
    const existing = join(base, "published.db");
    writeFileSync(existing, "published");
    const requests = channel("novi.engine.request");
    const kill = (event: unknown) => {
      const call = event as { entry: string; pid: number; method: string };
      if (call.entry.endsWith("/sample/sample.ts") && call.method === "write")
        process.kill(call.pid, "SIGKILL");
    };
    requests.subscribe(kill);
    try {
      await expect(createSampleDatabase(existing, { seed: 91, now: NOW })).rejects.toMatchObject({
        code: "query-failed",
        message: expect.stringContaining("engine was restarted"),
      });
      expect(readFileSync(existing, "utf8")).toBe("published");
      expect(readdirSync(base).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      requests.unsubscribe(kill);
    }
  });

  it("gives a slow machine minutes to write it, and ends a process that hangs", async () => {
    const requests = channel("novi.engine.request");
    const ends: EngineEnd[] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    /** Makes one whose process stands still from the moment it is asked to write. */
    const held = async () => {
      const writing = new Promise<number>((resolve) => {
        const hold = (event: unknown) => {
          const { pid, method } = event as { pid: number; method: string };
          if (method !== "write") return;
          requests.unsubscribe(hold);
          process.kill(pid, "SIGSTOP");
          resolve(pid);
        };
        requests.subscribe(hold);
      });
      const made = createSampleDatabase(join(base, "slow.db"), {
        now: NOW,
        engineEnded: (end) => ends.push(end),
      });
      return { made, pid: await writing };
    };
    try {
      const slow = await held();
      vi.advanceTimersByTime(120_000);
      process.kill(slow.pid, "SIGCONT");
      expect((await slow.made).rows.products).toBeGreaterThan(0);

      const hanging = await held();
      vi.advanceTimersByTime(300_000);
      await expect(hanging.made).rejects.toMatchObject({ code: "query-failed" });
      expect(ends).toMatchObject([{ cause: "unresponsive" }]);
    } finally {
      vi.useRealTimers();
    }
  });
});
