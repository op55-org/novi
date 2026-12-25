import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  datasourceRoutes,
  lit,
  type Query,
  type QueryColumn,
  questionRoutes,
  type ResultSet,
  resultRows,
  runRoutes,
  type Stage,
  visitorRoutes,
} from "@novi/core";
import { builtinVisualizations, createVisualizationRegistry, drawVisualization } from "@novi/viz";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StoredColumns } from "../src/db/result-columns.ts";
import { questions } from "../src/db/schema.ts";
import { builtinEngines } from "../src/engines.ts";
import { digestOf } from "../src/pipeline/readings.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import {
  buildSampleWorld,
  rawRequest,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";

/**
 * What a question built on SQL, a published answer and a chart keep
 * through an upgrade, a save, a copy and a change of data source.
 */

let world: SampleWorld;
let shop: DatabaseSync;
beforeAll(async () => {
  world = await buildSampleWorld({ engines: builtinEngines() });
  await sharing(world.clients.admin);
  shop = new DatabaseSync(world.samplePath);
}, 120_000);
afterAll(async () => {
  shop?.close();
  await world?.stop();
});

type Chart = { type: string; settings: Record<string, string> };
const number = (value: string | undefined): Chart => {
  if (!value) throw Error("Missing a column to show");
  return { type: "number", settings: { value } };
};

const get = (id: string) => world.clients.admin.ok(questionRoutes.get, { params: { id } });
const save = async (query: Query, visualization?: Chart) =>
  (
    await world.clients.admin.ok(questionRoutes.create, {
      body: { name: "Sales", collectionId: world.ids.shared, query, visualization },
    })
  ).id;
const edit = async (id: string, query: Query, visualization?: Chart) =>
  world.clients.admin.ok(questionRoutes.update, {
    params: { id },
    body: { revision: (await get(id)).revision, query, visualization },
  });
const run = (id: string) =>
  runResult(world.clients.admin, runRoutes.question, { params: { id }, body: { fresh: true } });
/** The rows, or the words of the refusal. */
const outcome = async (id: string) => {
  const events = await runEvents(world.clients.admin, runRoutes.question, {
    params: { id },
    body: { fresh: true },
  });
  const result = events.find((e) => e.type === "result")?.result;
  return result ? resultRows(result) : events.find((e) => e.type === "error")?.error.message;
};
const file = async (id: string, format: "csv" | "jsonl") => {
  const response = await rawRequest(world.server, world.clients.admin, runRoutes.downloadQuestion, {
    params: { id },
    body: { revision: (await get(id)).revision, format },
  });
  return [response.status, await response.text()];
};
const on = (questionId: string, stage: Stage = {}): Query => ({
  ...world.table("orders"),
  source: { type: "question", questionId },
  stages: [stage],
});
const sum = (questionId: string, name = "amount") =>
  save(on(questionId, { aggregations: [{ name: "total", expr: call("sum", [col(name)]) }] }));

const charts = createVisualizationRegistry(builtinVisualizations());
/** What the saved chart draws: the number on it, or why it draws none. */
const drawn = async (id: string, given?: ResultSet) => {
  const result = given ?? (await run(id));
  try {
    const { drawing } = await drawVisualization(charts, result, (await get(id)).visualization, {
      mode: "static",
      theme: "light",
      locale: "en-US",
      timeZone: "UTC",
      width: 640,
      height: 360,
    });
    return drawing.kind === "tile" ? drawing.tile.value : drawing.kind;
  } catch (error) {
    return error instanceof Error ? error.message : error;
  }
};

const stored = async (id: string) => {
  const [row] = await world.server.services.db
    .select({ columns: questions.resultColumns })
    .from(questions)
    .where(eq(questions.id, id));
  if (!row) throw Error("Missing question");
  return row.columns;
};
const store = (id: string, resultColumns: StoredColumns) =>
  world.server.services.db.update(questions).set({ resultColumns }).where(eq(questions.id, id));

