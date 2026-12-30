import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  columnExprSchema,
  datasourceRoutes,
  metadataFrom,
  publicLinkRoutes,
  type Query,
  questionRoutes,
  resultRows,
  runRoutes,
  type Stage,
  type StructuredQuery,
  visitorRoutes,
} from "@novi/core";
import { replacePart, scope, sentence, suggestName } from "@novi/query";
import { builtinVisualizations, createVisualizationRegistry, drawVisualization } from "@novi/viz";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

let world: SampleWorld;
let sqlite: DatabaseSync;
let database: FreshDatabase | undefined;
let postgres: pg.Client | undefined;
let remote: string;
beforeAll(async () => {
  world = await buildSampleWorld({ engines: builtinEngines() });
  const { admin } = world.clients;
  await sharing(admin);
  sqlite = new DatabaseSync(world.samplePath);
  const daily =
    "CREATE TABLE daily (rid INTEGER, orders INTEGER, refunds INTEGER); INSERT INTO daily VALUES (1,120,8),(2,180,12)";
  sqlite.exec(daily);
  if (hasPostgres) {
    database = await freshDatabase();
    postgres = new pg.Client({ connectionString: database.url });
    await postgres.connect();
    await postgres.query(daily);
    const url = new URL(database.url);
    const { id } = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Sales",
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
    });
    await world.server.services.jobs.runDue();
    remote = id;
  }
});
afterAll(async () => {
  await world?.stop();
  sqlite?.close();
  await postgres?.end();
  await database?.drop();
});

