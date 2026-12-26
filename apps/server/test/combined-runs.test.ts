import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  type Join,
  type Query,
  questionRoutes,
  type ResultSet,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryExecutionInputs, queryExecutions } from "../src/db/schema.ts";
import { buildCombinedWorld, type CombinedWorld, rowsOf } from "./support/combined-world.ts";
import { runError, runEvents, runResult } from "./support/sample-world.ts";

/**
 * Questions over several data sources, run through the whole pipeline on
 * real drivers: SQLite inputs, a DuckDB input, combined in DuckDB. An
 * answer is checked against the same question asked of one source, value
 * for value, or against each source's own answer.
 */

let world: CombinedWorld;
beforeAll(async () => {
  world = await buildCombinedWorld({
    ledgerSql: `CREATE TABLE items (id BIGINT); INSERT INTO items VALUES (9007199254740993);
CREATE TABLE dates(id INTEGER, day_key DATE, t TIMESTAMP, z TIMESTAMPTZ);
INSERT INTO dates VALUES (1,'300000-01-01','290000-01-01','290000-01-01 00:00:00+00'),
  (2,'2026-01-01','2026-01-01','2026-01-01 00:00:00+00'),
  (3,'290001-01-01 (BC)','280001-01-01 (BC) 00:00:00','280001-01-01 (BC) 00:00:00+00');`,
    shopSql: `CREATE TABLE readings(code REAL,label TEXT, exact_code INTEGER); INSERT INTO readings VALUES (9007199254740992,'Neighbour',9007199254740992),(NULL,'Exact',9007199254740993);
CREATE TABLE folding(code TEXT COLLATE NOCASE); INSERT INTO folding VALUES('gold'),('Gold');
CREATE TABLE refs(id INTEGER PRIMARY KEY,flag BOOLEAN,d DATE,t TEXT,n INTEGER);
CREATE TABLE dest(id INTEGER PRIMARY KEY,flag BOOLEAN,d DATE,t TEXT,n INTEGER,label TEXT);
INSERT INTO refs VALUES(1,2,'2026-01-01 12:00:01',x'4142',9007199254740993),(2,0,'2025-02-02','match',2);
CREATE VIEW mixed_keys AS SELECT id,n FROM refs;
CREATE TABLE fractional_keys(id INTEGER,n INTEGER);
INSERT INTO fractional_keys VALUES(1,2.5),(2,2);
INSERT INTO dest VALUES(1,1,'2026-01-01 19:00:00',x'6162',9007199254740992,'Wrong'),(2,0,'2025-02-02','match',2,'Exact');`,
  });
});
afterAll(() => world?.stop());

const customersOf = (source: "shop" | "copy", strategy: Join["strategy"] = "left"): Join => ({
  alias: "c",
  strategy,
  source: world.joined(source, "customers"),
  on: call("=", [col("customer_id"), col("id", { join: "c" })]),
});

/** The same question with every table of the question's own source. */
const ownSource = (query: StructuredQuery): StructuredQuery =>
  JSON.parse(JSON.stringify(query), (key, value) =>
    key === "datasourceId" && value === world.ids.copy ? undefined : value,
  );