/** The upgrade's own statements, on a database that already holds what the test made. */
const upgrade = () =>
  world.server.services.db.execute(
    sql.raw(
      readFileSync(
        new URL("../drizzle/0042_question_column_reservations.sql", import.meta.url),
        "utf8",
      ),
    ),
  );

/** A visitor's page, read again after the kept answers have expired. */
async function visitor(id: string) {
  const link = await makeLink(world.clients.admin, { kind: "question", id });
  const guest = world.server.client();
  return async () => {
    world.server.clock.advance(61_000);
    const page = await guest.ok(visitorRoutes.page, {}, link.options);
    const result = await answer(guest, link, page.publicationId, page.cards[0]?.id ?? "");
    return typeof result === "string" ? result : resultRows(result);
  };
}

describe("an upgrade that changes how columns are stored", () => {
  it("leaves a visitor the field the review found after the last run", async () => {
    shop.exec(`CREATE TABLE sales_history (amount INTEGER, units INTEGER);
      INSERT INTO sales_history VALUES (300, 12);
      CREATE VIEW published_sales AS SELECT amount FROM sales_history`);
    const source = await save(world.native("SELECT * FROM published_sales"));
    await run(source);
    const report = await save(on(source));
    shop.exec(
      "DROP VIEW published_sales; CREATE VIEW published_sales AS SELECT amount, units FROM sales_history",
    );
    const visit = await visitor(report);
    expect(await visit()).toEqual([{ amount: 300, units: 12 }]);
    await upgrade();
    expect(await visit()).toEqual([{ amount: 300, units: 12 }]);
    // Writing the layout again, at the newest version, says nothing new either.
    await store(source, { ...(await stored(source)), version: 3 } as StoredColumns);
    expect(await visit()).toEqual([{ amount: 300, units: 12 }]);
    await run(source);
    expect(await visit()).toEqual([{ amount: 300, units: 12 }]);
  });

  it("leaves a visitor the sum over a kind the review found", async () => {
    shop.exec(`CREATE TABLE entries (whole INTEGER, actual REAL);
      INSERT INTO entries VALUES (300, 300.5);
      CREATE VIEW ledger AS SELECT whole AS amount FROM entries`);
    const source = await save(world.native("SELECT amount FROM ledger"));
    await run(source);
    const report = await sum(source);
    shop.exec("DROP VIEW ledger; CREATE VIEW ledger AS SELECT actual AS amount FROM entries");
    const visit = await visitor(report);
    expect(await visit()).toEqual([{ total: 300.5 }]);
    await upgrade();
    expect(await visit()).toEqual([{ total: 300.5 }]);
  });

  it("keeps the review's fields where the layout already held reservations", async () => {
    shop.exec("CREATE VIEW held_sales AS SELECT amount FROM sales_history");
    const source = await save(world.native("SELECT * FROM held_sales"));
    await run(source);
    const [first] = (await get(source)).resultColumns;
    if (!first) throw Error("Missing amount");
    await store(source, [{ ...first, retiredNames: [digestOf("refunds")] }]);
    const report = await save(on(source));
    shop.exec(
      "DROP VIEW held_sales; CREATE VIEW held_sales AS SELECT amount, units FROM sales_history",
    );
    const visit = await visitor(report);
    expect(await visit()).toEqual([{ amount: 300, units: 12 }]);
    await upgrade();
    expect(await stored(source)).toMatchObject({ version: 2, retiredNames: [digestOf("refunds")] });
    expect(await visit()).toEqual([{ amount: 300, units: 12 }]);
  });

  it("still follows a signed-in run that found other columns", async () => {
    shop.exec("CREATE VIEW moving_sales AS SELECT amount, units FROM sales_history");
    const source = await save(world.native("SELECT * FROM moving_sales"));
    await run(source);
    const visit = await visitor(await save(on(source)));
    expect(await visit()).toEqual([{ amount: 300, units: 12 }]);
    await upgrade();
    shop.exec(
      "DROP VIEW moving_sales; CREATE VIEW moving_sales AS SELECT amount FROM sales_history",
    );
    await run(source);
    expect(await visit()).toEqual([{ amount: 300 }]);
  });

  it("no longer matches a comparison that a server of the release before still sends", async () => {
    const id = await save(world.native("SELECT 300 AS amount"));
    // What that release stored for SQL edited while it repeated a name, before its first run.
    const held = { version: 1 as const, retiredNames: ["a".repeat(64), "b".repeat(64)] };
    await store(id, held);
    await upgrade();
    const { db } = world.server.services;
    const late = await db
      .update(questions)
      .set({ resultColumns: [] })
      .where(
        sql`${questions.id} = ${id} AND ${questions.revision} = 1 AND ${eq(questions.resultColumns, held)}`,
      )
      .returning({ id: questions.id });
    expect(late).toEqual([]);
    expect(await stored(id)).toMatchObject({
      pending: true,
      columns: [],
      retiredNames: held.retiredNames,
    });
    expect((await get(id)).resultColumns).toEqual([]);
  });
});

