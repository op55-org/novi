import { DatabaseSync } from "node:sqlite";
import { call, col, lit, metadataFrom, type NativeQuery, SQLITE_FUNCTIONS } from "@novi/core";
import { outputColumns, resolve, transferChecks } from "@novi/query";
import { expect, it } from "vitest";
import { compile, sqlite } from "../src/index.ts";
import { DATASOURCE, tableQuery } from "./fixtures.ts";
import { info } from "./text-columns.ts";

const options = { reportTimeZone: "UTC", weekStart: 1 } as const;

it("checks the exact evaluation of a volatile SQL output that supplies the text key", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const [name, fn] of Object.entries(SQLITE_FUNCTIONS.scalar))
      db.function(
        name,
        { deterministic: true, directOnly: true, useBigIntArguments: true },
        fn as never,
      );
    db.exec("CREATE TABLE seed(id INTEGER); INSERT INTO seed VALUES(1)");
    let reads = 0,
      goodThrough = 0;
    db.function("tick", () => ++reads);
    db.function("threshold", () => goodThrough);
    const id = "0193a000-0000-7000-8000-000000000002";
    const native: NativeQuery = {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: DATASOURCE,
      tags: [],
      text: "SELECT CASE WHEN tick() <= threshold() THEN 'GB' ELSE CAST(x'ff' AS TEXT) END AS k FROM seed",
    };
    const metadata = {
      ...metadataFrom([], {
        [id]: {
          name: "Activity",
          columns: [
            {
              name: "k",
              displayName: "k",
              reportedName: "k",
              baseType: "string",
              kind: "raw",
              role: "dimension",
            },
          ],
        },
      }),
      keyTypes: sqlite.keyTypes,
      checkedTransfer: sqlite.nativeColumns.checkedTransfer,
    };
    const resolved = resolve(
      {
        ...tableQuery(sqlite.id, "seed", { fields: [col("k")] }),
        source: { type: "question", questionId: id },
      },
      metadata,
    );
    const { request } = compile(resolved, sqlite, {
      ...options,
      questions: { [id]: { type: "native", query: native, values: {} } },
      transferChecks: transferChecks(outputColumns(resolved), new Set(["k"]), metadata),
    });
    expect(request.text).toContain("NOVI_KEY_TEXT");
    const stmt = db.prepare(request.text);
    stmt.setReadBigInts(true);
    for (goodThrough = 0; goodThrough <= 7; goodThrough++) {
      reads = 0;
      const row = stmt.get(...(request.params as never[]));
      const value = Object.values(row ?? {})[0];
      expect.soft(value, `valid through call ${goodThrough}`).not.toBe("\uFFFD");
      if (goodThrough === 0) expect(value).toBeInstanceOf(Uint8Array);
      else expect.soft(value).toBe("GB");
      expect.soft(reads).toBe(1);
    }
  } finally {
    db.close();
  }
});

it("filters epoch readings against an indexed bound without returning unreadable storage", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY,k INTEGER);
      CREATE INDEX by_count ON items(k);
      INSERT INTO items VALUES(1,'bad'),(2,0),(3,NULL),(4,x'61'),(5,'2024-01-01T00:00:00Z'),(6,9e999);`);
    for (const temporalStorage of ["epoch-ms", "epoch-seconds"] as const) {
      const count = temporalStorage === "epoch-ms" ? 1704067200000 : 1704067200;
      db.prepare("INSERT OR REPLACE INTO items VALUES(7,?)").run(count);
      const metadata = {
        ...metadataFrom([
          {
            schema: null,
            name: "items",
            displayName: "Items",
            columns: [
              info("id", "integer", "INTEGER"),
              { ...info("k", "integer", "INTEGER"), temporalStorage },
            ],
          },
        ]),
        keyTypes: sqlite.keyTypes,
      };
      const read = (filters: ReturnType<typeof call>[]) => {
        const query = tableQuery(sqlite.id, "items", { fields: [col("id"), col("k")], filters });
        return compile(resolve(query, metadata), sqlite, options).request;
      };
      const all = read([]);
      const missing = read([call("is-null", [col("k")])]);
      const after = read([call(">", [col("k"), lit("2023-01-01T00:00:00Z", "datetime")])]);
      const rows = (q: typeof after) =>
        db
          .prepare(q.text)
          .all(...(q.params as never[]))
          .map((row) => Object.values(row));
      expect.soft(rows(after)).toEqual([[7, 1704067200000]]);
      expect
        .soft(
          rows(missing)
            .map(([id]) => id)
            .sort(),
        )
        .toEqual([1, 3, 4, 5, 6]);
      expect
        .soft(rows(all).filter(([, v]) => typeof v === "number" && Number.isFinite(v) && v > 0))
        .toEqual(rows(after));
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${after.text}`).all(...(after.params as never[]));
      expect(plan.map((r) => r.detail).join(" ")).toMatch(/SEARCH .*by_count.*k>\?/);
    }
  } finally {
    db.close();
  }
});
