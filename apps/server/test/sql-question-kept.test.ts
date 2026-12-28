import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  dashboardRoutes,
  datasourceRoutes,
  lit,
  newId,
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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { previousColumns, reservations, type StoredColumns } from "../src/db/result-columns.ts";
import { drafts, questions } from "../src/db/schema.ts";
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
import { opening } from "./support/waiting.ts";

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
});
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
const store = (id: string, resultColumns: StoredColumns, visualization?: Chart) =>
  world.server.services.db
    .update(questions)
    .set({ resultColumns, visualization })
    .where(eq(questions.id, id));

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

  it("follows a fraction that came after the last run, in a row past the first", async () => {
    shop.exec("CREATE TABLE lengths (metres); INSERT INTO lengths VALUES (1)");
    const source = await save(world.native("SELECT metres + 0 AS amount FROM lengths"));
    await run(source);
    const report = await sum(source);
    shop.exec("INSERT INTO lengths VALUES (0.5)");
    const visit = await visitor(report);
    expect(await visit()).toEqual([{ total: 1.5 }]);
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
    const unknown = { name: "Sales", collectionId: world.ids.shared, query: pair() };
    const error = await world.clients.admin.fails(
      questionRoutes.create,
      { body: { ...unknown, visualization: number(keys[1]) } },
      "invalid-request",
    );
    expect(error.message).toMatch(/^The chart of “Sales” has a column as its “Number” from/);
    const original = await save(pair());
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
      number(keys[1]),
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

  /** The names of a draft's answer, read as a draft of a saved question. */
  const draftOver = async (id: string, query: Query, who = world.clients.admin) =>
    (await runResult(who, runRoutes.adHoc, { body: { query, draftOf: id } })).columns.map(
      (column) => column.name,
    );
  const refused = async (id: string, query: Query, visualization: Chart) =>
    (
      await world.clients.admin.fails(
        questionRoutes.update,
        {
          params: { id },
          body: { revision: (await get(id)).revision, query, visualization },
        },
        "invalid-request",
      )
    ).message;
  const outOfDate =
    "The chart of “Sales” has “amount” as its “Number” from an answer that is out of date. Run the question, choose the column again, and save.";

  it("keeps a column chosen from a draft of a question that gave its name away before", async () => {
    const id = await save(world.native("SELECT 20 AS amount"));
    await run(id);
    await edit(id, world.native("SELECT 1 AS rid"));
    await run(id);
    const query = world.native("SELECT 300 AS amount, 4 AS units");
    const [choice] = await draftOver(id, query);
    expect(choice).not.toBe("amount");
    // An answer that is of no question calls it by the name this one may not give again.
    expect((await draft(query)).columns[0]?.name).toBe("amount");
    expect(await refused(id, query, number("amount"))).toBe(outOfDate);
    expect((await get(id)).revision).toBe(2);
    // A new question has not given the name away, and keeps the choice all the same.
    expect(await drawn(await save(query, number(choice)))).toBe(300);
    await edit(id, query, number(choice));
    expect(await drawn(id)).toBe(300);
    expect((await run(id)).columns.map((column) => column.name)).toEqual([choice, "units"]);
    // Read again as a draft, the SQL as saved gives the names it is saved with.
    expect(await draftOver(id, query)).toEqual([choice, "units"]);
  });

  it("gives the second amount a name of its own each time the SQL comes back", async () => {
    const id = await save(world.native("SELECT 1 AS rid"));
    await run(id);
    const [, first] = await draftOver(id, pair());
    await edit(id, pair(), number(first));
    expect(await drawn(id)).toBe(300);
    await edit(id, world.native("SELECT 1 AS rid"), { type: "table", settings: {} });
    await run(id);
    const [, second] = await draftOver(id, pair());
    expect(second).not.toBe(first);
    // The first name was lost with the SQL before and is not given out again. Chosen anew from
    // an old answer of the same SQL, it is carried to the name the column has now.
    await edit(id, pair(), number(first));
    expect((await get(id)).visualization.settings).toEqual({ value: second });
    expect(await drawn(id)).toBe(300);
  });

  it("leaves a lost column missing in a chart that nobody chose it for again", async () => {
    const id = await save(pair());
    const lost = (await run(id)).columns[1]?.name;
    await edit(id, pair(), number(lost));
    await edit(id, world.native("SELECT 1 AS rid"));
    await run(id);
    await edit(id, pair(), number(lost));
    expect((await get(id)).visualization.settings).toEqual({ value: lost });
    expect((await run(id)).columns.map((column) => column.name)).not.toContain(lost);
    expect(await drawn(id)).toMatch(/amount/);
  });

  it("keeps a repeated column chosen in place of a single one of its name", async () => {
    const id = await save(world.native("SELECT 1 AS amount"), number("amount"));
    expect(await drawn(id)).toBe(1);
    await edit(id, pair(), number((await draft(pair())).columns[1]?.name));
    expect(await drawn(id)).toBe(300);
  });

  it("asks for the column again where the SQL changed after it was chosen", async () => {
    const id = await save(world.native("SELECT 1 AS rid"));
    await run(id);
    const changed = world.native("SELECT 300 AS amount, 20 AS amount");
    for (const choice of [
      (await draftOver(id, pair()))[1],
      (await draft(pair())).columns[1]?.name,
    ]) {
      expect(await refused(id, changed, number(choice))).toBe(outOfDate);
      // A name that no part of the chart is drawn from is only left behind.
      const table = { type: "table", settings: { columns: { [choice ?? ""]: { hidden: true } } } };
      await edit(id, changed, table as unknown as Chart);
      await edit(id, world.native("SELECT 1 AS rid"), { type: "table", settings: {} });
      await run(id);
    }
  });

  it("stores the question's own name for a column chosen in another answer of its SQL", async () => {
    const id = await save(pair());
    const own = (await run(id)).columns[1]?.name;
    const other = (await draft(pair())).columns[1]?.name;
    expect(other).not.toBe(own);
    await edit(id, pair(), number(other));
    expect((await get(id)).visualization.settings).toEqual({ value: own });
    expect(await drawn(id)).toBe(300);
  });

  it("keeps a choice through saving a draft of one question as another", async () => {
    const id = await save(world.native("SELECT 20 AS amount"));
    await run(id);
    await edit(id, world.native("SELECT 1 AS rid"));
    await run(id);
    await edit(id, world.native("SELECT 300 AS amount"));
    const kept = (await run(id)).columns[0]?.name;
    const wider = world.native("SELECT 300 AS amount, 4 AS units");
    const [amount] = await draftOver(id, wider);
    expect(amount).toBe(kept);
    expect(await drawn(await save(wider, number(amount)))).toBe(300);
    const [, second] = await draftOver(id, pair());
    expect(await drawn(await save(pair(), number(second)))).toBe(300);
  });

  it("is copied as it was where its column is lost already", async () => {
    const id = await save(pair());
    const own = (await run(id)).columns[1]?.name;
    await edit(id, pair(), number(own));
    await edit(id, world.native("SELECT 1 AS rid"));
    await run(id);
    const { query, visualization } = await get(id);
    expect(visualization).toEqual(number(own));
    const copy = await save(query, visualization as Chart);
    expect(await drawn(id)).toMatch(/amount/);
    expect(await drawn(copy)).toBe(await drawn(id));
  });

  /** A question saved as a new one, as its page sends it: as changed on screen, and which it copies. */
  const asNew = async (
    id: string,
    changed: { query?: Query; visualization?: Chart } = {},
    copyOf: { id?: string; revision?: number } = {},
  ) => {
    const { query, visualization, revision } = await get(id);
    return {
      body: {
        name: "Sales",
        collectionId: world.ids.shared,
        query,
        visualization,
        ...changed,
        copyOf: { id, revision, ...copyOf },
      },
    };
  };
  const saveAsNew = async (...copied: Parameters<typeof asNew>) =>
    (await world.clients.admin.ok(questionRoutes.create, await asNew(...copied))).id;
  /** A question whose chart shows an amount that its SQL gave away, and then gave another. */
  const lostAmount = async (query: Query) => {
    const id = await save(world.native("SELECT 300 AS amount"), number("amount"));
    expect(await drawn(id)).toBe(300);
    await edit(id, world.native("SELECT 1 AS rid"));
    await run(id);
    await edit(id, query);
    expect(await drawn(id)).toMatch(/amount/);
    return id;
  };

  it("stays without a lost column in a copy, whatever else of it was changed", async () => {
    const query = world.native("SELECT 20 AS amount, 4 AS units");
    const id = await lostAmount(query);
    const lost = String(await drawn(id));
    const renamed: Chart = { type: "number", settings: { value: "amount", label: "This month" } };
    // The words name the number by the chart's own label, where it has one.
    const lostMonth = lost.replace("amount", "This month");
    const other = world.native("SELECT 21 AS amount, 4 AS units");
    for (const [changed, missing] of [
      [{}, lost],
      [{ visualization: renamed }, lostMonth],
      [{ query: other }, lost],
      [{ query: other, visualization: renamed }, lostMonth],
    ] as const) {
      const copy = await saveAsNew(id, changed);
      expect(await drawn(copy)).toBe(missing);
      // Nor does a later run or edit of the copy give the name to another column.
      expect(await drawn(copy)).toBe(missing);
      await edit(copy, world.native("SELECT 22 AS amount"));
      expect(await drawn(copy)).toBe(missing);
    }
    // Nor does the copy's SQL, where the question's own does not give the name again.
    const gone = await save(world.native("SELECT 300 AS amount"), number("amount"));
    await run(gone);
    await edit(gone, world.native("SELECT 1 AS rid"));
    await run(gone);
    const regained = await saveAsNew(gone, { query });
    expect(await drawn(regained)).toBe(lost);
    expect(await drawn(regained)).toBe(lost);
    // Chosen again, it is the column of the answer it was chosen in.
    const [chosen] = await draftOver(id, query);
    expect(await drawn(await saveAsNew(id, { visualization: number(chosen) }))).toBe(20);
    const [next] = await draftOver(id, other);
    const changed = { query: other, visualization: number(next) };
    expect(await drawn(await saveAsNew(id, changed))).toBe(21);
    // The names the chart does not hold are free for the copy, as for any new question.
    const free = await saveAsNew(id, { visualization: number("units") });
    expect(await drawn(free)).toBe(4);
  });

  it("stays without a lost column in a copy saved from a draft, which is saved once", async () => {
    const { db } = world.server.services;
    const now = world.server.clock.now().getTime();
    const query = world.native("SELECT 20 AS amount, 4 AS units");
    const id = await lostAmount(query);
    const lost = await drawn(id);
    const waiting = async () => {
      const draftId = newId();
      await db.insert(drafts).values({
        id: draftId,
        userId: (await world.clients.admin.me()).user.id,
        kind: "question",
        document: { version: 1 },
        tool: "draft_question",
        createdAt: new Date(now),
        expiresAt: new Date(now + 24 * 60 * 60_000),
      });
      return draftId;
    };
    const savedAs = async (draftId: string) =>
      (await db.select().from(drafts).where(eq(drafts.id, draftId)))[0]?.publishedId;
    const { body } = await asNew(id);
    const draftId = await waiting();
    const copy = await world.clients.admin.ok(questionRoutes.create, {
      body: { ...body, draftId },
    });
    expect(await drawn(copy.id)).toBe(lost);
    expect(await savedAs(draftId)).toBe(copy.id);
    // Saved already comes before whatever is wrong with the chart sent now.
    const [, choice] = await draftOver(id, pair());
    const stale = { ...body, visualization: number(choice) };
    for (const again of [body, stale]) {
      const { error } = (
        await world.clients.admin.call(questionRoutes.create, { body: { ...again, draftId } })
      ).body as { error: { code: string; details?: unknown } };
      expect(error).toMatchObject({
        code: "conflict",
        details: { draftSaved: true, savedAs: { kind: "question", id: copy.id } },
      });
    }
    // A chart refused leaves its draft as it was, and the next save finishes it.
    const open = await waiting();
    const refusal = await world.clients.admin.fails(
      questionRoutes.create,
      { body: { ...stale, draftId: open } },
      "invalid-request",
    );
    expect(refusal.message).toBe(outOfDate);
    expect(await savedAs(open)).toBeNull();
    const next = await world.clients.admin.ok(questionRoutes.create, {
      body: { ...body, draftId: open },
    });
    expect(await drawn(next.id)).toBe(lost);
    expect(await savedAs(open)).toBe(next.id);
  });

  it("stays without a lost column in a copy of a question that changed since it was read", async () => {
    const id = await lostAmount(world.native("SELECT 20 AS amount, 4 AS units"));
    const { query, revision } = await get(id);
    const mine = { query, visualization: number("amount") };
    // Someone else chose another chart meanwhile. This one was not chosen since it was read.
    await edit(id, world.native("SELECT 5 AS units"), number("units"));
    await run(id);
    expect(await drawn(await saveAsNew(id, mine, { revision }))).toMatch(/amount/);
    // Read as it is now, the question holds no such choice, so it was made in another answer.
    const { admin } = world.clients;
    const now = await asNew(id, mine);
    expect((await admin.fails(questionRoutes.create, now, "invalid-request")).message).toBe(
      outOfDate,
    );
  });

  it("draws in a copy what it drew before its question was run as saved", async () => {
    const id = await save(world.native("SELECT 1 AS rid"));
    await run(id);
    const [, second] = await draftOver(id, pair());
    await edit(id, pair(), number(second));
    expect(await drawn(await saveAsNew(id))).toBe(300);
    expect(await drawn(id)).toBe(300);
    expect(await drawn(await saveAsNew(id))).toBe(300);
  });

  it("draws in a copy a column that only an answer with a filter's value has", async () => {
    const tags = [{ name: "other", kind: "value" as const, type: "number" as const }];
    const id = await save(world.native("SELECT 1 AS sales"));
    await run(id);
    await edit(id, world.native("SELECT 1 AS rid"));
    await run(id);
    const query = world.native("SELECT 20 AS amount [[, {{other}} AS sales]]", tags);
    await edit(id, query);
    await run(id);
    const filtered = (of: string) =>
      runResult(world.clients.admin, runRoutes.question, {
        params: { id: of },
        body: { parameters: { other: 300 }, fresh: true },
      });
    const choice = (await filtered(id)).columns[1]?.name;
    expect(choice).not.toBe("sales");
    const copy = await saveAsNew(id, { visualization: number(choice) });
    expect(await drawn(copy, await filtered(copy))).toBe(300);
    expect(await drawn(copy)).toMatch(/sales/);
    expect(await drawn(copy, await filtered(copy))).toBe(300);
  });

  it("draws in a copy of a dashboard what its own questions drew, and nothing they lost", async () => {
    const { admin } = world.clients;
    const board = await admin.ok(dashboardRoutes.create, {
      body: { name: "Board", collectionId: world.ids.shared },
    });
    const place = { tabId: null, x: 0, w: 12, h: 5, kind: "question" as const };
    const [waiting, lost] = [newId(), newId()];
    const write = async (owned: Record<string, { query: Query; visualization: Chart }>) => {
      const now = await admin.ok(dashboardRoutes.get, { params: { id: board.id } });
      return admin.ok(dashboardRoutes.save, {
        params: { id: board.id },
        body: {
          revision: now.revision,
          name: now.name,
          description: null,
          parameters: [],
          tabs: [],
          cards: [waiting, lost].map((questionId, at) => ({
            ...place,
            id: newId(),
            y: at * 5,
            questionId,
            // A card's own chart names a column of the question by the same key.
            overrides: at === 0 ? { visualization: number(second) } : {},
          })),
          questions: Object.entries(owned).map(([id, question]) => {
            const revision = now.questions.find((each) => each.id === id)?.revision;
            return {
              ...question,
              id,
              name: id,
              description: null,
              ...(revision === undefined ? {} : { revision }),
            };
          }),
        },
      });
    };
    const second = (await draft(pair())).columns[1]?.name;
    const twoAmounts = { query: pair(), visualization: number(second) };
    const amount = (query: Query) => ({ query, visualization: number("amount") });
    await write({ [waiting]: twoAmounts, [lost]: amount(world.native("SELECT 300 AS amount")) });
    await run(lost);
    await write({ [waiting]: twoAmounts, [lost]: amount(world.native("SELECT 1 AS rid")) });
    await run(lost);
    const saved = await write({
      [waiting]: twoAmounts,
      [lost]: amount(world.native("SELECT 20 AS amount, 4 AS units")),
    });
    // Copied before the first question has run, then after.
    for (const { revision } of [saved, saved]) {
      const { dashboard } = await admin.ok(dashboardRoutes.copy, {
        params: { id: board.id },
        body: { revision, name: "Copy", collectionId: world.ids.shared },
      });
      const copied = (name: string) => {
        const id = dashboard.questions.find((each) => each.name === name)?.id;
        if (!id) throw Error("Missing a copied question");
        return id;
      };
      expect(await drawn(copied(waiting))).toBe(300);
      const answered = (await run(copied(waiting))).columns[1]?.name;
      const card = dashboard.cards.find(
        (each) => each.kind === "question" && each.questionId === copied(waiting),
      );
      expect(card).toMatchObject({ overrides: { visualization: number(answered) } });
      expect(await drawn(waiting)).toBe(300);
      expect(await drawn(copied(lost))).toMatch(/amount/);
      expect(await drawn(copied(lost))).toMatch(/amount/);
    }
  });

  it("copies nothing of a question that the person may not see", async () => {
    const { admin, analyst } = world.clients;
    const query = world.native("SELECT 20 AS amount, 4 AS units");
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name: "Mine",
        collectionId: (await admin.me()).user.personalCollectionId,
        query: world.native("SELECT 300 AS amount"),
        visualization: number("amount"),
      },
    });
    await run(id);
    await edit(id, world.native("SELECT 1 AS rid"));
    await run(id);
    await edit(id, query);
    expect(await drawn(id)).toMatch(/amount/);
    // One they may not see, as it is or as it was, and one that is not there are one to them.
    for (const copyOf of [{}, { revision: 1 }, { revision: 99 }, { id: newId() }]) {
      const sent = await asNew(id, {}, copyOf);
      const { id: copy } = await analyst.ok(questionRoutes.create, sent);
      expect(await stored(copy)).toEqual([]);
      expect(await drawn(copy)).toBe(20);
    }
    expect(await drawn(await saveAsNew(id))).toMatch(/amount/);
  });

  it("says nothing of a question that the person may not see", async () => {
    const { admin, analyst } = world.clients;
    const first = world.native("SELECT 20 AS amount");
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name: "Mine",
        collectionId: (await admin.me()).user.personalCollectionId,
        query: first,
      },
    });
    await run(id);
    await edit(id, world.native("SELECT 1 AS rid"));
    await run(id);
    await edit(id, first);
    await run(id);
    // A key kept through an edit is of SQL that nobody sends with it.
    const query = world.native("SELECT 20 AS amount, 4 AS units");
    await edit(id, query);
    const kept = (await run(id)).columns[0]?.name;
    expect(kept).not.toBe("amount");
    const copied = {
      body: { name: "Sales", collectionId: world.ids.shared, query, visualization: number(kept) },
    };
    expect((await analyst.fails(questionRoutes.create, copied, "invalid-request")).message).toBe(
      outOfDate,
    );
    await admin.ok(questionRoutes.create, copied);
    // Nor does a draft of it differ from a draft of no question.
    expect(await draftOver(id, query, analyst)).toEqual(["amount", "units"]);
    expect(await draftOver(newId(), query, analyst)).toEqual(["amount", "units"]);
    expect(await draftOver(id, query)).toEqual([kept, "units"]);
  });

  it("keeps a column that only an answer with a filter's value has, on its question and on a card", async () => {
    const { admin } = world.clients;
    const query = world.native("SELECT 20 AS amount [[, {{other}} AS amount]]", [
      { name: "other", kind: "value", type: "number" },
    ]);
    const id = await save(query);
    expect((await run(id)).columns.map((column) => column.name)).toEqual(["amount"]);
    const filtered = () =>
      runResult(admin, runRoutes.question, {
        params: { id },
        body: { parameters: { other: 300 }, fresh: true },
      });
    const board = await admin.ok(dashboardRoutes.create, {
      body: { name: "Filtered", collectionId: world.ids.shared },
    });
    const card = newId();
    const place = async (visualization: Chart) =>
      admin.ok(dashboardRoutes.save, {
        params: { id: board.id },
        body: {
          revision: (await admin.ok(dashboardRoutes.get, { params: { id: board.id } })).revision,
          name: "Filtered",
          description: null,
          parameters: [{ id: "other", name: "Other", slug: "other", type: "number" }],
          tabs: [],
          cards: [
            {
              id: card,
              kind: "question",
              questionId: id,
              tabId: null,
              x: 0,
              y: 0,
              w: 12,
              h: 5,
              wiring: [{ parameterId: "other", target: { type: "tag", name: "other" } }],
              overrides: { visualization },
            },
          ],
        },
      });
    await place(number("amount"));
    const events = await runEvents(admin, runRoutes.dashboard, {
      params: { id: board.id },
      body: { cardIds: [card], parameters: { other: 300 }, fresh: true },
    });
    const shown = events.find((event) => event.type === "result")?.result;
    const choice = shown?.columns[1]?.name;
    expect(choice).toBe((await filtered()).columns[1]?.name);
    // An answer that is of no question names it otherwise.
    const drafted = (
      await runResult(admin, runRoutes.adHoc, { body: { query, parameters: { other: 300 } } })
    ).columns[1]?.name;
    expect(drafted).not.toBe(choice);
    for (const chosen of [choice, drafted]) {
      const saved = await place(number(chosen));
      expect(saved.cards[0]).toMatchObject({ overrides: { visualization: number(choice) } });
      await edit(id, query, { type: "table", settings: {} });
      await edit(id, query, number(chosen));
      expect((await get(id)).visualization.settings).toEqual({ value: choice });
      expect(await drawn(id, await filtered())).toBe(300);
      // The answer without the value is the question's own, and has no such column.
      expect((await get(id)).resultColumns.map((column) => column.name)).toEqual(["amount"]);
      expect(await drawn(id)).toMatch(/amount.*no longer/);
      expect(await drawn(id, await filtered())).toBe(300);
    }
    // Of other SQL it proves nothing.
    const other = world.native("SELECT 21 AS amount [[, {{other}} AS amount]]", [
      { name: "other", kind: "value", type: "number" },
    ]);
    await edit(id, other, { type: "table", settings: {} });
    await run(id);
    expect(await refused(id, other, number(choice))).toBe(outOfDate);
  });

  it("asks again for a column of an answer that the question gives no more", async () => {
    // Its SQL went away and came back since, so what that answer named is lost.
    const tags = [{ name: "other", kind: "value" as const, type: "number" as const }];
    const query = world.native("SELECT 20 AS amount [[, {{other}} AS amount]]", tags);
    const id = await save(query);
    await run(id);
    const filtered = () =>
      runResult(world.clients.admin, runRoutes.question, {
        params: { id },
        body: { parameters: { other: 300 }, fresh: true },
      });
    const before = (await filtered()).columns[1]?.name;
    await edit(id, world.native("SELECT 1 AS rid"));
    await run(id);
    await edit(id, query);
    await run(id);
    const now = (await filtered()).columns[1]?.name;
    expect(now).not.toBe(before);
    expect(await refused(id, query, number(before))).toBe(outOfDate);
    await edit(id, query, number(now));
    expect(await drawn(id, await filtered())).toBe(300);

    // The table had the column for a while. No value for a variable brings it back.
    const daily = (columns: string) =>
      shop.exec(`DROP VIEW IF EXISTS daily_sales; CREATE VIEW daily_sales AS SELECT ${columns}`);
    daily("1 AS rid");
    const star = world.native("SELECT 20 AS amount, * FROM daily_sales");
    const wide = await save(star);
    await run(wide);
    daily("1 AS rid, 300 AS amount");
    const added = (await draftOver(wide, star))[2];
    daily("1 AS rid");
    expect(await refused(wide, star, number(added))).toBe(outOfDate);
  });

  describe("chosen from an answer with values for the variables of its SQL", () => {
    const given = { other: 300, third: 400 };
    const tags = Object.keys(given).map((name) => ({
      name,
      kind: "value" as const,
      type: "number" as const,
    }));
    const two = "20 AS amount, 10 AS amount";
    const unnamed = '20 AS amount, 10 AS " "';
    /** SQL whose variables each add an output of this name. */
    const adding = (outputs: string, other: string, third: string) =>
      world.native(
        `SELECT ${outputs} [[, {{other}} AS ${other}]] [[, {{third}} AS ${third}]]`,
        tags,
      );
    const amounts = () => adding(two, "amount", "amount");
    const filtered = (id: string) =>
      runResult(world.clients.admin, runRoutes.question, {
        params: { id },
        body: { parameters: given, fresh: true },
      });
    const filteredDraft = (query: Query, draftOf?: string) =>
      runResult(world.clients.admin, runRoutes.adHoc, {
        body: { query, parameters: given, draftOf },
      });
    const nameAt = (result: ResultSet, place: number) => result.columns.at(place)?.name;
    /** The chart draws it before the question ran without values, and after every such run. */
    const staysDrawn = async (id: string, value: number) => {
      expect(await drawn(id, await filtered(id))).toBe(value);
      for (let round = 0; round < 2; round++) {
        await run(id);
        expect(await drawn(id, await filtered(id))).toBe(value);
      }
    };

    it.each([
      [two, "amount", "amount", 3, 400],
      [two, "amount", "amount", 1, 10],
      [two, "sales", "units", 1, 10],
      [two, "sales", "units", 3, 400],
      [two, "sales", "sales", 3, 400],
      [unnamed, "sales", "sales", 3, 400],
      [unnamed, "amount", "units", 2, 300],
      ["20 AS amount", "amount", "amount", 2, 400],
      ["20 AS amount", "sales", "units", 2, 400],
    ])(
      "is kept through runs of %s without them, which add %s and %s: output %i",
      async (outputs, other, third, place, value) => {
        const query = adding(outputs, other, third);
        const choice = nameAt(await filteredDraft(query), place);
        await staysDrawn(await save(query, number(choice)), value);
      },
    );

    it("is kept on the question that gave the answer, and in a draft of its next SQL", async () => {
      const id = await save(amounts());
      for (const [place, value] of [
        [3, 400],
        [2, 300],
      ] as const) {
        await edit(id, amounts(), number(nameAt(await filtered(id), place)));
        await staysDrawn(id, value);
      }
      const next = adding("21 AS amount, 11 AS amount", "amount", "amount");
      await edit(id, next, number(nameAt(await filteredDraft(next, id), 2)));
      await staysDrawn(id, 300);
      // A draft of no question names it otherwise, and the save finds it.
      await edit(id, next, number(nameAt(await filteredDraft(next), 3)));
      expect(nameAt(await filtered(id), 3)).toBe((await get(id)).visualization.settings.value);
      await staysDrawn(id, 400);
    });

    it("is kept beside a column that has its key from the SQL before", async () => {
      const id = await lostAmount(world.native("SELECT 21 AS amount"));
      const query = adding("20 AS amount", "sales", "sales");
      await edit(id, query, number(nameAt(await filteredDraft(query, id), 2)));
      await staysDrawn(id, 400);
    });

    it("is kept on a card whose question had not run without them", async () => {
      const { admin } = world.clients;
      const id = await save(amounts());
      const choice = number(nameAt(await filtered(id), 3));
      const { id: board, revision } = await admin.ok(dashboardRoutes.create, {
        body: { name: "Filtered", collectionId: world.ids.shared },
      });
      const card = newId();
      const names = Object.keys(given);
      const saved = await admin.ok(dashboardRoutes.save, {
        params: { id: board },
        body: {
          revision,
          name: "Filtered",
          description: null,
          parameters: names.map((name) => ({
            id: name,
            name,
            slug: name,
            type: "number" as const,
          })),
          tabs: [],
          cards: [
            {
              id: card,
              kind: "question",
              questionId: id,
              tabId: null,
              x: 0,
              y: 0,
              w: 12,
              h: 5,
              wiring: names.map((name) => ({
                parameterId: name,
                target: { type: "tag" as const, name },
              })),
              overrides: { visualization: choice },
            },
          ],
        },
      });
      expect(saved.cards[0]).toMatchObject({ overrides: { visualization: choice } });
      await run(id);
      const events = await runEvents(admin, runRoutes.dashboard, {
        params: { id: board },
        body: { cardIds: [card], parameters: given, fresh: true },
      });
      const shown = events.find((event) => event.type === "result")?.result;
      expect(shown?.columns[3]?.name).toBe(choice.settings.value);
    });

    it("is kept in a copy, whether the question had run without them or not", async () => {
      const id = await save(amounts(), number(nameAt(await filteredDraft(amounts()), 3)));
      const early = await saveAsNew(id);
      await run(id);
      const late = await saveAsNew(id);
      for (const copy of [early, late]) await staysDrawn(copy, 400);
      await staysDrawn(await saveAsNew(late), 400);
      await staysDrawn(id, 400);
    });

    it("is kept from a draft that found other columns than the question's last run", async () => {
      const daily = (columns: string) =>
        shop.exec(`DROP VIEW IF EXISTS daily_units; CREATE VIEW daily_units AS SELECT ${columns}`);
      daily("1 AS rid");
      const query = world.native(
        "SELECT 20 AS amount, 10 AS amount, * FROM daily_units [[WHERE {{other}} = 300]]",
        tags.slice(0, 1),
      );
      const id = await save(query);
      await run(id);
      daily("1 AS rid, 2 AS units");
      await edit(id, query, number((await draftOver(id, query))[1]));
      expect(await drawn(id)).toBe(10);
      expect(await drawn(id)).toBe(10);
    });

    describe("where a view it reads changed", () => {
      const shows = (columns: string) =>
        shop.exec(`DROP VIEW IF EXISTS daily_parts; CREATE VIEW daily_parts AS SELECT ${columns}`);
      const query = () =>
        world.native(
          "SELECT 20 AS amount, 10 AS amount, * FROM daily_parts [[WHERE {{other}} = 300]]",
          tags.slice(0, 1),
        );
      const filtered = (id: string) =>
        runResult(world.clients.admin, runRoutes.question, {
          params: { id },
          body: { parameters: { other: 300 }, fresh: true },
        });
      const orders = [["with a value"], ["without one"]] as const;
      /** Both kinds of run, the first of them the one named. */
      const both = async (id: string, first: string) => {
        const kinds = first === "with a value" ? [filtered, run] : [run, filtered];
        const results = [];
        for (const each of kinds) results.push(await each(id));
        return results;
      };

      it.each(orders)("is kept from the first run that saw it, one %s", async (first) => {
        shows("1 AS rid");
        const id = await save(query());
        await run(id);
        shows("1 AS rid, 2 AS units");
        const [seen] = await both(id, first);
        // Chosen before any other run had seen the view.
        const other = await save(query());
        shows("1 AS rid");
        await run(other);
        shows("1 AS rid, 2 AS units");
        const early = first === "with a value" ? await filtered(other) : await run(other);
        for (const [question, result] of [
          [id, seen],
          [other, early],
        ] as const) {
          if (!result) throw Error("Missing the first run");
          await edit(question, query(), number(nameAt(result, 1)));
          expect(await drawn(question, await filtered(question))).toBe(10);
          for (let round = 0; round < 2; round++) {
            expect(await drawn(question)).toBe(10);
            expect(await drawn(question, await filtered(question))).toBe(10);
          }
        }
      });

      it.each(orders)(
        "is lost with the columns before, also once they are back: seen first by a run %s",
        async (first) => {
          shows("1 AS rid");
          const id = await save(query());
          const choice = number(nameAt(await run(id), 1));
          await edit(id, query(), choice);
          const missing = async () => {
            const results = await both(id, first);
            for (const result of results) expect(await drawn(id, result)).toMatch(/no longer/);
            // One name for the place, whichever run is asked.
            expect(new Set(results.map((result) => nameAt(result, 1))).size).toBe(1);
          };
          shows("1 AS rid, 2 AS units");
          await missing();
          await store(id, await stored(id), { type: "table", settings: {} });
          expect(await refused(id, query(), choice)).toBe(outOfDate);
          await store(id, await stored(id), choice);
          const copy = await saveAsNew(id);
          shows("1 AS rid");
          await missing();
          await missing();
          for (const result of [await filtered(copy), await run(copy)])
            expect(await drawn(copy, result)).toMatch(/no longer/);
          // Chosen again it stays, and other columns between do not bring the first back.
          await edit(id, query(), number(nameAt(await filtered(id), 1)));
          expect(await drawn(id)).toBe(10);
          expect(await drawn(id, await filtered(id))).toBe(10);
        },
      );

      it("is kept where only an answer with a value names a column twice", async () => {
        const one = world.native(
          "SELECT 20 AS amount [[, {{other}} AS amount]], * FROM daily_parts",
          tags.slice(0, 1),
        );
        shows("1 AS amount");
        const id = await save(one);
        await run(id);
        shows("1 AS units");
        await edit(id, one, number(nameAt(await filtered(id), 1)));
        for (let round = 0; round < 2; round++) {
          expect(await drawn(id, await filtered(id))).toBe(300);
          await run(id);
        }
        expect((await get(id)).resultColumns.map((column) => column.name)).toEqual([
          "amount",
          "units",
        ]);
      });

      it("is shown to a visitor where the review saw it first", async () => {
        // Names the question lost once are given keys, a published column's too.
        const id = await save(world.native("SELECT 300 AS amount, 5 AS sales"));
        await run(id);
        await edit(id, world.native("SELECT 1 AS rid"));
        await run(id);
        shows("1 AS rid");
        const parts = world.native(
          "SELECT 20 AS amount, * FROM daily_parts [[WHERE {{other}} = 300]]",
          tags.slice(0, 1),
        );
        await edit(id, parts);
        await run(id);
        shows("1 AS rid, 2 AS sales");
        const visit = await visitor(id);
        const before = await visit();
        expect(before).toHaveLength(1);
        expect(Object.values(before[0] ?? {})).toEqual([20, 1, 2]);
        await run(id);
        expect(await visit()).toEqual(before);
      });
    });

    it.each(
      [two, "20 AS amount"].flatMap((outputs) =>
        ["1 AS rid", "1 AS amount, 2 AS rid", "1 AS amount"].flatMap((between) =>
          [true, false].map((ran) => ({ outputs, between, ran })),
        ),
      ),
    )(
      "is lost once SQL of $outputs gave way to $between (run: $ran) and came back",
      async ({ outputs, between, ran }) => {
        const query = adding(outputs, "amount", "amount");
        const id = await save(query);
        const names = async () => nameAt(await filtered(id), -1);
        const before = [await names()];
        await run(id);
        before.push(await names());
        await edit(id, world.native(`SELECT ${between}`));
        if (ran) await run(id);
        await edit(id, query);
        const after = [await names()];
        await run(id);
        after.push(await names());
        // One name through each stay of the SQL, and another in the next.
        expect(new Set(before).size).toBe(1);
        expect(new Set(after).size).toBe(1);
        expect(after[0]).not.toBe(before[0]);
      },
    );
  });

  it("is kept with a question of a dashboard's own, on the draft and once saved", async () => {
    const { admin } = world.clients;
    const board = await admin.ok(dashboardRoutes.create, {
      body: { name: "Board", collectionId: world.ids.shared },
    });
    const tab = newId();
    const place = { tabId: tab, x: 0, y: 0, w: 12, h: 6 };
    const id = newId();
    const card = { ...place, id: newId(), kind: "question" as const, questionId: id };
    const write = async (
      question: { query: Query; visualization: Chart; revision?: number },
      visualization?: Chart,
    ) =>
      admin.ok(dashboardRoutes.save, {
        params: { id: board.id },
        body: {
          revision: (await admin.ok(dashboardRoutes.get, { params: { id: board.id } })).revision,
          name: "Board",
          description: null,
          parameters: [],
          tabs: [{ id: tab, name: "All" }],
          cards: [{ ...card, ...(visualization ? { overrides: { visualization } } : {}) }],
          questions: [{ id, name: "Sales", description: null, ...question }],
        },
      });
    const table = { type: "table", settings: {} };
    const [first] = (await draft(pair())).columns.slice(1);
    // The card has a chart of its own, chosen from the same draft.
    const saved = await write({ query: pair(), visualization: table }, number(first?.name));
    const own = (await run(id)).columns[1]?.name;
    expect(own).not.toBe(first?.name);
    expect(saved.cards[0]).toMatchObject({ overrides: { visualization: number(own) } });
    await write({
      query: pair(),
      visualization: number(first?.name),
      revision: (await get(id)).revision,
    });
    expect(await drawn(id)).toBe(300);
    await write({
      query: world.native("SELECT 1 AS rid"),
      visualization: table,
      revision: (await get(id)).revision,
    });
    await run(id);

    const [, second] = await draftOver(id, pair());
    const events = await runEvents(admin, runRoutes.dashboard, {
      params: { id: board.id },
      body: {
        cardIds: [card.id],
        draft: {
          parameters: [],
          cards: [{ id: card.id, questionId: id, query: pair(), wiring: [] }],
        },
      },
    });
    const shown = events.find((event) => event.type === "result")?.result;
    expect(shown?.columns[1]?.name).toBe(second);
    const { revision } = await get(id);
    const swapped = world.native("SELECT 300 AS amount, 20 AS amount");
    await expect(
      write({ query: swapped, visualization: number(second), revision }),
    ).rejects.toThrow(/out of date/);
    await expect(
      write({ query: swapped, visualization: table, revision }, number(second)),
    ).rejects.toThrow(/out of date/);
    await write({ query: pair(), visualization: number(first?.name), revision });
    expect((await get(id)).visualization.settings).toEqual({ value: second });
    expect(await drawn(id)).toBe(300);
  });

  it("is held to its question by the first save of a dashboard too, which makes nothing it refuses", async () => {
    const { admin } = world.clients;
    const chosen = number((await draft(pair())).columns[1]?.name);
    const table = { type: "table", settings: {} };
    const make = (id: string, query: Query, questionChart: Chart, visualization: Chart) =>
      admin.call(dashboardRoutes.create, {
        body: {
          name: "Made whole",
          description: null,
          collectionId: world.ids.shared,
          parameters: [],
          tabs: [],
          cards: [
            {
              id: newId(),
              tabId: null,
              kind: "question",
              questionId: id,
              x: 0,
              y: 0,
              w: 12,
              h: 6,
              overrides: { visualization },
            },
          ],
          questions: [
            { id, name: "Sales", description: null, query, visualization: questionChart },
          ],
        },
      });
    const kept = newId();
    const made = await make(kept, pair(), chosen, chosen);
    const own = (await run(kept)).columns[1]?.name;
    expect(own).not.toBe(chosen.settings.value);
    expect(made).toMatchObject({
      status: 200,
      body: { revision: 1, cards: [{ overrides: { visualization: number(own) } }] },
    });
    expect(await drawn(kept)).toBe(300);

    const swapped = world.native("SELECT 300 AS amount, 20 AS amount");
    // Whether the question's chart was drawn from the older answer, or only the card's.
    for (const [questionChart, cardChart] of [
      [chosen, table],
      [table, chosen],
    ] as const) {
      const id = newId();
      expect(await make(id, swapped, questionChart, cardChart)).toMatchObject({
        status: 400,
        body: { error: { code: "invalid-request", message: outOfDate } },
      });
      await admin.fails(questionRoutes.get, { params: { id } }, "not-found");
    }
  });

  it("shows a visitor the column chosen before the question ran as saved", async () => {
    const other = await save(world.native("SELECT 20 AS amount"));
    await run(other);
    await edit(other, world.native("SELECT 1 AS rid"));
    await run(other);
    const query = world.native("SELECT 300 AS amount, 4 AS units");
    const [choice] = await draftOver(other, query);
    expect(choice).not.toBe("amount");
    const id = await save(query, number(choice));
    const link = await makeLink(world.clients.admin, { kind: "question", id });
    const guest = world.server.client();
    const page = await guest.ok(visitorRoutes.page, {}, link.options);
    const result = await answer(guest, link, page.publicationId, page.cards[0]?.id ?? "");
    if (typeof result === "string") throw Error(result);
    expect(await drawn(id, result)).toBe(300);
    expect(await drawn(id)).toBe(300);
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
  });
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

  /** Does `work` with answers cut after two rows. */
  const cut = async (work: () => Promise<void>) => {
    const { limits } = world.server.services.pipeline;
    const { maxRows } = limits;
    limits.maxRows = 2;
    try {
      await work();
    } finally {
      limits.maxRows = maxRows;
    }
  };

  it.each([
    ["text between numbers", "daily", "1, '0008', 2", "0008", "integer"],
    ["text before numbers", "nightly", "'0007', '0008', 1, 2", "0008", "integer"],
    ["numbers before text", "weekly", "1, 2, '0007', '0008'", "2", "text"],
  ])("is shown to a visitor wherever its rows sort: %s", async (_, table, values, shown, moved) => {
    shop.exec(`CREATE TABLE ${table} (id INTEGER, rank INTEGER, amount)`);
    for (const [index, value] of values.split(", ").entries())
      shop.exec(`INSERT INTO ${table} VALUES (${index + 1}, ${index + 1}, ${value})`);
    /** Sorts the rows whose value the database stores as this first. */
    const first = (kind: string) =>
      shop.exec(`UPDATE ${table} SET rank = id + 10 * (typeof(amount) <> '${kind}')`);
    await cut(async () => {
      const source = await save(world.native(`SELECT id, amount FROM ${table} ORDER BY rank`));
      expect((await run(source)).truncated).toBe(true);
      const report = await save(
        on(source, { fields: [col("amount")], filters: [call("=", [col("id"), lit(2)])] }),
      );
      const before = await outcome(report);
      expect(String((before as { amount: unknown }[])[0]?.amount)).toBe(shown);
      expect(await (await visitor(report))()).toEqual(before);
      // Neither the review nor the next run sees more than the rows moved first, nor forgets.
      first(moved);
      const later = await visitor(report);
      const own = await visitor(source);
      const text = [{ amount: shown }];
      expect(await later()).toEqual(text);
      await run(source);
      expect((await get(source)).resultColumns[1]).toMatchObject({
        baseType: "unknown",
        mixed: true,
      });
      expect(await outcome(report)).toEqual(text);
      expect(await later()).toEqual(text);
      first(moved === "text" ? "integer" : "text");
      expect(await (await visitor(report))()).toEqual(text);
      expect(await outcome(report)).toEqual(text);
      // The SQL's own answer shows each value as written, whichever rows it holds.
      for (const row of (await own()) as { amount: unknown }[])
        expect(row.amount).toBeTypeOf("string");
      // Nothing is computed from it, whichever rows the answer holds.
      expect(await outcome(await sum(source))).toMatch(/Sales.*amount.*more than one kind/);
    });
  });

  const wide = "9007199254740993";
  /** What a column is known to hold once an answer of one row was read of each value, in this order. */
  const learned = async (name: string, values: string[]) => {
    const ids = values.map((_, index) => index + 1);
    shop.exec(`CREATE TABLE ${name} (id INTEGER, rank INTEGER, amount)`);
    for (const id of ids) shop.exec(`INSERT INTO ${name} VALUES (${id}, 0, ${values[id - 1]})`);
    const source = await save(world.native(`SELECT id, amount FROM ${name} ORDER BY rank`));
    await cut(async () => {
      world.server.services.pipeline.limits.maxRows = 1;
      for (const id of ids) {
        shop.exec(`UPDATE ${name} SET rank = (id <> ${id})`);
        expect((await run(source)).truncated).toBe(true);
      }
    });
    const [, column] = (await get(source)).resultColumns;
    return { source, kind: column?.baseType, mixed: column?.mixed === true };
  };

  const mix = { kind: "unknown", mixed: true };
  it.each([
    ["wide_half", "a number that needs its digits and a fraction", [wide, "0.5"], mix],
    ["wide_small_half", "the same with a small number between", [wide, "1", "0.5"], mix],
    ["wide_none_half", "the same with no value between", [wide, "NULL", "0.5"], mix],
    ["wide_small", "whole numbers of any width", [wide, "1"], { kind: "integer", mixed: false }],
    [
      "one_none_half",
      "a whole number, none and a fraction",
      ["1", "NULL", "0.5"],
      { kind: "float", mixed: false },
    ],
    ["one_time", "a number and a time", ["1", "'2026-01-02 03:04:05'"], mix],
    ["one_none_text", "a number, none and a text", ["1", "NULL", "'0008'"], mix],
  ])(
    "is known the same whichever cut answer came first: %s, %s",
    async (table, _, values, kind) => {
      for (const [name, order] of [
        [table, values],
        [`${table}_back`, values.toReversed()],
      ] as const) {
        const { source, ...known } = await learned(name, order);
        expect(known).toEqual(kind);
        for (const [index, value] of order.entries()) {
          const one = await save(
            on(source, {
              fields: [col("amount")],
              filters: [call("=", [col("id"), lit(index + 1)])],
            }),
          );
          const [row] = (await outcome(one)) as { amount: unknown }[];
          expect(String(row?.amount).toUpperCase()).toBe(value.replaceAll("'", ""));
        }
      }
    },
  );

  it("needs its digits no more once a whole answer holds no such number", async () => {
    const { source } = await learned("wide_gone", [wide, "2"]);
    shop.exec("UPDATE wide_gone SET amount = 1 WHERE id = 1");
    await run(source);
    shop.exec("UPDATE wide_gone SET amount = 0.5 WHERE id = 1");
    await cut(async () => {
      world.server.services.pipeline.limits.maxRows = 1;
      shop.exec("UPDATE wide_gone SET rank = id");
      await run(source);
    });
    expect((await get(source)).resultColumns[1]).toMatchObject({ baseType: "float" });
    expect(await outcome(await sum(source))).toEqual([{ total: 2.5 }]);
  });

  it("is of one kind again once a whole answer or other SQL says so", async () => {
    shop.exec("CREATE TABLE yearly (amount); INSERT INTO yearly VALUES ('0008'), (1), (2)");
    const query = world.native("SELECT amount FROM yearly");
    const source = await save(query);
    await run(source);
    const total = await save(on(source, { fields: [col("amount")] }));
    shop.exec("DELETE FROM yearly WHERE amount = '0008'; INSERT INTO yearly VALUES (3)");
    await cut(async () => {
      await run(source);
      expect((await get(source)).resultColumns[0]).toMatchObject({ mixed: true });
      const copy = await save(world.native("SELECT amount FROM yearly ORDER BY amount"));
      await run(copy);
      expect(await outcome(await sum(copy))).toEqual([{ total: 6 }]);
    });
    await run(source);
    expect((await get(source)).resultColumns[0]).toMatchObject({ baseType: "integer" });
    expect((await get(source)).resultColumns[0]).not.toHaveProperty("mixed");
    expect(await outcome(await sum(source))).toEqual([{ total: 6 }]);
    expect(await outcome(total)).toEqual([{ amount: 1 }, { amount: 2 }, { amount: 3 }]);
  });

  it("is not what a column that held no value is taken for", async () => {
    shop.exec("CREATE TABLE unpaid (amount); INSERT INTO unpaid VALUES (NULL), (NULL), (NULL)");
    const source = await save(world.native("SELECT amount FROM unpaid"));
    await cut(async () => {
      await run(source);
      expect((await get(source)).resultColumns[0]).toMatchObject({ baseType: "unknown" });
      shop.exec("UPDATE unpaid SET amount = rowid");
      await run(source);
      expect(await outcome(await sum(source))).toEqual([{ total: 6 }]);
    });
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

  it("stays lost where the SQL that lost it was edited again and waits for a run", async () => {
    const source = await save(world.native("SELECT 1 AS rid, 300 AS amount"));
    await run(source);
    const middle = await save(on(source));
    const total = await sum(middle);
    await edit(source, world.native("SELECT 1 AS rid"));
    await run(source);
    expect(await outcome(total)).toMatch(/amount.*missing/);
    await edit(source, world.native("SELECT 2 AS rid"));
    await edit(middle, world.native("SELECT 1 AS rid, 20 AS amount"));
    await run(middle);
    expect(await outcome(total)).toMatch(/amount.*missing/);
    expect((await file(total, "csv"))[0]).toBe(422);
  });

  /** A builder over SQL that gained a column after the builder was saved, and never ran by itself. */
  const gained = async () => {
    const source = await save(world.native("SELECT 1 AS rid"));
    await run(source);
    const middle = await save(on(source));
    await edit(source, world.native("SELECT 1 AS rid, 300 AS amount"));
    await run(source);
    return { source, middle };
  };
  const draftTotal = (middle: string) =>
    runResult(world.clients.admin, runRoutes.adHoc, {
      body: {
        query: on(middle, {
          aggregations: [{ name: "total", expr: call("sum", [col("amount")]) }],
        }),
      },
    });

  it.each([
    ["a question built on it", async (_: string, total: string) => outcome(total)],
    ["a file of a question built on it", async (_: string, total: string) => file(total, "csv")],
    ["a file of its own", async (middle: string) => file(middle, "csv")],
    ["a draft built on it", async (middle: string) => draftTotal(middle)],
  ])("stays lost where only %s showed it", async (_, show) => {
    for (const between of ["nothing", "a run", "a run of another question", "an edit"]) {
      const { source, middle } = await gained();
      const total = await sum(middle);
      const others = await sum(middle, "rid");
      await show(middle, total);
      await edit(source, world.native("SELECT 1 AS rid"));
      await run(source);
      expect(await outcome(total)).toMatch(/amount.*missing/);
      if (between === "a run") await run(middle);
      if (between === "a run of another question")
        expect(await outcome(others)).toEqual([{ total: 1 }]);
      if (between === "an edit") await edit(middle, on(source, { limit: 5 }));
      await edit(middle, world.native("SELECT 1 AS rid, 20 AS amount"));
      const [, replacement] = (await run(middle)).columns;
      expect(await outcome(total)).toMatch(/amount.*missing/);
      expect((await file(total, "csv"))[0]).toBe(422);
      if (!replacement) throw Error("Missing replacement");
      expect(await outcome(await sum(middle, replacement.name))).toEqual([{ total: 20 }]);
    }
  });

  it("is noted by a run of another question, which takes none away, and by no visitor", async () => {
    const { source, middle } = await gained();
    const names = async () => (await get(middle)).resultColumns.map((column) => column.name);
    const visit = await visitor(middle);
    const before = await stored(middle);
    expect(await visit()).toEqual([{ rid: 1, amount: 300 }]);
    expect(await stored(middle)).toEqual(before);
    await outcome(await sum(middle));
    expect(await names()).toEqual(["rid", "amount"]);
    expect((await get(middle)).revision).toBe(1);
    await edit(source, world.native("SELECT 1 AS rid, 5 AS units"));
    await run(source);
    await outcome(await sum(middle, "units"));
    expect(await names()).toEqual(["rid", "units", "amount"]);
    // The question's own answer tells what it no longer gives.
    await run(middle);
    expect(await names()).toEqual(["rid", "units"]);
  });

  it("is given up where a run of another question adds more than a question may hold", async () => {
    const { middle } = await gained();
    const [rid] = await stored(middle).then(previousColumns);
    if (!rid) throw Error("Missing the first column");
    const past = Array.from({ length: 1999 }, (_, i) => ({ ...rid, name: `past_${i}` }));
    await store(middle, [rid, ...past]);
    expect(await outcome(await sum(middle))).toEqual([{ total: 300 }]);
    const now = await stored(middle);
    expect(previousColumns(now).map((column) => column.name)).toEqual(["rid", "amount"]);
    expect(reservations(now).retiredNames).toHaveLength(1999);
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

/** Runs that hold what they read of a question while another run of the same revision stores more. */
describe("what two runs at the same time saw", () => {
  /** Starts a run of a question that has its answer, and ends once let go: the question's outcome. */
  const paused = async (
    id: string,
    point: "afterNormalize" | "afterCompile" = "afterNormalize",
  ) => {
    const arrived = opening();
    const gate = opening();
    let waiting = true;
    world.server.services.pipeline.hooks.add(point, async (view) => {
      if (!waiting || view.questionId !== id) return undefined;
      waiting = false;
      arrived.open();
      await gate.promise;
      return undefined;
    });
    const first = outcome(id);
    await Promise.race([
      arrived.promise,
      first.then((ended) => {
        throw Error(`The run did not wait: ${JSON.stringify(ended)}`);
      }),
    ]);
    return () => {
      gate.open();
      return first;
    };
  };
  const names = async (id: string) => (await get(id)).resultColumns.map((column) => column.name);
  /** SQL that gives what its table has, and a builder on it, each run once while that was `rid`. */
  const growing = async (table: string) => {
    shop.exec(`CREATE TABLE ${table} (rid INTEGER); INSERT INTO ${table} VALUES (1)`);
    const source = await save(world.native(`SELECT * FROM ${table}`));
    await run(source);
    const middle = await save(on(source));
    await run(middle);
    const gain = async (column: string, value: number) => {
      shop.exec(
        `ALTER TABLE ${table} ADD COLUMN ${column}; UPDATE ${table} SET ${column} = ${value}`,
      );
      await run(source);
    };
    const lose = async (column: string) => {
      shop.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      await run(source);
    };
    return { source, middle, gain, lose };
  };

  it("is given up of a builder by its own answer only where the answer saw it go", async () => {
    const { middle, gain, lose } = await growing("purse");
    await gain("amount", 300);
    const total = await sum(middle);
    await outcome(total);
    await lose("amount");
    const end = await paused(middle);
    await gain("units", 4);
    const units = await sum(middle, "units");
    await outcome(units);
    await end();
    expect(await names(middle)).toEqual(["rid", "units"]);
    expect(await outcome(units)).toEqual([{ total: 4 }]);
    await edit(middle, world.native("SELECT 1 AS rid, 20 AS amount"));
    await run(middle);
    expect(await outcome(total)).toMatch(/amount.*missing/);
  });

  it("does not bring back to a builder a name it gave up meanwhile", async () => {
    const { middle, gain, lose } = await growing("chest");
    await gain("amount", 300);
    await run(middle);
    const total = await sum(middle);
    await gain("tax", 5);
    const end = await paused(total);
    await lose("amount");
    await run(middle);
    expect(await names(middle)).toEqual(["rid", "tax"]);
    await end();
    expect(await names(middle)).toEqual(["rid", "tax"]);
    expect(await outcome(await sum(middle, "tax"))).toEqual([{ total: 5 }]);
  });

  it("is kept however often others write between, and where an edit asked before it was noted", async () => {
    const { middle, gain, lose } = await growing("drawer");
    await gain("amount", 300);
    const total = await sum(middle);
    const end = await paused(total);
    await lose("amount");
    const [rid] = previousColumns(await stored(middle));
    if (!rid) throw Error("Missing the first column");
    const { db } = world.server.services;
    const begin = db.transaction.bind(db);
    let others = 0;
    const spy = vi.spyOn(db, "transaction").mockImplementation(async (work, options) => {
      const { stack } = new Error();
      // Another run writes before each try of this one to keep what it saw.
      if (stack?.includes("keepColumns"))
        await store(middle, [rid, { ...rid, name: `other_${++others}` }]);
      // The edit has asked what was lost, and has not locked the question.
      else if (others === 0 && stack?.includes("treeChange")) await end();
      return begin(work, options);
    });
    try {
      await edit(middle, world.native("SELECT 1 AS rid, 20 AS amount"));
    } finally {
      spy.mockRestore();
    }
    expect(others).toBe(1);
    await run(middle);
    expect(await outcome(total)).toMatch(/amount.*missing/);
    expect((await file(total, "csv"))[0]).toBe(422);
  });

  it.each([
    ["never", "vault"],
    ["without it", "cellar"],
  ])(
    "is given up of SQL that had run %s, where only the first to be stored gave it",
    async (ran, table) => {
      const gain = (value: number) =>
        shop.exec(`ALTER TABLE ${table} ADD COLUMN amount; UPDATE ${table} SET amount = ${value}`);
      shop.exec(`CREATE TABLE ${table} (rid INTEGER); INSERT INTO ${table} VALUES (1)`);
      const source = await save(world.native(`SELECT * FROM ${table}`));
      if (ran !== "never") await run(source);
      gain(300);
      const end = await paused(source, "afterCompile");
      await run(source);
      const total = await sum(source);
      expect(await outcome(total)).toEqual([{ total: 300 }]);
      shop.exec(`ALTER TABLE ${table} DROP COLUMN amount`);
      expect(await end()).toEqual([{ rid: 1 }]);
      gain(20);
      await run(source);
      expect(await outcome(total)).toMatch(/amount.*missing/);
      expect((await file(total, "csv"))[0]).toBe(422);
    },
  );

  it.each([
    ["the only one of its name", "safe", "SELECT * FROM safe"],
    ["one of two of its name", "chute", "SELECT 7 AS amount, * FROM chute"],
  ])("is given up of SQL where only the last to be stored gave it: %s", async (_, view, text) => {
    const shows = (columns: string) =>
      shop.exec(`DROP VIEW IF EXISTS ${view}; CREATE VIEW ${view} AS SELECT 1 AS rid${columns}`);
    shows("");
    const source = await save(world.native(text));
    await run(source);
    shows(", 300 AS amount");
    const end = await paused(source);
    shows(", 4 AS units");
    await run(source);
    const [row] = (await end()) as Record<string, unknown>[];
    const chosen = Object.entries(row ?? {}).find(([, value]) => value === 300)?.[0];
    if (!chosen) throw Error("Missing the column");
    shows(", 20 AS amount");
    for (let round = 0; round < 2; round++) {
      const held = await names(source);
      expect(held).toHaveLength(Object.keys(row ?? {}).length);
      expect(held).not.toContain(chosen);
      await expect(sum(source, chosen)).rejects.toThrow();
      await run(source);
    }
  });

  it.each([
    ["one name each", "SELECT 1 AS rid, 300 AS amount", []],
    ["the same name twice", "SELECT 20 AS amount, 300 AS amount", []],
    [
      "a variable",
      "SELECT 20 AS amount, 300 AS amount [[, {{other}} AS amount]]",
      [{ name: "other", kind: "value" as const, type: "number" as const }],
    ],
  ])("changes nothing where the answers give the same names: %s", async (_, text, tags) => {
    const source = await save(world.native(text, tags));
    const first = await paused(source);
    const second = await paused(source);
    const { columns } = await run(source);
    const amount = columns[1]?.name;
    const before = await stored(source);
    await first();
    await second();
    expect(await stored(source)).toEqual(before);
    await edit(source, world.native(text, tags), number(amount));
    expect(await drawn(source)).toBe(300);
  });

  it.each([
    [
      "two cut answers",
      "tallies",
      "(9007199254740993), (0.5)",
      "UPDATE tallies SET amount = -amount",
    ],
    [
      "a whole answer and a cut one",
      "tolls",
      "(0.5)",
      "INSERT INTO tolls VALUES (9007199254740993)",
    ],
  ])("is joined where each saw values of another kind: %s", async (_, table, values, change) => {
    const { limits } = world.server.services.pipeline;
    const { maxRows } = limits;
    shop.exec(`CREATE TABLE ${table} (amount); INSERT INTO ${table} VALUES ${values}`);
    const source = await save(world.native(`SELECT amount FROM ${table} ORDER BY amount DESC`));
    try {
      limits.maxRows = 1;
      const end = await paused(source);
      shop.exec(change);
      await run(source);
      await end();
    } finally {
      limits.maxRows = maxRows;
    }
    expect((await get(source)).resultColumns[0]).toMatchObject({
      baseType: "unknown",
      mixed: true,
    });
  });

  it("is not written to a question that was edited meanwhile", async () => {
    const { middle, gain } = await growing("coffer");
    await gain("amount", 300);
    const end = await paused(await sum(middle));
    await edit(middle, world.native("SELECT 1 AS rid, 4 AS units"));
    await run(middle);
    await end();
    expect(await names(middle)).toEqual(["rid", "units"]);
  });
});