describe("a published answer", () => {
  it.each([
    ["1", "0.5", 1.5],
    ["0.5", "1", 1.5],
    ["NULL", "300", 300],
    ["300", "NULL", 300],
  ])("sums %s then %s as its owner does", async (first, second, total) => {
    const source = await save(world.native(`SELECT ${first} AS amount UNION ALL SELECT ${second}`));
    await run(source);
    const report = await sum(source);
    const visit = await visitor(report);
    expect(await outcome(report)).toEqual([{ total }]);
    expect(await visit()).toEqual([{ total }]);
  });

  it("keeps a kind that a table with no rows left cannot show", async () => {
    shop.exec("CREATE TABLE takings (cents INTEGER); INSERT INTO takings VALUES (30000)");
    const source = await save(world.native("SELECT cents / 100 AS amount FROM takings"));
    await run(source);
    const report = await sum(source);
    shop.exec("DELETE FROM takings");
    const visit = await visitor(report);
    expect(await visit()).toEqual([{ total: null }]);
    // Nor does a signed-in run of the same SQL forget it.
    await run(source);
    expect((await get(source)).resultColumns[0]?.baseType).toBe("integer");
    shop.exec("INSERT INTO takings VALUES (30000)");
    expect(await outcome(report)).toEqual([{ total: 300 }]);
    expect(await visit()).toEqual([{ total: 300 }]);
  });

  it("keeps a fraction seen before where a cut answer holds whole numbers alone", async () => {
    const { limits } = world.server.services.pipeline;
    const { maxRows } = limits;
    shop.exec("CREATE TABLE weights (kilos); INSERT INTO weights VALUES (0.5), (1), (2)");
    const source = await save(world.native("SELECT kilos + 0 AS amount FROM weights"));
    await run(source);
    const report = await sum(source);
    shop.exec("DELETE FROM weights; INSERT INTO weights VALUES (1), (2), (0.5)");
    try {
      limits.maxRows = 2;
      const visit = await visitor(report);
      expect(await outcome(report)).toEqual([{ total: 3.5 }]);
      expect(await visit()).toEqual([{ total: 3.5 }]);
    } finally {
      limits.maxRows = maxRows;
    }
  });
});