describe("a question over several data sources", () => {
  it.each([true, false])(
    "rejects a neighbouring double at any depth (SQL on this source %s, otherwise a builder on another)",
    async (native) => {
      const { admin } = world.clients;

      const base = native ? "ledger" : "shop";
      const saved = await admin.ok(questionRoutes.create, {
        body: {
          collectionId: world.ids.shared,
          name: native ? "Doubles" : "Readings",
          query: native
            ? {
                type: "native",
                language: "sql",
                version: 1,
                datasourceId: world.ids.ledger,
                text: "SELECT 9007199254740992::DOUBLE AS code, 'Neighbour' AS label,9007199254740992::BIGINT AS exact_code UNION ALL SELECT NULL,'Exact',9007199254740993",
                tags: [],
              }
            : world.table("shop", "readings"),
        },
      });
      const source = await runResult(admin, runRoutes.question, {
        params: { id: saved.id },
        body: {},
      });
      expect(rowsOf(source).some((row) => row[1] === "Neighbour")).toBe(true);
      let questionId = saved.id;
      for (let depth = 1; depth <= 3; depth++) {
        const join: Join = {
          alias: "r",
          source: { type: "question", questionId },
          strategy: "inner",
          on: call("=", [col("id"), col("code", { join: "r" })]),
        };
        const query = {
          ...world.table("ledger", "items"),
          stages: [{ joins: [join], fields: [col("label", { join: "r" })] }],
        };
        const error = await runError(admin, runRoutes.adHoc, { body: { query } });
        expect(error.message).toMatch(/cannot be matched exactly.*custom column/);
        const exact = { ...join, on: call("=", [col("id"), col("exact_code", { join: "r" })]) };
        const matched = await runResult(admin, runRoutes.adHoc, {
          body: {
            query: {
              ...query,
              stages: [{ joins: [exact], fields: [col("label", { join: "r" })] }],
            },
          },
        });
        expect(rowsOf(matched)).toEqual([["Exact"]]);
        if (depth < 3)
          ({ id: questionId } = await admin.ok(questionRoutes.create, {
            body: {
              collectionId: world.ids.shared,
              name: `Projection ${base} ${depth}`,
              query: {
                ...world.table(base, "accounts"),
                source: { type: "question", questionId },
                stages: [{ fields: [col("code"), col("label"), col("exact_code")] }],
              },
            },
          }));
      }
    },
  );

  it("binds SQL columns at the source before combining the input by position", async () => {
    const writer = new DatabaseSync(world.shopPath);
    const { analyst } = world.clients;
    try {
      writer.exec("CREATE VIEW activity AS SELECT 300 AS orders, 1 AS customer_id");
      const { id } = await world.clients.admin.ok(questionRoutes.create, {
        body: {
          name: "Activity",
          collectionId: world.ids.shared,
          query: {
            type: "native",
            version: 1,
            language: "sql",
            datasourceId: world.ids.shop,
            text: "SELECT * FROM activity",
            tags: [],
          },
        },
      });
      await runResult(analyst, runRoutes.question, { params: { id }, body: {} });
      const query: StructuredQuery = {
        ...world.table("shop", "orders"),
        source: { type: "question", questionId: id },
        stages: [
          {
            joins: [customersOf("copy", "inner")],
            fields: [col("orders"), col("name", { join: "c" })],
          },
        ],
      };
      writer.exec(
        "DROP VIEW activity; CREATE VIEW activity AS SELECT 1 AS customer_id, 300 AS orders",
      );
      const answer = await runResult(analyst, runRoutes.adHoc, { body: { query } });
      expect(rowsOf(answer)).toEqual([[300, "Ada"]]);
      writer.exec(
        "DROP VIEW activity; CREATE VIEW activity AS SELECT 1 AS customer_id, 20 AS returns",
      );
      const error = await runError(analyst, runRoutes.adHoc, { body: { query, fresh: true } });
      expect(error.message).toMatch(/Activity.*no longer returns.*orders/);
    } finally {
      writer.close();
    }
  });

  it("answers as one source does: grouped and summed over a left join", async () => {
    const query: StructuredQuery = {
      ...world.table("shop", "orders"),
      stages: [
        {
          joins: [customersOf("copy")],
          breakouts: [{ name: "country", expr: col("country", { join: "c" }) }],
          aggregations: [
            { name: "sum", expr: call("sum", [col("total")]) },
            { name: "count", expr: call("count", []) },
          ],
          orderBy: [{ by: { type: "output", name: "country" }, direction: "asc" }],
        },
      ],
    };
    const combined = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
    const one = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: { query: ownSource(query) },
    });
    expect(rowsOf(combined)).toEqual(rowsOf(one));
    expect(combined.columns.map((column) => [column.name, column.encoding])).toEqual(
      one.columns.map((column) => [column.name, column.encoding]),
    );
  });

  it("is refused to someone without access to one of its sources", async () => {
    const query: StructuredQuery = {
      ...world.table("shop", "orders"),
      stages: [{ joins: [{ ...customersOf("copy"), source: world.joined("ledger", "accounts") }] }],
    };
    // As a table of one source they may not see: one that is not there.
    const error = await runError(world.clients.shopOnly, runRoutes.adHoc, { body: { query } });
    expect(error.code).toBe("invalid-query");
    expect(error.message).toBe("The table main.accounts does not exist or you cannot see it.");
  });

  it("keeps each source's values exactly: numbers past a double, text as written, times of two zones", async () => {
    const fields = ["tier", "credit", "big", "opened", "checked"];
    const query: StructuredQuery = {
      ...world.table("shop", "orders"),
      stages: [
        {
          joins: [
            {
              alias: "a",
              strategy: "left",
              source: world.joined("ledger", "accounts"),
              on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
            },
          ],
          fields: [col("id"), col("total"), ...fields.map((name) => col(name, { join: "a" }))],
          orderBy: [
            { by: col("id"), direction: "asc" },
            { by: col("tier", { join: "a" }), direction: "asc" },
          ],
        },
      ],
    };
    const combined = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });

    // Each source's own answer, joined here.
    const orders = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: {
        query: {
          ...world.table("shop", "orders"),
          stages: [{ fields: [col("id"), col("total"), col("customer_id")] }],
        },
      },
    });
    const accounts = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: {
        query: {
          ...world.table("ledger", "accounts"),
          stages: [{ fields: [col("customer_id"), ...fields.map((name) => col(name))] }],
        },
      },
    });
    const expected: unknown[][] = [];
    const byId = (a: unknown[], b: unknown[]) => Number(a[0]) - Number(b[0]);
    for (const [id, total, customer] of rowsOf(orders).sort(byId)) {
      const matches = rowsOf(accounts)
        .filter((account) => customer !== null && String(account[0]) === String(customer))
        .map((account) => account.slice(1))
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      if (matches.length === 0) expected.push([id, total, ...fields.map(() => null)]);
      for (const match of matches) expected.push([id, total, ...match]);
    }
    expect(rowsOf(combined)).toEqual(expected);
    const encodings = (result: ResultSet, names: string[]) =>
      names.map((name) => result.columns.find((column) => column.name === name)?.encoding);
    expect(
      encodings(
        combined,
        fields.map((name) => `a__${name}`),
      ),
    ).toEqual(encodings(accounts, fields));
    // Marked as the source's own answer marks them: a decimal past a double's digits.
    const lossy = (result: ResultSet, names: string[]) =>
      names.map((name) => result.columns.find((column) => column.name === name)?.lossy === true);
    expect(
      lossy(
        combined,
        fields.map((name) => `a__${name}`),
      ),
    ).toEqual(lossy(accounts, fields));
    // A whole number past a double's, in digits.
    expect(rowsOf(combined).map((row) => row[4])).toContain(
      "170141183460469231731687303715884105727",
    );
  });

  it("is recorded once, with each input's own numbers at its source", async () => {
    const query: StructuredQuery = {
      ...world.table("shop", "orders"),
      stages: [{ joins: [customersOf("copy", "inner")], fields: [col("id")] }],
    };
    const result = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
    const db = world.server.services.db;
    const [run] = await db
      .select()
      .from(queryExecutions)
      .where(eq(queryExecutions.id, result.runId));
    expect(run).toMatchObject({ datasourceId: world.ids.shop, rowCount: 5, errorCode: null });
    const inputs = await db
      .select()
      .from(queryExecutionInputs)
      .where(eq(queryExecutionInputs.executionId, result.runId));
    expect(
      inputs
        .sort((a, b) => a.position - b.position)
        .map((input) => [input.position, input.datasourceId, input.rowCount, input.errorCode]),
    ).toEqual([
      [1, world.ids.shop, 7, null],
      [2, world.ids.copy, 6, null],
    ]);
  });

  it("shows each input's SQL under its source, then the statement that combines them, to whoever may write SQL on every source", async () => {
    const query: StructuredQuery = {
      ...world.table("shop", "orders"),
      stages: [{ joins: [customersOf("copy")], fields: [col("id"), col("name", { join: "c" })] }],
    };
    const shown = await world.clients.analyst.ok(runRoutes.sql, { body: { query } });
    expect(shown.inputs?.map((input) => [input.source, input.name])).toEqual([
      ["Shop", "Orders"],
      ["Shop copy", "Customers"],
    ]);
    expect(shown.text).toMatch(/"i1"/);
    const refused = await world.clients.builder.fails(
      runRoutes.sql,
      { body: { query } },
      "forbidden",
    );
    expect(refused.message).toMatch(/write SQL/);
  });
});