const save = async (name: string, query: Query) =>
  (
    await world.clients.admin.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;
const get = (id: string) => world.clients.admin.ok(questionRoutes.get, { params: { id } });
const ask = (id: string) => ({ params: { id }, body: { fresh: true } });
const refresh = (id: string) => runResult(world.clients.admin, runRoutes.question, ask(id));
const edit = async (id: string, query: Query) =>
  world.clients.admin.ok(questionRoutes.update, {
    params: { id },
    body: { query, revision: (await get(id)).revision },
  });

async function check(id: string, total: number | null) {
  const events = await runEvents(world.clients.admin, runRoutes.question, ask(id));
  const result = events.find((e) => e.type === "result")?.result;
  const failure = events.find((e) => e.type === "error")?.error;
  const file = await rawRequest(world.server, world.clients.admin, runRoutes.downloadQuestion, {
    params: { id },
    body: { revision: (await get(id)).revision, format: "csv" },
  });
  const csv = await file.text();
  if (total === null) {
    expect.soft(result && resultRows(result)).toBeUndefined();
    expect.soft(failure?.code).toBe("invalid-query");
    expect.soft(file.status).toBe(422);
    expect.soft(csv).toContain("invalid-query");
  } else {
    expect(result ? resultRows(result) : failure).toEqual([{ sales: total }]);
    expect(file.status).toBe(200);
    expect(csv).toBe(`Total sales\r\n${total}\r\n`);
  }
}
async function visitor(id: string) {
  const link = await makeLink(world.clients.admin, { kind: "question", id });
  const guest = world.server.client();
  const page = await guest.ok(visitorRoutes.page, {}, link.options);
  return () => {
    world.server.clock.advance(61_000);
    return answer(guest, link, page.publicationId, page.cards[0]?.id ?? "");
  };
}

for (const engine of ["sqlite", "postgres"]) {
  describe.skipIf(engine === "postgres" && !hasPostgres)(engine, () => {
    const source = () => (engine === "postgres" ? remote : world.ids.source);
    const native = (text: string): Query => ({ ...world.native(text), datasourceId: source() });
    const built = (questionId: string, stage: Stage): Query => ({
      ...world.table("daily"),
      datasourceId: source(),
      source: { type: "question", questionId },
      stages: [stage],
    });
    const total = (id: string, name: string) =>
      save(
        "Sales",
        built(id, {
          aggregations: [
            { name: "sales", displayName: "Total sales", expr: call("sum", [col(name)]) },
          ],
        }),
      );
    const change = async (sold: string, refunded = "rid AS key") => {
      const sql = `DROP VIEW IF EXISTS sold; DROP VIEW IF EXISTS refunded;
        CREATE VIEW sold AS SELECT ${sold} FROM daily;
        CREATE VIEW refunded AS SELECT ${refunded} FROM daily`;
      if (engine === "sqlite") sqlite.exec(sql);
      else await postgres?.query(sql);
    };

    for (const survivor of ["sales", "refunds", "neither"]) {
      it(`retires the single amount after ambiguity even if ${survivor} survives`, async () => {
        const sales = "rid,orders AS amount",
          refunds = "rid AS key,refunds AS amount";
        await change(sales);
        const id = await save(
          "Orders",
          native("SELECT a.*,b.* FROM sold a JOIN refunded b ON a.rid=b.key"),
        );
        await refresh(id);
        const report = await total(id, "amount");
        await check(report, 300);
        const visit = await visitor(report);
        expect(await visit()).toMatchObject({ data: [[300]] });
        await change(sales, refunds);
        const ambiguous = await refresh(id);
        expect(ambiguous.columns.filter((c) => c.reportedName === "amount")).toHaveLength(2);
        await check(report, null);
        expect(await visit()).toBe("This question cannot be shown.");
        if (survivor === "neither") {
          await change("rid");
          await refresh(id);
          await check(report, null);
        }
        if (survivor === "sales") await change(sales);
        else await change("rid", refunds);
        await check(report, null);
        const sole = await refresh(id);
        await check(report, null);
        expect.soft(await visit()).toBe("This question cannot be shown.");
        const key = sole.columns.find((c) => c.displayName === "amount")?.name;
        if (!key) throw Error("Missing amount");
        expect.soft(key).not.toBe("amount");
        const chosen = await total(id, key);
        await check(chosen, survivor === "sales" ? 300 : 20);
        await change(sales, refunds);
        await refresh(id);
        await change(sales);
        await refresh(id);
        await check(chosen, null);
      });
    }

    it("uses the same identifier equivalence as the statement when an output gains a sibling", async () => {
      await change("rid, orders AS amount");
      const id = await save(
        "Orders",
        native("SELECT a.*,b.* FROM sold a JOIN refunded b ON a.rid=b.key"),
      );
      await refresh(id);
      const report = await total(id, "amount");
      await check(report, 300);
      await change("rid, orders AS amount", 'rid AS key,refunds AS "AMOUNT"');
      const both = await refresh(id);
      expect(both.columns.map((c) => c.reportedName)).toEqual(["rid", "amount", "key", "AMOUNT"]);
      // With case-sensitive quoting the two names stay distinct.
      if (engine === "postgres") {
        await check(report, 300);
      } else {
        await check(report, null);
        await change("rid", "rid AS key,refunds AS amount");
        const sole = await refresh(id);
        await check(report, null);
        const replacement = sole.columns.at(-1)?.name;
        if (!replacement) throw Error("Missing amount");
        await check(await total(id, replacement), 20);
      }
    });

    it("keeps a name retired when it disappears and returns once", async () => {
      await change("rid,orders AS amount");
      const id = await save("Sales", native("SELECT * FROM sold"));
      await refresh(id);
      const report = await total(id, "amount");
      await check(report, 300);
      await change("rid");
      await refresh(id);
      await change("rid,refunds AS amount");
      const current = await refresh(id);
      await check(report, null);
      const key = current.columns[1]?.name;
      if (!key) throw Error("Missing replacement");
      await check(await total(id, key), 20);
    });

    it("never guesses that a legacy fallback label was a real name", async () => {
      // A zero-length delimited name cannot be written on every database.
      await change(engine === "sqlite" ? 'rid,orders AS ""' : "rid,orders AS column_2");
      const id = await save("Amounts", native("SELECT * FROM sold"));
      const first = await refresh(id);
      const resultColumns = first.columns.map(({ encoding: _, reportedName: _label, ...c }) => ({
        ...c,
        name: c.displayName,
      }));
      expect(resultColumns[1]?.name).toBe("column_2");
      await world.server.services.db
        .update(questions)
        .set({ resultColumns })
        .where(eq(questions.id, id));
      const report = await total(id, "column_2");
      await change("rid,refunds AS column_2");
      await check(report, null);
      const current = await refresh(id);
      await check(report, null);
      const key = current.columns[1]?.name;
      if (!key) throw Error("Missing replacement");
      expect.soft(key).not.toBe("column_2");
      await check(await total(id, key), 20);
    });

    it("refuses a builder save and restore that would reuse a retired name", async () => {
      const other = await save("Refunds", native("SELECT refunds AS id_2 FROM daily"));
      await refresh(other);
      const builder = built(other, { fields: [col("id_2")] });
      const id = await save("Amounts", builder);
      await change("rid,orders AS id");
      const sql = "SELECT *,150 AS id FROM sold";
      await edit(id, native(sql));
      const own = await refresh(id);
      const resultColumns = own.columns.map(({ encoding: _, reportedName: _label, ...c }, i) => ({
        ...c,
        name: ["rid", "id", "id_2"][i] ?? "",
      }));
      await world.server.services.db
        .update(questions)
        .set({ resultColumns })
        .where(eq(questions.id, id));
      const report = await total(id, "id_2");
      await check(report, 300);
      await change("rid,refunds AS id_2");
      await refresh(id);
      await check(report, null);
      await edit(id, native(`${sql} WHERE rid>0`));
      await world.clients.admin.ok(questionRoutes.restoreVersion, {
        params: { id },
        body: { revision: (await get(id)).revision, version: 2 },
      });
      await refresh(id);
      await check(report, null);
      const revision = (await get(id)).revision;
      for (const result of [
        await world.clients.admin.call(questionRoutes.restoreVersion, {
          params: { id },
          body: { revision, version: 1 },
        }),
        await world.clients.admin.call(questionRoutes.update, {
          params: { id },
          body: { revision: (await get(id)).revision, query: builder },
        }),
      ]) {
        expect.soft(result.status).toBe(422);
        expect.soft(result.body).toMatchObject({
          error: { code: "invalid-query", message: expect.stringMatching(/id_2.*another name/i) },
        });
        await check(report, null);
      }

      // The builder lists all columns. Its own query does not change as
      // another question underneath it gains the reserved spelling.
      await change("rid");
      const underlying = await save("All refunds", native("SELECT * FROM sold"));
      await refresh(underlying);
      await edit(id, built(underlying, {}));
      await change("rid, refunds AS id_2");
      await refresh(underlying);
      await check(report, null);
      const events = await runEvents(world.clients.admin, runRoutes.question, ask(id));
      expect(events.find((e) => e.type === "error")?.error.message).toMatch(/id_2.*another name/i);
    });

    it("keeps a SQL name protected when its first builder still has the same output", async () => {
      const sold = await save("Sold", native("SELECT orders AS amount FROM daily"));
      const source = await save("Other sales", native("SELECT orders AS amount FROM daily"));
      const other = await save("Other rows", native("SELECT rid FROM daily"));
      await refresh(sold);
      await refresh(source);
      await refresh(other);
      const report = await total(sold, "amount");
      await check(report, 300);
      await edit(sold, built(source, {}));
      await check(report, 300);
      await edit(sold, built(other, {}));
      await check(report, null);
      const restored = await world.clients.admin.call(questionRoutes.restoreVersion, {
        params: { id: sold },
        body: { revision: (await get(sold)).revision, version: 2 },
      });
      expect(restored.status).toBe(422);
      await check(report, null);
    });

    it("keeps an inherited name missing through an explicit selection, SQL and a restore", async () => {
      const source = await save("Sales", native("SELECT 1 AS rid, 300 AS amount"));
      await refresh(source);
      const all = await save("All fields", built(source, {}));
      const report = await total(all, "amount");
      await check(report, 300);
      await edit(all, built(source, { fields: [col("rid")] }));
      expect(resultRows(await refresh(all))).toEqual([{ rid: 1 }]);
      await check(report, null);
      await edit(all, native("SELECT 1 AS rid, 20 AS amount"));
      const current = await refresh(all);
      await check(report, null);
      const key = current.columns[1]?.name;
      if (!key) throw Error("Missing new amount");
      expect(key).not.toBe("amount");
      await check(await total(all, key), 20);
      const restore = await world.clients.admin.call(questionRoutes.restoreVersion, {
        params: { id: all },
        body: { revision: (await get(all)).revision, version: 1 },
      });
      expect(restore.status).toBe(422);
      await check(report, null);
    });

    it("records saturation even when a builder keeps another ordinary field", async () => {
      const sales = await save("Sales", native("SELECT 1 AS rid, 300 AS amount"));
      const refunds = await save("Refunds", native("SELECT 1 AS rid, 20 AS amount"));
      await refresh(sales);
      await refresh(refunds);
      const all = await save("All fields", built(sales, {}));
      const report = await total(all, "amount");
      await check(report, 300);
      const columns = (await get(all)).resultColumns;
      const retiredNames = Array.from({ length: 4096 }, (_, i) => i.toString(16).padStart(64, "0"));
      const db = world.server.services.db;
      await db
        .update(questions)
        .set({
          resultColumns: { version: 2, generation: 0, columns, pending: false, retiredNames },
        })
        .where(eq(questions.id, all));
      await edit(sales, native("SELECT 1 AS rid"));
      await refresh(sales);
      await refresh(all);
      const [row] = await db
        .select({ stored: questions.resultColumns })
        .from(questions)
        .where(eq(questions.id, all));
      expect(row?.stored).toMatchObject({ retiredNames: null, columns: [{ name: "rid" }] });
      expect((await get(all)).resultColumns).toEqual([]);
      await check(report, null);
      const replacement = await world.clients.admin.call(questionRoutes.update, {
        params: { id: all },
        body: { query: built(refunds, {}), revision: (await get(all)).revision },
      });
      expect(replacement.status).toBe(422);
      await check(report, null);
    });

    it("retires a column that disappears during a saved builder run", async () => {
      await change("rid,orders AS amount");
      const source = await save("Sales rows", native("SELECT * FROM sold"));
      await refresh(source);
      const id = await save("All columns", built(source, {}));
      const report = await total(id, "amount");
      await check(report, 300);
      await change("rid");
      await refresh(source);
      await refresh(id);
      await check(report, null);
      const other = await save("Refunds", native("SELECT refunds AS amount FROM daily"));
      await refresh(other);
      const saved = await world.clients.admin.call(questionRoutes.update, {
        params: { id },
        body: { query: built(other, {}), revision: (await get(id)).revision },
      });
      expect(saved.status).toBe(422);
      await check(report, null);
    });

    it("never offers or reads a reserved name still present in a saved column array", async () => {
      const sql = await save("Sales", native("SELECT orders AS amount FROM daily"));
      await refresh(sql);
      const builder = await save("All sales", built(sql, {}));
      for (const id of [builder, sql]) {
        const report = await total(id, "amount");
        await check(report, 300);
        const resultColumns = (await get(id)).resultColumns.map((c) => ({
          ...c,
          retiredNames: [digestOf(c.name)],
        }));
        await world.server.services.db
          .update(questions)
          .set({ resultColumns })
          .where(eq(questions.id, id));
        expect.soft((await get(id)).resultColumns).toEqual([]);
        await check(report, null);
      }
      const repaired = await refresh(sql);
      const replacement = repaired.columns[0]?.name;
      if (!replacement) throw Error("Missing sales");
      expect(replacement).not.toBe("amount");
      await check(await total(sql, replacement), 300);
    });

    it("keeps every reservation when a lost name exceeds the ordinary key budget", async () => {
      await change("rid, orders AS amount");
      const id = await save("Amounts", native("SELECT * FROM sold"));
      const result = await refresh(id);
      const columns = result.columns.map(({ encoding: _, ...column }) => column);
      const first = columns[0];
      if (!first) throw Error("Missing test column");
      first.retiredNames = Array.from({ length: 4096 }, (_, i) => i.toString(16).padStart(64, "0"));
      await world.server.services.db
        .update(questions)
        .set({ resultColumns: columns })
        .where(eq(questions.id, id));
      const report = await total(id, "amount");
      await check(report, 300);
      await change("rid");
      await refresh(id);
      await change("rid,refunds AS amount");
      const current = await refresh(id);
      await check(report, null);
      const replacement = current.columns[1]?.name;
      if (!replacement) throw Error("Missing surviving amount");
      await check(await total(id, replacement), 20);
      const [row] = await world.server.services.db
        .select({ stored: questions.resultColumns })
        .from(questions)
        .where(eq(questions.id, id));
      expect(JSON.stringify(row?.stored).length).toBeLessThan(1024);
    });
  });
}

it("restores a table field to its own key but refuses the same spelling from another table", async () => {
  const orders = { ...world.table("orders"), stages: [{ fields: [col("id"), col("status")] }] };
  const id = await save("Orders", orders);
  await edit(id, { ...orders, stages: [{ fields: [col("status")] }] });
  expect((await refresh(id)).columns.map((c) => c.name)).toEqual(["status"]);
  const changed = await world.clients.admin.call(questionRoutes.update, {
    params: { id },
    body: {
      revision: (await get(id)).revision,
      query: { ...world.table("customers"), stages: [{ fields: [col("id")] }] },
    },
  });
  expect(changed.status).toBe(422);
  await world.clients.admin.ok(questionRoutes.restoreVersion, {
    params: { id },
    body: { revision: (await get(id)).revision, version: 1 },
  });
  expect((await refresh(id)).columns.map((c) => c.name)).toEqual(["id", "status"]);
});

it.skipIf(!hasPostgres)(
  "judges an old position by its issuing dialect on edit and restore",
  async () => {
    const initial = { ...world.native("SELECT 20 AS amount"), datasourceId: remote };
    const pair = world.native('SELECT 300 AS amount, 20 AS "AMOUNT"');
    for (const restore of [false, true]) {
      const id = await save("Amounts", initial);
      await edit(id, pair);
      const key = (await refresh(id)).columns[0]?.name;
      if (!key) throw Error("Missing original measure");
      expect(key).not.toBe("amount");
      const total = (name: string, datasourceId: string) =>
        save("Sales", {
          ...world.table("daily"),
          datasourceId,
          source: { type: "question", questionId: id },
          stages: [
            {
              aggregations: [
                { name: "sales", displayName: "Total sales", expr: call("sum", [col(name)]) },
              ],
            },
          ],
        });
      const report = await total(key, pair.datasourceId);
      await check(report, 300);
      if (restore)
        await world.clients.admin.ok(questionRoutes.restoreVersion, {
          params: { id },
          body: { revision: (await get(id)).revision, version: 1 },
        });
      else await edit(id, initial);
      const replacement = (await refresh(id)).columns[0]?.name;
      if (!replacement) throw Error("Missing current measure");
      expect(replacement).not.toBe(key);
      await check(report, null);
      await check(await total(replacement, remote), 20);
    }
  },
);

it("keeps a single name on moving between sources with the same identifier rules", async () => {
  const { id: datasourceId } = await world.clients.admin.ok(datasourceRoutes.create, {
    body: {
      name: "Other source",
      engine: "sqlite",
      settings: { path: world.samplePath },
      access: "none",
      profiling: false,
    },
  });
  await world.server.services.jobs.runDue();
  const query = world.native("SELECT 300 AS amount");
  const id = await save("Amounts", query);
  await refresh(id);
  await edit(id, world.native("SELECT 1 AS rid"));
  await refresh(id);
  await edit(id, query);
  const key = (await refresh(id)).columns[0]?.name;
  expect(key).not.toBe("amount");
  await edit(id, { ...query, datasourceId });
  expect((await refresh(id)).columns[0]?.name).toBe(key);
});

it("counts the entire old family before retiring any positions on an edit", async () => {
  const id = await save(
    "Amounts",
    world.native('SELECT 20 AS amount, 10 AS amount, 300 AS "AMOUNT"'),
  );
  const chosen = (await refresh(id)).columns[2]?.name;
  if (!chosen) throw Error("Missing third amount");
  const report = await save("Sales", {
    ...world.table("orders"),
    source: { type: "question", questionId: id },
    stages: [
      {
        aggregations: [
          { name: "sales", displayName: "Total sales", expr: call("sum", [col(chosen)]) },
        ],
      },
    ],
  });
  await check(report, 300);
  await edit(id, world.native('SELECT 20 AS "AMOUNT"'));
  expect((await refresh(id)).columns[0]?.name).not.toBe(chosen);
  await check(report, null);
});

const charts = createVisualizationRegistry(builtinVisualizations());

async function chart(id: string) {
  const result = await refresh(id);
  return (
    await drawVisualization(charts, result, (await get(id)).visualization, {
      mode: "static",
      theme: "light",
      locale: "en-US",
      timeZone: "UTC",
      width: 640,
      height: 360,
    })
  ).drawing;
}

async function saveNumber(query: Query, value: string) {
  return (
    await world.clients.admin.ok(questionRoutes.create, {
      body: {
        name: "Sales",
        collectionId: world.ids.shared,
        query,
        visualization: { type: "number", settings: { value } },
      },
    })
  ).id;
}

it("draws the second amount after saving a draft and copying an edited question", async () => {
  const query = world.native("SELECT 20 AS amount, 300 AS amount");
  const draft = await runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
  const choice = draft.columns[1]?.name;
  if (!choice) throw Error("Expected two amounts");
  const original = await saveNumber(query, choice);
  const chosen = new Set<unknown>([choice]);
  for (const id of [original, await saveNumber(query, choice)]) {
    expect(await chart(id)).toMatchObject({ kind: "tile", tile: { value: 300 } });
    const { value } = (await get(id)).visualization.settings;
    expect((await refresh(id)).columns[1]?.name).toBe(value);
    chosen.add(value);
  }

  await edit(original, world.native("SELECT 10 AS amount, 30 AS amount"));
  await expect(chart(original)).rejects.toMatchObject({ code: "unsupported" });
  await edit(original, query);
  await expect(chart(original)).rejects.toMatchObject({ code: "unsupported" });
  const replacement = (await refresh(original)).columns[1]?.name;
  // Every question names the output for itself.
  expect(chosen.size).toBe(3);
  if (!replacement || chosen.has(replacement)) throw Error("Expected a fresh choice");
  await world.clients.admin.ok(questionRoutes.update, {
    params: { id: original },
    body: {
      revision: (await get(original)).revision,
      visualization: { type: "number", settings: { value: replacement } },
    },
  });
  const saved = await get(original);
  const copy = await saveNumber(saved.query, String(saved.visualization.settings.value));
  expect(await chart(copy)).toMatchObject({ kind: "tile", tile: { value: 300 } });
  expect((await refresh(copy)).columns[1]?.name).toBe(
    (await get(copy)).visualization.settings.value,
  );
});

it("asks again when the SQL, place or layout behind a draft chart choice does not match", async () => {
  const draft = async (query: Query) => {
    const result = await runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
    const key = result.columns[1]?.name;
    if (!key) throw Error("Missing second amount");
    return key;
  };
  const sql = world.native("SELECT 20 AS amount, 300 AS amount");
  const key = await draft(sql);
  const swapped = world.native("SELECT 300 AS amount, 20 AS amount");
  for (const [query, value] of [
    [swapped, key],
    [sql, key.replace("p1_", "p0_")],
  ] as const) {
    const error = await world.clients.admin.fails(
      questionRoutes.create,
      {
        body: {
          name: "Sales",
          collectionId: world.ids.shared,
          query,
          visualization: { type: "number", settings: { value } },
        },
      },
      "invalid-request",
    );
    expect(error.message).toMatch(/“amount” as its “Number”.*choose the column again/);
  }

  sqlite.exec("CREATE VIEW changing_sales AS SELECT 1 AS id");
  const star = world.native("SELECT 20 AS amount, 300 AS amount, * FROM changing_sales");
  const selected = await draft(star);
  sqlite.exec("DROP VIEW changing_sales; CREATE VIEW changing_sales AS SELECT 1 AS id, 2 AS extra");
  await expect(chart(await saveNumber(star, selected))).rejects.toMatchObject({
    code: "unsupported",
  });
});

it("keeps generated keys out of publication review and a missing builder's diagnostics", async () => {
  const source = await save("Daily", world.native("SELECT 300 AS amount"));
  await refresh(source);
  await edit(source, world.native("SELECT 1 AS rid"));
  await refresh(source);
  await edit(source, world.native("SELECT 300 AS amount"));
  const key = (await refresh(source)).columns[0]?.name;
  if (!key || key === "amount") throw Error("Expected a replacement key");
  const built = (questionId: string, stage: Stage): Query => ({
    ...world.table("orders"),
    source: { type: "question", questionId },
    stages: [stage],
  });
  const all = await save(
    "All sales",
    built(source, { aggregations: [{ name: "sales", expr: call("count", []) }] }),
  );
  const link = await makeLink(world.clients.admin, { kind: "question", id: all });
  await edit(all, built(source, {}));
  await refresh(all);
  const report = await save("Selected", built(all, { fields: [col(key)] }));
  const preview = await world.clients.admin.ok(publicLinkRoutes.preview, {
    body: { kind: "question", id: all, linkId: link.id },
  });
  expect(preview.contents.questions.find((q) => q.id === all)?.outputs).toEqual(["amount"]);
  expect(preview.changes).toContainEqual({
    text: "Shows a column added to All sales",
    names: ["amount"],
  });
  expect(JSON.stringify([preview.contents.questions, preview.changes])).not.toContain("__novi_");
  await edit(source, world.native("SELECT 1 AS rid"));
  await refresh(source);
  const events = await runEvents(world.clients.admin, runRoutes.question, ask(report));
  const error = events.find((e) => e.type === "error")?.error;
  expect(error).toMatchObject({
    code: "invalid-query",
    message: expect.stringMatching(/amount.*missing/i),
  });
  expect(JSON.stringify(error)).not.toContain("__novi_");
});

it("selects either long repeated heading through nested joins and sums it in a CSV", async () => {
  const label = "𝑥".repeat(80);
  const keys = await save("Keys", world.native("SELECT id AS rid FROM orders ORDER BY id LIMIT 1"));
  await refresh(keys);
  let right = await save(
    "Amounts",
    world.native(
      `SELECT id AS rid, 300 AS "${label}", 20 AS "${label}" FROM orders ORDER BY id LIMIT 1`,
    ),
  );
  for (const alias of ["department_report_amounts", "a".repeat(64), "b".repeat(64)]) {
    const measures = (await refresh(right)).columns.slice(1);
    right = await save("Joined", {
      ...world.table("orders"),
      source: { type: "question", questionId: keys },
      stages: [
        {
          joins: [
            {
              alias,
              source: { type: "question", questionId: right },
              strategy: "inner",
              on: call("=", [col("rid"), col("rid", { join: alias })]),
            },
          ],
          fields: [col("rid"), ...measures.map((c) => col(c.name, { join: alias }))],
        },
      ],
    });
    const result = await refresh(right);
    expect(result.data.slice(1)).toEqual([[300], [20]]);
    expect(new Set(result.columns.map((c) => c.name)).size).toBe(3);
    for (const { name } of result.columns) {
      expect(name.length).toBeLessThanOrEqual(255);
      expect(columnExprSchema.safeParse(col(name)).success).toBe(true);
    }
  }
  for (const [index, { name }] of (await refresh(right)).columns.slice(1).entries()) {
    const sum = await save("Sum", {
      ...world.table("orders"),
      source: { type: "question", questionId: right },
      stages: [
        {
          aggregations: [
            { name: "sales", displayName: "Total sales", expr: call("sum", [col(name)]) },
          ],
        },
      ],
    });
    await check(sum, index === 0 ? 300 : 20);
  }
});

it("bounds the remembered state across repeated positional edits and a restore", async () => {
  const query = (n: number) =>
    world.native(`SELECT orders AS amount, refunds AS amount FROM daily WHERE rid>0 /* ${n} */`);
  const id = await save("Two amounts", query(0));
  const first = await refresh(id);
  const key = first.columns[0]?.name;
  if (!key) throw Error("No amount");
  const report = await save("Sales", {
    ...world.table("daily"),
    source: { type: "question", questionId: id },
    stages: [
      {
        aggregations: [
          { name: "sales", displayName: "Total sales", expr: call("sum", [col(key)]) },
        ],
      },
    ],
  });
  await check(report, 300);
  const keys = new Set([key]);
  for (let i = 1; i <= 16; i++) {
    await edit(id, query(i));
    const row = await refresh(id);
    expect(keys.has(row.columns[0]?.name ?? "")).toBe(false);
    keys.add(row.columns[0]?.name ?? "");
  }
  await world.clients.admin.ok(questionRoutes.restoreVersion, {
    params: { id },
    body: { revision: (await get(id)).revision, version: 1 },
  });
  await refresh(id);
  await check(report, null);
  const [stored] = await world.server.services.db
    .select({ columns: questions.resultColumns })
    .from(questions)
    .where(eq(questions.id, id));
  expect(Buffer.byteLength(JSON.stringify(stored?.columns))).toBeLessThan(1024);
});

it("names both choices and lets someone replace a missing measure deliberately", async () => {
  const sql = (text: string) => world.native(`SELECT ${text} FROM daily`);
  const id = await save("Sales and refunds", sql("orders AS amount, refunds AS amount"));
  const key = (await refresh(id)).columns[0]?.name;
  if (!key) throw Error("Missing sales column");
  const query: StructuredQuery = {
    ...world.table("daily"),
    source: { type: "question", questionId: id },
    stages: [{ aggregations: [{ name: "sales", expr: call("sum", [col(key)]) }] }],
  };
  const report = await save("Sales", query);
  const choices = async () => {
    const current = await get(id);
    const metadata = metadataFrom([], {
      [id]: { name: current.name, columns: current.resultColumns },
    });
    const measure = sentence(query, metadata).find((part) => part.kind === "measure");
    if (!measure?.ref) throw Error("Missing editable measure");
    const entries = scope(query, 0, "aggregations", metadata).flatMap((group) => group.columns);
    return { metadata, measure, ref: measure.ref, entries };
  };
  const first = await choices();
  expect.soft(first.entries.map((c) => c.displayName)).toEqual(["amount, 1st", "amount, 2nd"]);
  expect.soft(first.measure.text).toBe("Sum of amount, 1st");
  expect.soft(suggestName(call("sum", [col(key)]))).toBe("sum_amount");
  expect(resultRows(await refresh(report))).toEqual([{ sales: 300 }]);
  for (const fields of [
    "refunds AS amount, orders AS amount",
    "refunds AS refunds, orders AS amount",
  ]) {
    await edit(id, sql(fields));
    await refresh(id);
    await check(report, null);
    const failure = (await runEvents(world.clients.admin, runRoutes.question, ask(report))).find(
      (e) => e.type === "error",
    );
    expect.soft(failure?.error.message).toMatch(/amount.*missing.*choose/i);
    expect.soft(failure?.error.message).not.toContain("__novi");
    const { measure, entries, ref, metadata } = await choices();
    expect.soft(measure.text).toBe("Sum of amount (missing)");
    expect.soft(measure.diagnostics[0]?.message).toMatch(/amount.*missing.*choose/i);
    expect.soft(measure.diagnostics[0]?.message).not.toContain("__novi_");
    if (fields.startsWith("refunds AS amount")) {
      expect.soft(entries.map((c) => c.label)).toEqual(["amount, 1st", "amount, 2nd"]);
      continue;
    }
    expect(entries.map((c) => c.label)).toEqual(["refunds", "amount"]);
    const choice = entries.find((c) => c.displayName === "amount");
    if (choice?.ref.type !== "column") throw Error("Missing replacement");
    const change = replacePart(
      query,
      ref,
      { name: "sales", displayName: "Total sales", expr: call("sum", [choice.ref]) },
      { metadata },
    );
    await edit(report, change.query);
    await check(report, 300);
  }
});
