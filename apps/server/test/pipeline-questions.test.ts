import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BATCH_BYTES, EngineInterrupted, EngineRestarted } from "@novi/connectors";
import {
  call,
  col,
  datasourceRoutes,
  type Query,
  questionRoutes,
  resultRows,
  runRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as reads from "../src/content/reads.ts";
import { queueSync } from "../src/datasources/sync.ts";
import { questions } from "../src/db/schema.ts";
import {
  buildSampleWorld,
  rawRequest,
  runError,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";

/**
 * Saved questions as runs see them: the columns a question built on another
 * reads, and which runs may store them.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
});
afterAll(() => world?.stop());

const save = async (name: string, query: Query) =>
  (
    await world.clients.analyst.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;
const get = (id: string) => world.clients.analyst.ok(questionRoutes.get, { params: { id } });
const update = async (id: string, query: Query) => {
  const current = await get(id);
  return world.clients.analyst.ok(questionRoutes.update, {
    params: { id },
    body: { revision: current.revision, query },
  });
};
const run = (id: string, parameters?: Record<string, string>) =>
  runResult(world.clients.analyst, runRoutes.question, {
    params: { id },
    body: parameters === undefined ? {} : { parameters },
  });

describe("a question built on SQL", () => {
  it("retires duplicate column names learned while the edit is being prepared", async () => {
    const id = await save("Two amounts", world.native("SELECT 10 AS amount, 20 AS amount"));
    // A run can teach the current revision its columns between the editor's
    // first read and the write transaction, without changing that revision.
    const prepare = reads.questionReads;
    let learned: string[] = [];
    const during = vi.spyOn(reads, "questionReads").mockImplementationOnce(async (...args) => {
      learned = (await run(id)).columns.map((column) => column.name);
      return prepare(...args);
    });
    try {
      await update(id, world.native("SELECT 20 AS amount, 10 AS amount"));
    } finally {
      during.mockRestore();
    }
    expect(learned).toHaveLength(2);
    expect((await get(id)).resultColumns).toEqual([]);
    const next = await run(id);
    expect(next.columns).toHaveLength(2);
    for (const column of next.columns) expect(learned).not.toContain(column.name);
  });

  it("reads the columns of the SQL as it is now, never of an earlier revision", async () => {
    const sql = await save("Money", world.native("SELECT 10 AS revenue, 20 AS cost"));
    // Not run yet: its columns are not known, so nothing can be built on it.
    expect((await get(sql)).resultColumns).toEqual([]);
    await run(sql);
    const built = await save("Revenue", {
      ...world.table("orders"),
      source: { type: "question", questionId: sql },
      stages: [{ fields: [col("revenue")] }],
    });
    expect(resultRows(await run(built))).toEqual([{ revenue: 10 }]);

    // The SQL changes: the columns it had belong to the old SQL.
    await update(sql, world.native("SELECT 20 AS cost, 10 AS revenue"));
    expect((await get(sql)).resultColumns).toEqual([]);
    const refused = await runError(world.clients.analyst, runRoutes.question, {
      params: { id: built },
      body: {},
    });
    expect(refused).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/has not been run since its SQL changed\. Run it/),
      details: { questionId: sql },
    });
    await run(sql);
    expect(resultRows(await run(built))).toEqual([{ revenue: 10 }]);
  });

  it("says which variable of the SQL needs a default, though it ran with a value for it", async () => {
    const text = "SELECT status, total FROM orders WHERE status = {{state}}";
    const variable = {
      name: "state",
      displayName: "Order state",
      kind: "value",
      type: "text",
    } as const;
    const sql = await save("Of a state", world.native(text, [{ ...variable, default: "Shipped" }]));
    await run(sql);
    const built = await save("States", {
      ...world.table("orders"),
      source: { type: "question", questionId: sql },
      stages: [{ fields: [col("status")] }],
    });
    await update(sql, world.native(text, [variable]));
    await run(sql, { state: "Shipped" });
    const refused = async () =>
      runError(world.clients.analyst, runRoutes.question, { params: { id: built }, body: {} });
    expect(await refused()).toMatchObject({
      code: "invalid-query",
      message:
        "This is built on “Of a state”, whose variable “Order state” needs a default. Give it one and run it, then try again: its columns are read once it has run with that.",
      details: { questionId: sql, columnsUnknown: true },
    });
    // With one, what is missing is the run.
    await update(sql, world.native(text, [{ ...variable, default: "Completed" }]));
    expect((await refused()).message).toMatch(/has not been run since its SQL changed/);
    await run(sql);
    expect(resultRows(await run(built))[0]).toEqual({ status: "Completed" });
  });

  it("stores columns only from a run of the saved SQL without values for its tags", async () => {
    const sql = await save(
      "Orders of a status",
      world.native("SELECT id, status FROM orders [[WHERE status = {{status}}]] LIMIT 3", [
        { name: "status", kind: "value", type: "text" },
      ]),
    );
    await run(sql, { status: "Shipped" });
    expect((await get(sql)).resultColumns).toEqual([]);
    // Nor from the same SQL sent as a query of the client's.
    const question = await get(sql);
    await runResult(world.clients.analyst, runRoutes.adHoc, { body: { query: question.query } });
    expect((await get(sql)).resultColumns).toEqual([]);
    await run(sql);
    expect((await get(sql)).resultColumns.map((column) => column.name)).toEqual(["id", "status"]);
  });

  it("remembers the names the driver gave before making blank and repeated names unique", async () => {
    const id = await save(
      "Labels",
      world.native('SELECT 1 AS x, 2 AS x, 3 AS x_2, 4 AS "   ", 5 AS ""'),
    );
    await run(id);
    const columns = (await get(id)).resultColumns;
    expect(columns.map((c) => c.reportedName)).toEqual(["x", "x", "x_2", "   ", ""]);
    const names = columns.map((c) => c.name);
    expect(names[2]).toBe("x_2");
    expect(names).not.toContain("x");
    expect(new Set(names).size).toBe(5);
    expect((await run(id)).columns.map((c) => c.name)).toEqual(names);
  });

  it("takes no columns from a client", async () => {
    const sql = await save("Claimed", world.native("SELECT 1 AS one"));
    const current = await get(sql);
    const claimed = [
      { name: "two", displayName: "Two", baseType: "integer", kind: "raw", role: "measure" },
    ];
    const updated = await world.clients.analyst.call(questionRoutes.update, {
      params: { id: sql },
      body: { revision: current.revision, resultColumns: claimed } as never,
    });
    expect(updated.status).toBe(400);
    const created = await world.clients.analyst.call(questionRoutes.create, {
      body: {
        name: "Claimed too",
        collectionId: world.ids.shared,
        query: world.native("SELECT 1 AS one"),
        resultColumns: claimed,
      } as never,
    });
    expect(created.status).toBe(400);
    expect((await get(sql)).resultColumns).toEqual([]);
  });
});

describe("a view changed under saved SQL", () => {
  const on = (questionId: string) => ({ type: "question" as const, questionId });
  const replace = (select: string) => {
    const writer = new DatabaseSync(world.samplePath);
    try {
      writer.exec(`DROP VIEW IF EXISTS activity; CREATE VIEW activity AS ${select}`);
    } finally {
      writer.close();
    }
  };
  // SQLite reports no database type for a literal. The joins below
  // need a declared key, including when the view reorders its columns.
  beforeAll(() => {
    const writer = new DatabaseSync(world.samplePath);
    try {
      writer.exec(
        "CREATE TABLE counts (orders INTEGER, returns INTEGER); INSERT INTO counts VALUES (100,8),(200,12)",
      );
    } finally {
      writer.close();
    }
  });
  const original = "SELECT 100 AS orders, 8 AS returns UNION ALL SELECT 200, 12";
  const moved = "SELECT 8 AS returns, 100 AS orders UNION ALL SELECT 12, 200";
  const total = (id: string) =>
    save("Total orders", {
      ...world.table("orders"),
      source: on(id),
      stages: [
        {
          aggregations: [
            { name: "total", displayName: "Total orders", expr: call("sum", [col("orders")]) },
          ],
        },
      ],
    });
  const ask = (id: string) => ({ params: { id }, body: { fresh: true } });

  it("answers 300 before anyone reruns the SQL and diagnoses only a missing used name", async () => {
    replace(original);
    const sql = await save("Sales activity", world.native("SELECT * FROM activity"));
    await run(sql);
    const built = await total(sql);
    const further = await save("Orders again", {
      ...world.table("orders"),
      source: on(built),
      stages: [{ fields: [col("total")] }],
    });
    const lease = await world.server.services.connections.lease(world.ids.source);
    const statements = vi.spyOn(lease.connection, "run");
    try {
      replace(moved);
      for (const id of [built, further]) {
        const result = await runResult(world.clients.viewer, runRoutes.question, ask(id));
        expect(resultRows(result)).toEqual([{ total: 300 }]);
        expect(result.columns[0]?.displayName).toBe("Total orders");
      }
      expect(statements).toHaveBeenCalledTimes(6);
      expect((await get(sql)).resultColumns.map((column) => column.reportedName)).toEqual([
        "orders",
        "returns",
      ]);
      replace("SELECT 300 AS orders");
      expect(
        resultRows(await runResult(world.clients.viewer, runRoutes.question, ask(built))),
      ).toEqual([{ total: 300 }]);
      expect(statements).toHaveBeenCalledTimes(9);

      replace("SELECT 20 AS returns, 300 AS purchases");
      const missing = await runError(world.clients.viewer, runRoutes.question, ask(further));
      expect(missing).toEqual({
        code: "invalid-query",
        message: expect.stringMatching(/Sales activity.*no longer returns.*orders.*Run .*again/),
        details: { questionId: sql },
      });
      expect(statements).toHaveBeenCalledTimes(10);
      expect(statements.mock.calls[9]?.[0].text).toMatch(/LIMIT 0$/);
    } finally {
      statements.mockRestore();
      lease.release();
    }
  });

  it("refuses a changed duplicate order before reading any values, even through tags and a limit", async () => {
    replace(original);
    const sql = await save(
      "Repeated orders",
      world.native(
        "SELECT *, orders AS orders FROM (SELECT * FROM activity LIMIT 2) WHERE orders > {{min}} /* LIMIT */ LIMIT {{n}} -- LIMIT",
        [
          { name: "min", kind: "value", type: "number", default: 0 },
          { name: "n", kind: "value", type: "number", default: 2 },
        ],
      ),
    );
    await run(sql);
    const second = (await get(sql)).resultColumns[2]?.name ?? "";
    const built = await save("Second orders", {
      ...world.table("orders"),
      source: on(sql),
      stages: [{ fields: [col(second)] }],
    });
    const lease = await world.server.services.connections.lease(world.ids.source);
    const statements = vi.spyOn(lease.connection, "run");
    try {
      expect(resultRows(await run(built))).toEqual([{ [second]: 100 }, { [second]: 200 }]);
      expect(statements).toHaveBeenCalledTimes(3);
      expect(statements.mock.calls[0]?.[0]).toMatchObject({
        text: expect.stringMatching(/LIMIT 2.*LIMIT 0$/s),
        params: [0],
      });
      replace(moved);
      expect(await runError(world.clients.viewer, runRoutes.question, ask(built))).toMatchObject({
        code: "invalid-query",
        message: expect.stringMatching(/Repeated orders.*no longer match.*Run .*again/),
      });
      expect(statements).toHaveBeenCalledTimes(4);
      expect(statements.mock.calls[3]?.[0].text).toMatch(/LIMIT 0$/);
    } finally {
      statements.mockRestore();
      lease.release();
    }
  });

  it("refuses a join on SQL outputs with inferred values but no reported storage type", async () => {
    const id = await save("Untyped orders", world.native("SELECT 100 AS orders"));
    await run(id);
    const query: Query = {
      ...world.table("orders"),
      source: on(id),
      stages: [
        {
          joins: [
            {
              alias: "other",
              source: on(id),
              strategy: "inner",
              on: call("=", [col("orders"), col("orders", { join: "other" })]),
            },
          ],
        },
      ],
    };
    const error = await runError(world.clients.analyst, runRoutes.adHoc, { body: { query } });
    expect(error.message).toMatch(/cannot be matched exactly.*custom column/);
  });

  it("checks a self-join once and keeps an empty name distinct from its generated label", async () => {
    replace("SELECT orders, returns FROM counts");
    const id = await save(
      "No label",
      world.native('SELECT orders AS "", returns AS column_1 FROM activity'),
    );
    await run(id);
    const blank = (await get(id)).resultColumns[0]?.name ?? "";
    const joined = await save("Joined by orders", {
      ...world.table("orders"),
      source: on(id),
      stages: [
        {
          joins: [
            {
              alias: "other",
              source: on(id),
              strategy: "inner",
              on: call("=", [col(blank), col(blank, { join: "other" })]),
            },
          ],
          fields: [col(blank), col("column_1", { join: "other" })],
          orderBy: [{ by: col(blank), direction: "asc" }],
        },
      ],
    });
    const lease = await world.server.services.connections.lease(world.ids.source);
    const statements = vi.spyOn(lease.connection, "run");
    try {
      expect(resultRows(await run(joined))).toEqual([
        { [blank]: 100, other__column_1: 8 },
        { [blank]: 200, other__column_1: 12 },
      ]);
      expect(statements).toHaveBeenCalledTimes(3);
      expect(statements.mock.calls[0]?.[0].text).toMatch(/LIMIT 0$/);
    } finally {
      statements.mockRestore();
      lease.release();
    }
  });

  it("does not let a blank name take a removed column's name after reruns", async () => {
    replace("SELECT 1 AS rid, 300 AS column_2");
    const id = await save(
      "Missing label",
      world.native('SELECT a.*, b.* FROM activity a CROSS JOIN (SELECT 10 AS "") b'),
    );
    await run(id);
    const report = await save("Codes", {
      ...world.table("orders"),
      source: on(id),
      stages: [{ fields: [col("column_2")] }],
    });
    expect((await run(report)).data).toEqual([[300]]);
    replace("SELECT 1 AS rid");
    for (let i = 0; i < 2; i++) {
      await runResult(world.clients.analyst, runRoutes.question, ask(id));
      expect((await get(id)).resultColumns.map((c) => c.name)).not.toContain("column_2");
      expect(await runError(world.clients.viewer, runRoutes.question, ask(report))).toMatchObject({
        code: "invalid-query",
        details: { questionId: id },
        message: expect.stringMatching(/Missing label.*column_2.*Run .*again/),
      });
    }
  });
  it("keeps an existing pair of checked duplicate places and retires both on a change", async () => {
    replace("SELECT 10 AS id, 300 AS amount");
    const id = await save("Two ids", world.native("SELECT *, 20 AS id FROM activity"));
    const first = await run(id);
    const resultColumns = first.columns.map(({ encoding: _, ...column }, i) => ({
      ...column,
      name: ["id", "amount", "id_2"][i] ?? "",
    }));
    await world.server.services.db
      .update(questions)
      .set({ resultColumns })
      .where(eq(questions.id, id));
    const report = await save("Both", {
      ...world.table("orders"),
      source: on(id),
      stages: [{ fields: [col("id"), col("id_2")] }],
    });
    await runResult(world.clients.analyst, runRoutes.question, ask(id));
    expect((await run(report)).data).toEqual([[10], [20]]);
    replace("SELECT 300 AS amount");
    await runResult(world.clients.analyst, runRoutes.question, ask(id));
    replace("SELECT 300 AS amount, 55 AS id_2");
    await runResult(world.clients.analyst, runRoutes.question, ask(id));
    expect((await get(id)).resultColumns.map((c) => c.name)).not.toContain("id_2");
    expect(await runError(world.clients.viewer, runRoutes.question, ask(report))).toMatchObject({
      code: "invalid-query",
      details: { questionId: id },
    });
  });
  it("checks a stored question without reported names until the SQL runs again", async () => {
    replace(original);
    const sql = await save("Legacy activity", world.native("SELECT * FROM activity"));
    await run(sql);
    const resultColumns = (await get(sql)).resultColumns.map(
      ({ reportedName: _, ...column }) => column,
    );
    await world.server.services.db
      .update(questions)
      .set({ resultColumns })
      .where(eq(questions.id, sql));
    const built = await total(sql);
    expect(resultRows(await run(built))).toEqual([{ total: 300 }]);
    replace(moved);
    expect(await runError(world.clients.viewer, runRoutes.question, ask(built))).toMatchObject({
      code: "invalid-query",
      details: { questionId: sql },
    });
    replace("SELECT 20 AS returns");
    expect(await runError(world.clients.viewer, runRoutes.question, ask(built))).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/Legacy activity.*no longer returns.*orders.*Run .*again/),
    });
    replace(moved);
    await runResult(world.clients.analyst, runRoutes.question, ask(sql));
    expect((await get(sql)).resultColumns.map((column) => column.reportedName)).toEqual([
      "returns",
      "orders",
    ]);
    replace(original);
    expect(
      resultRows(await runResult(world.clients.viewer, runRoutes.question, ask(built))),
    ).toEqual([{ total: 300 }]);
  });

  it("uses both SQL questions' join keys and only their requested values", async () => {
    replace("SELECT orders, returns FROM counts");
    const left = await save("Sales", world.native("SELECT * FROM activity"));
    const right = await save("Lookup", world.native("SELECT * FROM activity WHERE orders = 200"));
    await run(left);
    await run(right);
    const joined = await save("Joined", {
      ...world.table("orders"),
      source: on(left),
      stages: [
        {
          joins: [
            {
              alias: "lookup",
              source: on(right),
              strategy: "inner",
              on: call("=", [col("orders"), col("orders", { join: "lookup" })]),
            },
          ],
          fields: [col("orders"), col("returns", { join: "lookup" })],
        },
      ],
    });
    replace("SELECT returns, orders FROM counts");
    expect(resultRows(await run(joined))).toEqual([{ orders: 200, lookup__returns: 12 }]);
    // A literal loses its declared key type. Keep that failure separate
    // from dropping the other question's selected column.
    replace("SELECT 200 AS orders, 12 AS returns");
    expect(await runError(world.clients.viewer, runRoutes.question, ask(joined))).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/Sales.*orders.*unknown type/),
      details: { questionId: left },
    });
    replace("SELECT orders FROM counts WHERE orders = 200");
    expect(await runError(world.clients.viewer, runRoutes.question, ask(joined))).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/Lookup.*returns/),
      details: { questionId: right },
    });
  });

  it("refreshes a remembered type only on a run of the SQL question itself", async () => {
    replace("SELECT 300 AS orders");
    const sql = await save("Typed orders", world.native("SELECT * FROM activity"));
    await run(sql);
    const built = await total(sql);
    replace("SELECT '300' AS orders");
    expect(await runError(world.clients.viewer, runRoutes.question, ask(built))).toEqual({
      code: "invalid-query",
      details: { questionId: sql },
      message: expect.stringMatching(
        /Typed orders.*orders.*now text.*was a whole number.*Run .*again/,
      ),
    });
    expect((await get(sql)).resultColumns[0]?.baseType).toBe("integer");
    await runResult(world.clients.analyst, runRoutes.question, ask(sql));
    expect((await get(sql)).resultColumns[0]?.baseType).toBe("string");
  });

  describe("whole numbers on screen and in both file formats", () => {
    const read = async (id: string) => {
      const { revision } = await get(id);
      const events = await runEvents(world.clients.viewer, runRoutes.question, ask(id));
      const result = events.find((event) => event.type === "result")?.result;
      const error = events.find((event) => event.type === "error")?.error;
      const file = async (format: "csv" | "jsonl") => {
        const response = await rawRequest(
          world.server,
          world.clients.viewer,
          runRoutes.downloadQuestion,
          {
            params: { id },
            body: { revision, format },
          },
        );
        return [response.status, await response.text()];
      };
      return {
        rows: result && resultRows(result),
        error,
        csv: await file("csv"),
        jsonl: await file("jsonl"),
      };
    };
    const build = async (sql = "SELECT orders FROM activity") => {
      const id = await save("Charges", world.native(sql));
      await runResult(world.clients.viewer, runRoutes.question, ask(id));
      const line = await save("Line", {
        ...world.table("orders"),
        source: on(id),
        stages: [{ fields: [col("orders")] }],
      });
      return { id, line, sum: await total(id) };
    };
    const refuse = async (id: string, code = "invalid-query") => {
      const actual = await read(id);
      expect.soft(actual.rows).toBeUndefined();
      expect.soft(actual.error?.code).toBe(code);
      for (const response of [actual.csv, actual.jsonl]) {
        expect.soft(response[0]).toBe(422);
        expect.soft(response[1]).toContain(`"code":"${code}"`);
      }
    };

    it("keeps the largest signed integer exact and refuses an overflowing sum", async () => {
      const max = "9223372036854775807";
      replace(`SELECT ${max} AS orders`);
      const { id, line, sum } = await build();
      for (const question of [id, line, sum]) {
        const label = question === sum ? "Total orders" : "orders";
        expect(await read(question)).toEqual({
          rows: [{ [question === sum ? "total" : "orders"]: max }],
          error: undefined,
          csv: [200, `${label}\r\n${max}\r\n`],
          jsonl: [200, `{"${label}":${max}}\n`],
        });
      }
      replace(`SELECT 120 AS orders UNION ALL SELECT ${max}`);
      await refuse(sum, "query-failed");
    });

    it.each([
      ["9007199254740991.0", "2.0", "9007199254740993"],
      ["9223372036854775807", "-1.0", "9223372036854775806"],
    ])("adds whole values %s and %s without rounding the total", async (a, b, expected) => {
      const { sum } = await build(`SELECT ${a} AS orders UNION ALL SELECT ${b}`);
      expect(await read(sum)).toEqual({
        rows: [{ total: expected }],
        error: undefined,
        csv: [200, `Total orders\r\n${expected}\r\n`],
        jsonl: [200, `{"Total orders":${expected}}\n`],
      });
    });

    it.each([
      [1, "0.5"],
      [2000, "0.5"],
      [2001, "0.5"],
      [5, "'n/a'"],
      [2001, "'n/a'"],
    ] as const)("reads row %i holding %s the same on screen and in a file", async (at, literal) => {
      const limits = world.server.services.pipeline.limits;
      const saved = limits.maxResultBytes;
      try {
        for (const cut of [false, true]) {
          const count = cut ? 6 : 2001;
          const row = Math.min(at, count);
          const mixed = literal !== "0.5";
          const value = mixed ? literal.slice(1, -1) : 0.5;
          const { id, sum } = await build("SELECT 1 AS orders");
          const sql = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${count})
            SELECT CASE WHEN i=${row} THEN ${literal} ELSE 1 END AS orders FROM n
            ${cut ? "UNION ALL SELECT 1" : ""}`;
          await update(id, world.native(sql));
          limits.maxResultBytes = cut ? (mixed ? 27 : 44) : saved;
          const page = await runResult(world.clients.viewer, runRoutes.question, ask(id));
          limits.maxResultBytes = saved;
          expect(page.truncated).toBe(cut);
          expect(page.columns[0]?.baseType).toBe(mixed ? "unknown" : "float");
          const values = Array.from({ length: count }, (_, i) => (i + 1 === row ? value : 1));
          expect(resultRows(page)).toEqual(values.map((v) => ({ orders: mixed ? String(v) : v })));
          // The files and the aggregate read the entire input, including rows past a page cut.
          const all = [...values.map(String), ...(cut ? ["1"] : [])];
          if (mixed) await refuse(sum);
          else {
            const expected = all.length - 0.5;
            expect(await read(sum)).toEqual({
              rows: [{ total: expected }],
              error: undefined,
              csv: [200, `Total orders\r\n${expected}\r\n`],
              jsonl: [200, `{"Total orders":${expected}}\n`],
            });
          }
          const actual = await read(id);
          expect(actual.csv).toEqual([200, `orders\r\n${all.join("\r\n")}\r\n`]);
          expect(actual.jsonl).toEqual([
            200,
            all
              .map((v, i) => `{"orders":${mixed && i + 1 === row ? JSON.stringify(v) : v}}\n`)
              .join(""),
          ]);
        }
      } finally {
        limits.maxResultBytes = saved;
      }
    });

    it("reads a fraction beyond a batch filled by the first row alone", async () => {
      const sql = `SELECT 1 AS orders, printf('%${BATCH_BYTES}s', 'x') AS note UNION ALL SELECT 0.5, 'end'`;
      const { id, sum } = await build(sql);
      const result = await read(id);
      const pad = "x".padStart(BATCH_BYTES);
      expect(result.rows).toEqual([
        { orders: 1, note: pad },
        { orders: 0.5, note: "end" },
      ]);
      expect(result.csv).toEqual([200, `orders,note\r\n1,${pad}\r\n0.5,end\r\n`]);
      expect(result.jsonl).toEqual([
        200,
        `{"orders":1,"note":"${pad}"}\n{"orders":0.5,"note":"end"}\n`,
      ]);
      expect(await read(sum)).toEqual({
        rows: [{ total: 1.5 }],
        error: undefined,
        csv: [200, "Total orders\r\n1.5\r\n"],
        jsonl: [200, '{"Total orders":1.5}\n'],
      });
    });

    it.each(["9223372036854775808", "'0008'"])(
      "refuses %s in a whole-number column before reading or adding it",
      async (value) => {
        const db = new DatabaseSync(world.samplePath);
        try {
          db.exec(
            "CREATE TABLE charges (rid INTEGER, orders INTEGER, extra); INSERT INTO charges VALUES (1,120,NULL),(2,180,180)",
          );
          // A compound SELECT keeps the first column's declared type.
          // A view around it can lose that declaration.
          const compound = value.startsWith("'");
          const { id, line, sum } = await build(
            compound
              ? "SELECT orders FROM charges WHERE rid=1 UNION ALL SELECT extra AS orders FROM charges WHERE rid=2"
              : "SELECT orders FROM charges",
          );
          expect((await read(sum)).rows).toEqual([{ total: 300 }]);
          if (compound) db.exec(`UPDATE charges SET extra=${value} WHERE rid=2`);
          else {
            db.exec(`UPDATE charges SET orders=${value} WHERE rid=2`);
            expect(
              db.prepare("SELECT typeof(orders) AS kind FROM charges WHERE rid=2").get()?.kind,
            ).toBe("real");
          }
          for (const question of [id, line, sum]) await refuse(question);
        } finally {
          db.exec("DROP TABLE IF EXISTS charges");
          db.close();
        }
      },
    );
  });

  it("refuses text in a declared numeric SQL column before a sum can count its leading digits", async () => {
    const db = new DatabaseSync(world.samplePath);
    try {
      db.exec(`CREATE TABLE quantities (whole INTEGER, approx REAL, price DECIMAL);
        INSERT INTO quantities VALUES (120, 120, 120), (180, 180, 180)`);
      for (const field of ["whole", "approx", "price"]) {
        const id = await save(
          "Quantities",
          world.native(`SELECT ${field} AS orders FROM quantities`),
        );
        await run(id);
        const report = await total(id);
        expect(Number(resultRows(await run(report))[0]?.total)).toBe(300);
        const update = db.prepare(`UPDATE quantities SET ${field} = ? WHERE rowid = 2`);
        update.run(180.5);
        if (field === "whole") {
          expect(
            await runError(world.clients.viewer, runRoutes.question, ask(report)),
          ).toMatchObject({
            code: "invalid-query",
            message: expect.stringMatching(/orders.*now a floating-point number/),
          });
        } else {
          const exact = await runResult(world.clients.viewer, runRoutes.question, ask(report));
          expect(Number(resultRows(exact)[0]?.total)).toBe(300.5);
        }
        update.run("7 units");
        expect(await runError(world.clients.viewer, runRoutes.question, ask(report))).toMatchObject(
          {
            code: "invalid-query",
            message: expect.stringMatching(/Quantities.*orders.*now text/),
            details: { questionId: id },
          },
        );
        const response = await rawRequest(
          world.server,
          world.clients.viewer,
          runRoutes.downloadQuestion,
          {
            params: { id: report },
            body: { revision: 1, format: "csv" },
          },
        );
        expect.soft(response.status, field).toBe(422);
        expect
          .soft(await response.text(), field)
          .toMatch(/invalid-query.*Quantities.*orders.*now text/);
      }
    } finally {
      db.exec("DROP TABLE IF EXISTS quantities");
      db.close();
    }
  });

  it("checks a saved type beyond the first batch until the SQL itself runs again", async () => {
    replace("SELECT 120 AS orders");
    const sql = await save("Mixed orders", world.native("SELECT * FROM activity"));
    await run(sql);
    const built = await total(sql);
    replace(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2001) SELECT CASE WHEN i=2001 THEN '0008' ELSE i END AS orders FROM n",
    );
    expect(await runError(world.clients.viewer, runRoutes.question, ask(built))).toEqual({
      code: "invalid-query",
      details: { questionId: sql },
      message: expect.stringMatching(/Mixed orders.*orders.*now text.*whole number/),
    });
    const current = await runResult(world.clients.viewer, runRoutes.question, ask(sql));
    expect(current.columns[0]?.baseType).toBe("unknown");
    expect(resultRows(current).at(-1)).toEqual({ orders: "0008" });
  });
  it("replays each checked batch once, in order, with the exact values", async () => {
    const sql = await save(
      "Series",
      world.native(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<3000) SELECT i AS orders FROM n",
      ),
    );
    await run(sql);
    const id = await save("Rows", {
      ...world.table("orders"),
      source: on(sql),
      stages: [{ fields: [col("orders")], orderBy: [{ by: col("orders"), direction: "asc" }] }],
    });
    const revision = (await get(id)).revision;
    const response = await rawRequest(
      world.server,
      world.clients.viewer,
      runRoutes.downloadQuestion,
      { params: { id }, body: { revision, format: "jsonl" } },
    );
    expect(response.status).toBe(200);
    expect(
      (await response.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(Array.from({ length: 3000 }, (_, i) => ({ orders: i + 1 })));
  });

  it("withholds a download until its SQL columns are checked again", async () => {
    replace(original);
    const sql = await save("File source", world.native("SELECT * FROM activity"));
    await run(sql);
    const id = await total(sql);
    const revision = (await get(id)).revision;
    const file = () =>
      rawRequest(world.server, world.clients.viewer, runRoutes.downloadQuestion, {
        params: { id },
        body: { revision, format: "csv" },
      });
    expect(await (await file()).text()).toContain("300");
    const lease = await world.server.services.connections.lease(world.ids.source);
    let calls = 0;
    const real = lease.connection.run.bind(lease.connection);
    const spy = vi.spyOn(lease.connection, "run").mockImplementation(async (req, opts) => {
      if (++calls === 2) replace(moved);
      return real(req, opts);
    });
    try {
      const response = await file();
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        error: {
          code: "invalid-query",
          details: { questionId: sql },
          message: expect.stringMatching(/File source.*changed while/),
        },
      });
    } finally {
      spy.mockRestore();
      lease.release();
    }
  });

  it.each([
    ["interruption", new EngineInterrupted()],
    ["restart", new EngineRestarted()],
  ] as const)(
    "keeps the same source place and the engine's %s at either check or the statement",
    async (_, failure) => {
      replace(original);
      const sql = await save(
        "Repeated activity",
        world.native("SELECT orders, orders FROM activity"),
      );
      const first = await run(sql);
      const key = first.columns[1]?.name ?? "";
      const id = await save("Orders", {
        ...world.table("orders"),
        source: on(sql),
        stages: [{ fields: [col(key)] }],
      });
      const lease = await world.server.services.connections.lease(world.ids.source);
      const real = lease.connection.run.bind(lease.connection);
      const spy = vi.spyOn(lease.connection, "run");
      try {
        for (const step of [1, 2, 3]) {
          spy.mockClear();
          spy.mockImplementation(async (request, options) => {
            if (spy.mock.calls.length === step) throw failure;
            return real(request, options);
          });
          expect(await runError(world.clients.viewer, runRoutes.question, ask(id))).toMatchObject({
            code: "query-failed",
            message: failure.message,
          });
          expect(spy).toHaveBeenCalledTimes(step);
          const place = spy.mock.calls[0]?.[1].place;
          expect(place).toBeDefined();
          for (const [, options] of spy.mock.calls) expect(options.place).toBe(place);
        }
      } finally {
        spy.mockRestore();
        lease.release();
      }
    },
  );

  it("keeps the source error when a failing statement still has the requested names", async () => {
    replace(original);
    const sql = await save("Broken activity", world.native("SELECT * FROM activity"));
    await run(sql);
    const built = await total(sql);
    replace("SELECT abs(-9223372036854775808) AS orders, 8 AS returns");
    const error = await runError(world.clients.viewer, runRoutes.question, ask(built));
    expect(error.code).toBe("query-failed");
    expect(JSON.stringify(error)).not.toMatch(/overflow|no longer|databaseMessage/i);
  });
});

describe("a structured question whose table changed", () => {
  it("is read as describe() gives it now, and a run of it stores the new columns", async () => {
    const plain = await save("All products", {
      ...world.table("products"),
      stages: [{}],
    });
    const before = (await get(plain)).resultColumns.map((column) => column.name);
    const writer = new DatabaseSync(world.samplePath);
    try {
      writer.exec("ALTER TABLE products ADD COLUMN aisle INTEGER DEFAULT 7");
    } finally {
      writer.close();
    }
    await queueSync(world.server.services, world.server.services.db, world.ids.source);
    await world.server.services.jobs.runDue();
    const built = await save("Aisles", {
      ...world.table("products"),
      source: { type: "question", questionId: plain },
      stages: [{ fields: [col("aisle")] }],
    });
    const rows = resultRows(await run(built));
    expect(rows.every((row) => row.aisle === 7)).toBe(true);
    await run(plain);
    expect((await get(plain)).resultColumns.map((column) => column.name)).toEqual([
      ...before,
      "aisle",
    ]);
  });
});

describe("a SQL question's number variable", () => {
  const scaled = (value: string | number) =>
    world.native("SELECT {{x}} * 274877906944 AS scaled", [
      { name: "x", kind: "value", type: "number", default: value },
    ]);

  it("runs with the default it was saved with, given as text or as a number", async () => {
    for (const value of ["3.63797880709171295166015625e-12", 2 ** -38]) {
      const id = await save(`Scaled by ${typeof value}`, scaled(value));
      expect(resultRows(await run(id))).toEqual([{ scaled: 1 }]);
    }
  });

  it("runs with every digit of a double, however many it has", async () => {
    const answers = [];
    for (const value of [`${5n ** 150n}e-150`, 2 ** -150]) {
      const id = await save(`Scaled from ${String(value).length} characters`, scaled(value));
      answers.push(resultRows(await run(id)));
    }
    expect(answers).toEqual(Array(2).fill([{ scaled: 2 ** -112 }]));
  });

  it.each([
    ["with more digits than any database holds", "1.23456789012345678901e-30"],
    ["that a double is only to a hundred digits", (2 ** -150).toPrecision(100)],
  ])("is refused a number %s, at its default when saved and in a run", async (_, value) => {
    const body = { name: "Rounded", collectionId: world.ids.shared, query: scaled(value) };
    expect(
      await world.clients.analyst.fails(questionRoutes.create, { body }, "invalid-request"),
    ).toMatchObject({
      details: {
        issues: [
          {
            path: "body.query.tags.0.default",
            message: "X cannot use its default. Choose another value or clear it.",
          },
        ],
      },
    });
    const id = await save("Scaled by one", scaled(1));
    expect(
      await runError(world.clients.analyst, runRoutes.question, {
        params: { id },
        body: { parameters: { x: value } },
      }),
    ).toMatchObject({ message: expect.stringMatching(/^x does not accept/) });
  });
});

describe("a data source that cannot be reached", () => {
  it("is described in the driver's words to administrators only", async () => {
    const copy = join(dirname(world.samplePath), "copy.sqlite");
    copyFileSync(world.samplePath, copy);
    const source = await world.clients.admin.ok(datasourceRoutes.create, {
      body: { name: "Copy", engine: "sqlite", settings: { path: copy }, access: "query" },
    });
    await world.server.services.jobs.runDue();
    const moved = join(dirname(world.samplePath), "moved-away.sqlite");
    await world.clients.admin.ok(datasourceRoutes.update, {
      params: { id: source.id },
      body: { settings: { path: moved }, settingsVersion: source.settingsVersion },
    });
    const query = { ...world.table("orders"), datasourceId: source.id };
    const admin = await runError(world.clients.admin, runRoutes.adHoc, { body: { query } });
    expect(admin.code).toBe("datasource-unavailable");
    // The driver's own words, which say what to check about the file.
    expect(admin.message).toMatch(/SQLite file/);
    const builder = await runError(world.clients.builder, runRoutes.adHoc, { body: { query } });
    expect(builder).toEqual({
      code: "datasource-unavailable",
      message:
        "Novi could not reach this data source. Ask an administrator to check its connection.",
    });
  });
});