describe("who may run a question over several data sources", () => {
  /** Orders of Shop with the customers of Shop copy, saved in Shared. */
  let saved: string;
  /** Orders of Shop with the accounts of Ledger, saved in Shared. */
  let withAccounts: string;
  const query = (): StructuredQuery => ({
    ...world.table("shop", "orders"),
    stages: [
      {
        joins: [customersOf("copy", "inner")],
        fields: [col("id"), col("customer_id"), col("country", { join: "c" })],
        orderBy: [{ by: col("id"), direction: "asc" }],
      },
    ],
  });
  beforeAll(async () => {
    saved = (
      await world.clients.admin.ok(questionRoutes.create, {
        body: { name: "Orders with countries", collectionId: world.ids.shared, query: query() },
      })
    ).id;
    withAccounts = (
      await world.clients.admin.ok(questionRoutes.create, {
        body: {
          name: "Orders with accounts",
          collectionId: world.ids.shared,
          query: {
            ...world.table("shop", "orders"),
            stages: [
              {
                joins: [
                  {
                    alias: "a",
                    strategy: "left",
                    source: world.joined("ledger", "accounts"),
                    on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
                  },
                ],
              },
            ],
          },
        },
      })
    ).id;
  });

  const ids = (result: ResultSet) => rowsOf(result).map((row) => row[0]);

  it.each([
    ["builder", "saved", [1, 2, 3, 4, 6]],
    ["builder", "composed", [1, 2, 3, 4, 6]],
    ["viewer", "saved", [1, 2, 3, 4, 6]],
    ["analyst", "composed", [1, 2, 3, 4, 6]],
    // A row policy on one input's table holds in it.
    ["regional", "saved", [1, 2, 3]],
    ["regional", "composed", [1, 2, 3]],
  ] as const)("%s runs it %s", async (who, how, expected) => {
    const result =
      how === "saved"
        ? await runResult(world.clients[who], runRoutes.question, {
            params: { id: saved },
            body: {},
          })
        : await runResult(world.clients[who], runRoutes.adHoc, { body: { query: query() } });
    expect(ids(result)).toEqual(expected);
  });

  it("is not run as composed by someone with `view` on its tables", async () => {
    const error = await runError(world.clients.viewer, runRoutes.adHoc, {
      body: { query: query() },
    });
    expect(error.code).toBe("forbidden");
  });

  it.each([
    // Without the other source, or without the table read of it.
    ["shopOnly"],
    ["notAccounts"],
  ] as const)("%s may see a saved one, and not run it", async (who) => {
    const error = await runError(world.clients[who], runRoutes.question, {
      params: { id: withAccounts },
      body: {},
    });
    expect(error.code).toBe("forbidden");
  });

  it("is refused to someone who may read the other source, but not the table it reads", async () => {
    const accounts: StructuredQuery = {
      ...world.table("shop", "orders"),
      stages: [
        {
          joins: [
            {
              alias: "a",
              strategy: "left",
              source: world.joined("ledger", "accounts"),
              on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
            },
          ],
        },
      ],
    };
    const error = await runError(world.clients.notAccounts, runRoutes.adHoc, {
      body: { query: accounts },
    });
    expect(error).toMatchObject({ code: "invalid-query" });
    const notes = await runResult(world.clients.notAccounts, runRoutes.adHoc, {
      body: {
        query: {
          ...accounts,
          stages: [
            {
              joins: [
                {
                  alias: "n",
                  strategy: "left",
                  source: world.joined("ledger", "notes"),
                  on: call("=", [col("customer_id"), col("customer_id", { join: "n" })]),
                },
              ],
              fields: [col("id"), col("note", { join: "n" })],
              orderBy: [{ by: col("id"), direction: "asc" }],
            },
          ],
        },
      },
    });
    expect(rowsOf(notes).slice(0, 3)).toEqual([
      [1, "first"],
      [2, "first"],
      [3, "second"],
    ]);
  });
});