describe("a chart", () => {
  const pair = () => world.native("SELECT 20 AS amount, 300 AS amount");
  /** A draft's answer, as anyone running the SQL by itself reads it. */
  const draft = (query: Query) =>
    runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
  /** The names the release before gave two outputs of one name: from the names and the place alone. */
  const priorKeys = (names: string[]) =>
    names.map((_, index) => `__novi_${digestOf(["place", digestOf(names), index], 0)}`);

  it("keeps the second amount chosen in a draft and saved over a question", async () => {
    const id = await save(world.native("SELECT 1 AS rid"));
    await run(id);
    const choice = (await draft(pair())).columns[1]?.name;
    await edit(id, pair(), number(choice));
    expect(await drawn(id)).toBe(300);
    expect(await drawn(id)).toBe(300);
  });

  it("keeps the choice of a chart copied after an upgrade", async () => {
    const keys = priorKeys(["amount", "amount"]);
    const original = await save(pair(), number(keys[1]));
    await store(
      original,
      keys.map(
        (name): QueryColumn => ({
          name,
          displayName: "amount",
          reportedName: "amount",
          baseType: "integer",
          kind: "raw",
          role: "measure",
        }),
      ),
    );
    await upgrade();
    expect(await drawn(original)).toBe(300);
    const { query, visualization } = await get(original);
    const copy = await save(query, visualization as Chart);
    expect(await drawn(copy)).toBe(300);
    expect(await drawn(original)).toBe(300);
  });

  it("keeps a current name kept through edits when its question is copied", async () => {
    const id = await save(world.native("SELECT 20 AS amount"));
    await run(id);
    await edit(id, world.native("SELECT 1 AS rid"));
    await run(id);
    await edit(id, world.native("SELECT 300 AS amount"));
    await run(id);
    const query = world.native("SELECT 300 AS amount, 4 AS units");
    await edit(id, query);
    const current = (await run(id)).columns[0]?.name;
    expect(current).not.toBe("amount");
    await edit(id, query, number(current));
    const saved = await get(id);
    const copy = await save(saved.query, saved.visualization as Chart);
    expect(await drawn(id)).toBe(300);
    expect(await drawn(copy)).toBe(300);
  });
});

describe.skipIf(!hasPostgres)("a column that is the only one of its name", () => {
  let database: FreshDatabase;
  let remote: string;
  beforeAll(async () => {
    database = await freshDatabase();
    const url = new URL(database.url);
    ({ id: remote } = await world.clients.admin.ok(datasourceRoutes.create, {
      body: {
        name: "Other shop",
        engine: "postgres",
        settings: {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: decodeURIComponent(url.username),
          password: decodeURIComponent(url.password),
          tls: "disable",
        },
        access: "none",
        profiling: false,
      },
    }));
    await world.server.services.jobs.runDue();
  }, 120_000);
  afterAll(() => database?.drop());

  const elsewhere = (text: string): Query => ({ ...world.native(text), datasourceId: remote });
  const restore = async (id: string, version: number) =>
    world.clients.admin.ok(questionRoutes.restoreVersion, {
      params: { id },
      body: { revision: (await get(id)).revision, version },
    });

  for (const how of ["an edit", "a restore"]) {
    // PostgreSQL tells the two spellings apart. SQLite does not.
    it(`keeps its chart through ${how} from PostgreSQL to SQLite`, async () => {
      const two = elsewhere('SELECT 300 AS amount, 20 AS "AMOUNT"');
      const one = world.native("SELECT 300 AS amount");
      const id = await save(how === "an edit" ? two : one, number("amount"));
      if (how === "a restore") await edit(id, two);
      expect(await drawn(id)).toBe(300);
      if (how === "a restore") await restore(id, 1);
      else {
        // The names wait through a second edit too.
        await edit(id, world.native("SELECT 1 AS rid"));
        await edit(id, one);
      }
      const after = await run(id);
      expect(resultRows(after)).toEqual([{ amount: 300 }]);
      expect(await drawn(id, after)).toBe(300);
    });

    it(`keeps its chart through ${how} from SQLite to PostgreSQL`, async () => {
      const one = world.native("SELECT 300 AS amount");
      const two = elsewhere('SELECT 300 AS amount, 20 AS "AMOUNT"');
      const id = await save(how === "an edit" ? one : two, number("amount"));
      if (how === "a restore") await edit(id, one);
      expect(await drawn(id)).toBe(300);
      if (how === "a restore") await restore(id, 1);
      else await edit(id, two);
      expect(await drawn(id)).toBe(300);
    });
  }
});

