import { call, col, publicLinkRoutes, questionRoutes, resultRows, runRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { questions } from "../src/db/schema.ts";
import { runResult } from "./support/sample-world.ts";
import {
  activity,
  ask,
  base,
  built,
  download,
  failure,
  native,
  on,
  orders,
  published,
  repeated,
  reportFor,
  result,
  returns,
  rid,
  run,
  save,
  select,
  single,
  sum,
  world,
} from "./support/sql-columns.ts";

activity();

it("withholds a confirmed SQL output when ClickHouse gives its name to an added field", async (ctx) => {
  const source = world.sources.get("clickhouse");
  if (!source) return ctx.skip("No ClickHouse server");
  const { id, replace } = source;
  await replace(single);
  const sql = await save("Shared orders", native(id, `${repeated} ORDER BY a.rid`));
  const refresh = () => runResult(world.admin, runRoutes.question, ask(sql));
  await refresh();
  const guest = await published(sql);
  const original = await guest();
  if (typeof original === "string") throw Error(original);
  expect(resultRows(original).map((row) => Number(row.orders))).toEqual([150, 150]);
  await replace({ ...single, orders: returns });
  expect.soft(await guest()).toBe("This question cannot be shown.");
  const current = await refresh();
  const values = (name: string) => {
    const key = current.columns.find((c) => c.reportedName === name)?.name;
    return key && resultRows(current).map((row) => Number(row[key]));
  };
  expect(values("orders")).toEqual(returns);
  expect(values("b.orders")).toEqual([150, 150]);
  expect(await guest()).toBe("This question cannot be shown.");
});

it("refuses a fresh review that would move a builder's ClickHouse name to the other table", async (ctx) => {
  const source = world.sources.get("clickhouse");
  if (!source) return ctx.skip("No ClickHouse server");
  const { id, replace } = source;
  await replace(single);
  const sql = await save("One side", native(id, repeated));
  await runResult(world.admin, runRoutes.question, ask(sql));
  const builder = await save("Original sum", built(id, sql, sum("orders")));
  expect(result(await run(builder))?.data).toEqual([[300]]);
  await replace({ ...single, orders: returns });
  expect(failure(await run(builder))?.code).toBe("invalid-query");
  await world.admin.fails(
    publicLinkRoutes.preview,
    {
      body: { kind: "question", id: builder },
    },
    "invalid-query",
  );
});

it("keeps the ClickHouse names seen at review across a refresh and a shared answer", async (ctx) => {
  const source = world.sources.get("clickhouse");
  if (!source) return ctx.skip("No ClickHouse server");
  const { id, replace } = source;
  await replace({ ...single, orders: returns });
  const sql = await save("Both sides", native(id, repeated));
  const refresh = () => runResult(world.admin, runRoutes.question, ask(sql));
  await refresh();
  const builder = await save("Shared sum", built(id, sql, sum("orders")));

  const reviewed = await published(builder, false);
  expect(await reviewed()).toMatchObject({ data: [[20]] });

  // Editing away from the published SQL and back clears the saved names.
  // The published copy still knows that both sides had an orders column.
  const params = { id: sql };
  const { revision } = await world.admin.ok(questionRoutes.get, { params });
  const edited = await world.admin.ok(questionRoutes.update, {
    params,
    body: { revision, query: native(id, "SELECT 1 AS other") },
  });
  await world.admin.ok(questionRoutes.update, {
    params,
    body: { revision: edited.revision, query: native(id, repeated) },
  });
  await replace({ returns, rid });
  const current = await refresh();
  expect(current.columns.map((c) => c.reportedName)).toEqual(["returns", "rid", "orders"]);
  world.server.clock.advance(61_000);
  expect.soft(await reviewed()).toBe("This question cannot be shown.");
  expect(failure(await run(builder))?.code).toBe("invalid-query");
  const key = current.columns.find((c) => c.reportedName === "orders")?.name;
  if (!key) throw Error("Missing current orders");
  expect(key).not.toBe("orders");
  const chosen = await save("Current sum", built(id, sql, sum(key)));
  const later = await published(chosen, false);
  expect(await later()).toMatchObject({ data: [[300]] });
  expect(await later()).toMatchObject({ data: [[300]], fromCache: true });
  expect(await reviewed()).toBe("This question cannot be shown.");
});

it("keeps a replaced upload's amount as text at all three published addresses", async () => {
  const upload = world.sources.get("upload");
  if (!upload) throw Error("Missing uploaded table");
  const { id, replace } = upload;
  await replace({ rid, amount: orders });
  const sql = await save("Uploaded amounts", native(id, select));
  const refresh = () => runResult(world.admin, runRoutes.question, ask(sql));
  await refresh();
  const question = built(id, sql, {});
  const nested = await save("Built on uploaded SQL", question);
  const table = await save("Uploaded table", {
    ...question,
    source: { type: "table", schema: null, table: "activity" },
  });
  const direct = await published(sql),
    onSQL = await published(nested),
    onTable = await published(table);
  const expected = (baseType: string, amount: readonly (string | number)[]) => ({
    columns: [
      { name: "rid", baseType: "integer" },
      { name: "amount", baseType },
    ],
    data: [rid, amount],
  });
  for (const read of [direct, onSQL, onTable])
    expect(await read()).toMatchObject(expected("integer", orders));
  const amount = ["0008", "not known"] as const;
  await replace({ rid, internal_note: ["private", "secret"], amount });
  const lease = await world.server.services.connections.lease(id);
  const spy = vi.spyOn(lease.connection, "run");
  try {
    const current = expected("string", amount);
    expect(await direct()).toMatchObject(current);
    expect(await onTable()).toMatchObject(current);
    spy.mockClear();
    expect(await onSQL()).toBe("This question cannot be shown.");
    expect(spy.mock.calls.map(([q]) => q.text)).toEqual([expect.stringContaining(select)]);
    const saved = await world.admin.ok(questionRoutes.get, { params: { id: sql } });
    expect(saved.resultColumns.map((c) => c.baseType)).toEqual(["integer", "integer"]);
    expect((await refresh()).columns.map((c) => c.baseType)).toEqual([
      "integer",
      "string",
      "string",
    ]);
    for (const read of [direct, onTable, onSQL]) expect(await read()).toMatchObject(current);
    expect(
      spy.mock.calls.some(
        ([q]) => String(q.text).startsWith("WITH ") && String(q.text).includes(select),
      ),
    ).toBe(true);
  } finally {
    spy.mockRestore();
    lease.release();
  }
});

it("writes each display label once in SQL and builder files, including reports", async () => {
  const source = world.sources.get("sqlite");
  if (!source) throw Error("Missing SQLite");
  const sql = await save(
    "Amounts",
    native(source.id, 'SELECT 20 AS x,10 AS x,150 AS x_2, 12 AS ""'),
  );
  await runResult(world.admin, runRoutes.question, ask(sql));
  const builder = await save("All amounts", built(source.id, sql, {}));
  for (const id of [sql, builder]) {
    expect.soft((await download(id)).trim()).toBe("x,x_3,x_2,column_4\r\n20,10,150,12");
    expect
      .soft((await download(id, "jsonl")).trim())
      .toBe('{"x":20,"x_3":10,"x_2":150,"column_4":12}');
    expect
      .soft(await (await reportFor(id, true))())
      .toEqual(["x,x_3,x_2,column_4", "20,10,150,12"]);
  }
});

it("attaches exactly whole direct and checked files at the row limit", async () => {
  const source = world.sources.get("sqlite");
  if (!source) throw Error("Missing SQLite");
  const { id, replace } = source;
  await replace(base);
  const sql = await save("Activity", native(id, select));
  await runResult(world.admin, runRoutes.question, ask(sql));
  const builder = await save("All rows", built(id, sql, {}));
  const limits = world.server.services.pipeline.limits,
    old = limits.downloadMaxRows;
  try {
    for (const question of [sql, builder]) {
      const mail = await reportFor(question);
      for (const limit of [3, 2, 1]) {
        limits.downloadMaxRows = limit;
        const lines = ["1,120,8", "2,180,12"];
        expect((await download(question)).trim().split("\r\n").slice(1)).toEqual(
          lines.slice(0, limit),
        );
        expect
          .soft(await mail(), `${question === sql ? "direct" : "held"} at ${limit}`)
          .toEqual(limit < 2 ? undefined : lines);
      }
    }
  } finally {
    limits.downloadMaxRows = old;
  }
});

for (const engine of ["sqlite", "postgres"]) {
  for (const editFirst of [false, true]) {
    it(`keeps displaced pairs retired in ${engine} when the ${editFirst ? "SQL edit" : "database change"} comes first`, async (ctx) => {
      const source = world.sources.get(engine);
      if (!source) return ctx.skip();
      const { id, replace } = source;
      const text = "SELECT *, 150 AS id FROM activity";
      // An address made while id_2 was a single approved output.
      // Repeated outputs cannot themselves be published.
      await replace({ rid, id_2: orders });
      const sql = await save("Two ids", native(id, text));
      const params = { id: sql };
      const refresh = () => runResult(world.admin, runRoutes.question, ask(sql));
      const edit = async (text: string) => {
        const { revision } = await world.admin.ok(questionRoutes.get, { params });
        await world.admin.ok(questionRoutes.update, {
          params,
          body: { revision, query: native(id, text) },
        });
      };
      await refresh();
      const report = await save("Second id", built(id, sql, sum("id_2")));
      const guest = await published(report);
      expect(await guest()).toMatchObject({ data: [[300]] });
      await replace({ rid, id: orders });
      const own = await refresh();
      const resultColumns = own.columns.map(({ encoding: _, ...c }, i) => ({
        ...c,
        name: ["rid", "id", "id_2"][i] ?? "",
      }));
      await world.server.services.db
        .update(questions)
        .set({ resultColumns })
        .where(eq(questions.id, sql));
      expect(result(await run(report))?.data).toEqual([[300]]);
      const change = () => edit(`${text} WHERE rid > 0`);
      if (editFirst) await change();
      await replace({ rid, id_2: returns });
      if (!editFirst) {
        await refresh();
        expect(failure(await run(report))?.code).toBe("invalid-query");
        await change();
      }
      for (const next of [undefined, text]) {
        if (next) await edit(next);
        expect((await world.admin.ok(questionRoutes.get, { params })).resultColumns).toEqual([]);
        const current = await refresh();
        const key = current.columns.find((c) => c.displayName === "id_2")?.name;
        expect.soft(key).not.toBe("id_2");
        expect.soft(await guest()).toBe("This question cannot be shown.");
        expect.soft(failure(await run(report))).toMatchObject({
          code: "invalid-query",
          message: expect.stringMatching(/Two ids.*id_2.*Run .*again/),
        });
        if (!key) throw Error("Missing new output");
        const chosen = await save("Current id", built(id, sql, sum(key)));
        expect(result(await run(chosen))?.data).toEqual([[20]]);
      }
      // A second legacy pair must add to the reservation, not replace it.
      await edit("SELECT *, 150 AS qty FROM activity");
      await replace({ rid, qty: orders });
      const second = await refresh();
      const [saved] = await world.server.services.db
        .select({ stored: questions.resultColumns })
        .from(questions)
        .where(eq(questions.id, sql));
      if (!saved || Array.isArray(saved.stored) || saved.stored.version === 1)
        throw Error("Missing reservations");
      expect(second.columns).toHaveLength(3);
      const columns = saved.stored.columns.map((c, i) => ({
        ...c,
        name: ["rid", "qty", "qty_2"][i] ?? "",
      }));
      await world.server.services.db
        .update(questions)
        .set({ resultColumns: { ...saved.stored, columns } })
        .where(eq(questions.id, sql));
      const other = await save("Second quantity", built(id, sql, sum("qty_2")));
      expect(result(await run(other))?.data).toEqual([[300]]);
      await replace({ rid, qty_2: returns, id_2: returns });
      await refresh();
      await edit(select);
      await edit(`${select} WHERE rid > 0`);
      const latest = await refresh();
      expect(latest.columns.map((c) => c.name)).not.toContain("id_2");
      expect(latest.columns.map((c) => c.name)).not.toContain("qty_2");
      for (const dependent of [report, other])
        expect(failure(await run(dependent))?.code).toBe("invalid-query");
      expect(await guest()).toBe("This question cannot be shown.");
    });
  }
}

for (const [engine, table] of [
  ["postgres", 'U&"n\\0031"'],
  ["pglite", "U&\"n!0031\" UESCAPE '!'"],
  ["clickhouse", "`n\\x31`"],
] as const) {
  it(`keeps an escaped table name local to the SQL question on ${engine}`, async (ctx) => {
    const source = world.sources.get(engine);
    if (!source) return ctx.skip();
    const { id } = source;
    const left = await save("Returns", native(id, "SELECT 1 AS rid, 8 AS amount"));
    const right = await save("Orders", native(id, `SELECT * FROM ${table}`));
    await runResult(world.admin, runRoutes.question, ask(left));
    const own = await runResult(world.admin, runRoutes.question, ask(right));
    expect(resultRows(own).find((row) => Number(row.c0) === 1)?.c1).toBe(120);
    const joined = await save(
      "Joined",
      built(id, left, {
        joins: [
          {
            alias: "j",
            source: on(right),
            strategy: "inner",
            on: call("=", [col("rid"), col("c0", { join: "j" })]),
          },
        ],
        fields: [col("amount"), col("c1", { join: "j" })],
      }),
    );
    const events = await run(joined);
    expect(result(events)?.data ?? failure(events)).toEqual([[8], [120]]);
  });
}