it.each([
  ["n", "keeps", "a whole number"],
  ["flag", "refuses", "a flag"],
  ["d", "refuses", "a day"],
  ["t", "refuses", "text"],
] as const)(
  "on %s, %s a transferred key that is %s, by whatever way its question comes",
  async (field, does, _what) => {
    const { admin } = world.clients;
    const save = async (name: string, query: Query) => {
      const { id } = await admin.ok(questionRoutes.create, {
        body: { name, query, collectionId: world.ids.shared },
      });
      return { type: "question" as const, questionId: id };
    };
    const saved = await save("Other table", world.table("copy", "dest"));
    // A saved SQL input has no local field to consult at edit time. Its
    // declared storage must still be checked when the inputs are loaded.
    const native = await save("References", {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: world.ids.shop,
      text: "SELECT id, flag, d, t, n FROM refs",
      tags: [],
    });
    await runResult(admin, runRoutes.question, { params: { id: native.questionId }, body: {} });

    const foreign = world.joined("copy", "dest");
    const local = { type: "table" as const, schema: null, table: "dest" };
    const join = (field: string, source: Join["source"], alias: string): Join => ({
      strategy: "left",
      source,
      alias,
      on: call("=", [col(field), col(field, { join: alias })]),
    });
    const query = (field: string, joins: Join[]): StructuredQuery => ({
      ...world.table("shop", "refs"),
      stages: [
        {
          fields: [col("id"), col(field), col("label", { join: "m" })],
          joins,
          orderBy: [{ by: col("id"), direction: "asc" }],
        },
      ],
    });
    const own = await runResult(admin, runRoutes.adHoc, {
      body: { query: query(field, [join(field, local, "m")]) },
    });
    expect(own.data.at(-1)).toEqual([null, "Exact"]);
    const direct = query(field, [join(field, foreign, "m")]);
    // A checkable declaration is accepted before the values are read.
    const savedDirect = await save(`Check ${field}`, direct);
    const combined = await save(`Both ${field}`, { ...direct, source: native });
    const projected = await save(`Transfer ${field}`, query(field, [join("id", foreign, "m")]));
    const passed = await runResult(admin, runRoutes.question, {
      params: { id: projected.questionId },
      body: { fresh: true },
    });
    expect(passed.data.at(-1)).toEqual(["Wrong", "Exact"]);
    const wrapped = { ...query(field, [join(field, local, "m")]), source: projected };
    const cases = {
      foreign: direct,
      saved: query(field, [join(field, saved, "m")]),
      second: query(field, [join("id", foreign, "a"), join(field, local, "m")]),
      wrapped,
    };
    const check = (route: string, events: Awaited<ReturnType<typeof runEvents>>) => {
      const label = `${field} ${route}`;
      const result = events.find((e) => e.type === "result");
      if (does === "keeps") expect.soft(result?.result.data.at(-1), label).toEqual([null, "Exact"]);
      else {
        expect.soft(result?.result.data.at(-1), label).toBeUndefined();
        expect
          .soft(events.find((e) => e.type === "error")?.error.message ?? "", label)
          .toMatch(/cannot be matched exactly/);
      }
    };
    check(
      "saved direct",
      await runEvents(admin, runRoutes.question, {
        params: { id: savedDirect.questionId },
        body: { fresh: true },
      }),
    );
    for (const [route, q] of Object.entries(cases))
      check(route, await runEvents(admin, runRoutes.adHoc, { body: { query: q, fresh: true } }));
    check(
      "saved combined",
      await runEvents(admin, runRoutes.question, {
        params: { id: combined.questionId },
        body: { fresh: true },
      }),
    );
  },
);