describe("a column of values of more than one kind", () => {
  const mixed =
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2001) SELECT CASE WHEN i=2001 THEN '0008' ELSE i END AS amount, i FROM n";

  it("is shown as it is by a builder that only selects it", async () => {
    const source = await save(world.native(mixed));
    await run(source);
    expect(await outcome(await save(on(source, { fields: [col("amount")], limit: 1 })))).toEqual([
      { amount: "1" },
    ]);
    const last = await save(
      on(source, {
        fields: [col("amount")],
        filters: [call(">=", [col("i"), lit(2000)])],
      }),
    );
    expect(await outcome(last)).toEqual([{ amount: "2000" }, { amount: "0008" }]);
    expect(await file(last, "csv")).toEqual([200, "amount\r\n2000\r\n0008\r\n"]);
    expect(await file(last, "jsonl")).toEqual([200, '{"amount":2000}\n{"amount":"0008"}\n']);
  });

  it("is still refused where something is computed from it", async () => {
    const source = await save(world.native(mixed));
    await run(source);
    const amount = col("amount");
    const total = call("sum", [amount]);
    const later: Query = {
      ...world.table("orders"),
      source: { type: "question", questionId: source },
      stages: [{ fields: [amount] }, { aggregations: [{ name: "total", expr: total }] }],
    };
    for (const query of [
      on(source, { aggregations: [{ name: "total", expr: total }] }),
      later,
      on(source, { fields: [col("i")], filters: [call(">", [amount, lit(5)])] }),
      on(source, {
        breakouts: [{ name: "bins", expr: call("bin", [amount], { width: 10 }) }],
        aggregations: [{ name: "rows", expr: call("count", []) }],
      }),
    ]) {
      const refused = await outcome(await save(query));
      expect(refused).toMatch(/Sales.*amount.*more than one kind/);
    }
  });
});

describe("a name that was lost", () => {
  it("stays lost after the builder between is turned into SQL", async () => {
    const source = await save(world.native("SELECT 1 AS rid, 300 AS amount"));
    await run(source);
    const middle = await save(on(source));
    const total = await sum(middle);
    expect(await outcome(total)).toEqual([{ total: 300 }]);
    await edit(source, world.native("SELECT 1 AS rid"));
    await run(source);
    expect(await outcome(total)).toMatch(/amount.*missing/);
    // Nobody ran the builder between. Its readers saw the loss all the same.
    await edit(middle, world.native("SELECT 1 AS rid, 20 AS amount"));
    const [, replacement] = (await run(middle)).columns;
    expect(await outcome(total)).toMatch(/amount.*missing/);
    expect((await file(total, "csv"))[0]).toBe(422);
    if (!replacement) throw Error("Missing replacement");
    expect(await outcome(await sum(middle, replacement.name))).toEqual([{ total: 20 }]);
  });

  it("stays lost where the builder between names its fields, and in a builder on other data", async () => {
    const source = await save(world.native("SELECT 1 AS rid, 300 AS amount"));
    const refunds = await save(world.native("SELECT 1 AS rid, 20 AS amount"));
    await run(source);
    await run(refunds);
    const chosen = await save(on(source, { fields: [col("rid"), col("amount")] }));
    const all = await save(on(source));
    const totals = [await sum(chosen), await sum(all)];
    await edit(source, world.native("SELECT 1 AS rid"));
    await run(source);
    for (const total of totals) expect(await outcome(total)).toMatch(/amount.*missing/);
    await edit(chosen, world.native("SELECT 1 AS rid, 20 AS amount"));
    await run(chosen);
    const other = await world.clients.admin.call(questionRoutes.update, {
      params: { id: all },
      body: { revision: (await get(all)).revision, query: on(refunds) },
    });
    expect(other.status).toBe(422);
    expect(other.body).toMatchObject({
      error: { message: expect.stringMatching(/amount.*reserved for a missing column/) },
    });
    for (const total of totals) expect(await outcome(total)).toMatch(/amount.*missing/);
  });

  it("is not lost while the SQL under it only waits for a run", async () => {
    const source = await save(world.native("SELECT 1 AS rid, 300 AS amount"));
    await run(source);
    const middle = await save(on(source));
    const total = await sum(middle);
    await edit(source, world.native("SELECT 2 AS rid, 300 AS amount"));
    await edit(middle, world.native("SELECT 1 AS rid, 300 AS amount"));
    await run(middle);
    expect(await outcome(total)).toEqual([{ total: 300 }]);
  });
});