it("resolves grouped keys again under the combining engine's grouping rules", async () => {
  const { admin } = world.clients;
  const query: StructuredQuery = {
    ...world.table("ledger", "accounts"),
    stages: [
      {
        joins: [
          {
            strategy: "left",
            source: world.joined("shop", "orders"),
            alias: "o",
            on: call("=", [col("customer_id"), col("id", { join: "o" })]),
          },
        ],
        breakouts: [{ name: "tier", expr: col("tier") }],
      },
      {
        joins: [
          {
            strategy: "left",
            source: world.table("ledger", "accounts").source,
            alias: "n",
            on: call("=", [col("tier"), col("tier", { join: "n" })]),
          },
        ],
        fields: [col("tier"), col("tier", { join: "n" })],
      },
    ],
  };

  const result = await runResult(admin, runRoutes.adHoc, { body: { query, fresh: true } });
  expect(rowsOf(result).sort()).toEqual(
    ["gold", "Gold", "", " gold ", "orphan"].map((text) => [text, text]).sort(),
  );
});

it("does not restore a key that a source has already grouped under a folding collation", async () => {
  const { admin } = world.clients;
  const query: StructuredQuery = {
    ...world.table("shop", "folding"),
    stages: [
      {
        breakouts: [{ name: "code", expr: col("code") }],
        aggregations: [{ name: "n", expr: call("count", []) }],
      },
    ],
  };
  const { id } = await admin.ok(questionRoutes.create, {
    body: { name: "By code", collectionId: world.ids.shared, query },
  });
  const grouped = await runResult(admin, runRoutes.question, { params: { id }, body: {} });
  expect(grouped.data.at(-1)).toEqual([2]);
  const joined: StructuredQuery = {
    ...query,
    source: { type: "question", questionId: id },
    stages: [
      {
        joins: [
          {
            strategy: "left",
            source: world.joined("ledger", "accounts"),
            alias: "n",
            on: call("=", [col("code"), col("tier", { join: "n" })]),
          },
        ],
      },
    ],
  };
  const error = await runError(admin, runRoutes.adHoc, { body: { query: joined, fresh: true } });
  expect(error.message).toMatch(/cannot be matched exactly/);
});

it("leaves finite DuckDB dates outside the result calendar unmatched", async () => {
  for (const name of ["day_key", "t", "z"]) {
    const query: StructuredQuery = {
      ...world.table("ledger", "dates"),
      stages: [
        {
          fields: [col(name), col("id", { join: "m" })],
          joins: [
            {
              alias: "m",
              strategy: "left",
              source: { type: "table", schema: "main", table: "dates" },
              on: call("=", [col(name), col(name, { join: "m" })]),
            },
          ],
          orderBy: [{ by: col("id"), direction: "asc" }],
        },
      ],
    };
    const answer = await runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
    expect.soft(answer.data, name).toEqual([
      [null, expect.any(Number), null],
      [null, 2, null],
    ]);
  }
});

it("checks the storage of an integer key before a transfer can turn text into a number or drop a fraction", async () => {
  const { admin } = world.clients;
  const writer = new DatabaseSync(world.shopPath);
  try {
    writer.exec(
      "DROP VIEW mixed_keys; CREATE VIEW mixed_keys AS SELECT id,n FROM refs UNION ALL SELECT 3,'2'",
    );
  } finally {
    writer.close();
  }
  for (const [table, target, expected] of [
    ["mixed_keys", "dest", [null, 2, null]],
    ["fractional_keys", "fractional_keys", [1, 2]],
  ] as const) {
    // A key is matched, and checked before it is handed over, whether or not the answer shows it.
    for (const shown of ["id", "n"]) {
      const label = `${table} ${shown}`;
      const query: StructuredQuery = {
        ...world.table("shop", table),
        stages: [
          {
            fields: [col(shown), col("id", { join: "m" })],
            joins: [
              {
                alias: "m",
                strategy: "left",
                source: world.joined("copy", target),
                on: call("=", [col("n"), col("n", { join: "m" })]),
              },
            ],
            orderBy: [{ by: col("id"), direction: "asc" }],
          },
        ],
      };
      const own = await runResult(admin, runRoutes.adHoc, { body: { query: ownSource(query) } });
      expect.soft(own.data.at(-1), label).toEqual(expected);
      const events = await runEvents(admin, runRoutes.adHoc, { body: { query } });
      expect
        .soft(events.find((e) => e.type === "result")?.result.data.at(-1), label)
        .toBeUndefined();
      expect
        .soft(events.find((e) => e.type === "error")?.error.message ?? "", label)
        .toMatch(/cannot be matched exactly/);
    }
  }
});
