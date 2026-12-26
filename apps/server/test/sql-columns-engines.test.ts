import {
  type CardInput,
  call,
  col,
  dashboardRoutes,
  type JoinSource,
  type NativeQuery,
  newId,
  pivotColumns,
  publicLinkRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  type RunEvent,
  resultRows,
  runRoutes,
  type Stage,
  type StructuredQuery,
  subscriptionRoutes,
  type TableView,
  type ViewWindow,
  visitorRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { questions, rateLimits } from "../src/db/schema.ts";
import { type Activity, activityWorld, aliasTables } from "./support/activity.ts";
import { answer, makeLink, refuseRepeatedLink } from "./support/public-links.ts";
import { rawRequest, runEvents, runResult } from "./support/sample-world.ts";
import { smtpServer } from "./support/smtp.ts";
import { confirmed } from "./support/subscribing.ts";

let relay: Awaited<ReturnType<typeof smtpServer>> | undefined;
let world: Awaited<ReturnType<typeof activityWorld>>;
beforeAll(async () => {
  world = await activityWorld();
}, 120_000);
afterAll(async () => {
  relay?.close();
  await world?.stop();
});

const rid = [1, 2] as const;
const orders = [120, 180] as const;
const returns = [8, 12] as const;
const base = { rid, orders, returns };
const single = { rid, returns };
const extra = [77, 99] as const;
const select = "SELECT * FROM activity";
const cross = (columns: string) =>
  `SELECT a.*, b.* FROM activity AS a CROSS JOIN (SELECT ${columns}) AS b`;
const repeated = cross("150 AS orders");
const suffix = cross("10 AS x, 150 AS x_2");
const changes = {
  original: { after: base },
  reorder: { after: { rid, returns, orders } },
  first: { after: { extra, ...base } },
  middle: { after: { rid, extra, orders, returns } },
  last: { after: { ...base, extra } },
  removeUnused: { after: { rid, orders } },
  remove: { after: single },
  rename: { after: { rid, returns, purchases: orders } },
  repeat: { before: single, after: { ...single, orders: returns }, text: repeated },
  largerRepeat: { before: single, after: { ...single, orders: [208, 212] }, text: repeated },
  firstOfTwo: {
    before: { ...single, orders: returns },
    after: single,
    text: repeated,
    first: true,
  },
  unique: { before: { ...single, orders: returns }, after: single, text: repeated, second: true },
  unusedRepeat: { before: { rid, orders }, after: base, text: cross("50 AS returns") },
  decimal: { after: { ...base, orders: [120.5, 180.5] } },
  decimalText: { after: { ...base, orders: ["120.5", "180.5"] } },
  text: { after: { ...base, orders: ["0008", "0042"] } },
  mixed: { after: { ...base, orders: ["0008", "not known"] } },
  unusedKind: { after: { ...base, returns: ["0008", "not known"] } },
  unnamed: { after: { rid, returns, unnamed: orders } },
  gained: { before: { rid, returns, unnamed: orders }, after: base },
  blank: { before: { rid, column_2: orders }, after: { rid }, field: "column_2" },
  suffix: { before: { rid }, after: { rid, x: returns }, text: suffix, field: "x_2" },
  dotted: { after: { "d0.orders": returns, ...base } },
  dottedOnly: { after: { rid, "d0.orders": returns, returns } },
} satisfies Record<string, Change>;
interface Change {
  before?: Activity;
  after: Activity;
  text?: string;
  field?: string;
  first?: boolean;
  second?: boolean;
}
type ChangeName = keyof typeof changes;
type Verdict = "right" | "refuse" | "expired";
const right = ["right", "right", "right", "right", "right", "right", "right"] as const;
const refuse = ["refuse", "refuse", "refuse", "expired", "refuse", "refuse", "refuse"] as const;
const windowOnly = ["right", "right", "right", "expired", "right", "right", "right"] as const;
// Each position has a route below. A new route or change needs a verdict.
const paths = ["builder", "further", "joined", "next", "combined", "visitor", "upload"] as const;
type Cases<T extends readonly string[]> = { [I in keyof T]: Verdict };
const verdicts: Record<ChangeName, Cases<typeof paths>> = {
  original: right,
  reorder: right,
  first: right,
  middle: right,
  last: right,
  removeUnused: windowOnly,
  remove: refuse,
  rename: refuse,
  repeat: refuse,
  largerRepeat: refuse,
  unique: refuse,
  firstOfTwo: refuse,
  unusedRepeat: windowOnly,
  decimal: refuse,
  decimalText: refuse,
  text: refuse,
  mixed: refuse,
  unusedKind: windowOnly,
  unnamed: refuse,
  gained: refuse,
  blank: refuse,
  suffix: windowOnly,
  dotted: right,
  dottedOnly: refuse,
};
const ask = (id: string) => ({ params: { id }, body: { fresh: true } });
const save = async (name: string, query: Query) =>
  (
    await world.admin.ok(questionRoutes.create, {
      body: { collectionId: ROOT_COLLECTION_ID, name, query },
    })
  ).id;
const run = (id: string) => runEvents(world.admin, runRoutes.question, ask(id));
const on = (questionId: string) => ({ type: "question" as const, questionId });
const native = (datasourceId: string, text: string): NativeQuery => ({
  version: 1,
  type: "native",
  language: "sql",
  datasourceId,
  text,
  tags: [],
});
const built = (datasourceId: string, id: string, stage: Stage): StructuredQuery => ({
  version: 1,
  type: "structured",
  datasourceId,
  source: on(id),
  stages: [stage],
});
const sum = (name: string): Stage => ({
  aggregations: [{ name: "total", expr: call("sum", [col(name)]) }],
});
const result = (events: RunEvent[]) => events.find((e) => e.type === "result")?.result;
const failure = (events: RunEvent[]) => events.find((e) => e.type === "error")?.error;

async function published(id: string, expire = true) {
  const link = await makeLink(world.admin, { kind: "question", id });
  const guest = world.server.client();
  const page = await guest.ok(visitorRoutes.page, {}, link.options);
  return () => {
    if (expire) world.server.clock.advance(61_000);
    return answer(guest, link, page.publicationId, page.cards[0]?.id ?? "");
  };
}

async function reports(datasourceId: string, change: Change, refusesMixed: boolean) {
  const query = native(datasourceId, change.text ?? select);
  const id = await save("Activity", query);
  const limits = world.server.services.pipeline.limits;
  const limit = limits.maxRows;
  limits.maxRows = 1;
  const original = await runResult(world.admin, runRoutes.question, ask(id)).finally(() => {
    limits.maxRows = limit;
  });
  const selected = change.before?.unnamed
    ? original.columns.find((c) => !["rid", "returns", "time"].includes(c.name))?.name
    : change.first
      ? original.columns.find((c) => c.reportedName === "orders")?.name
      : change.second
        ? original.columns.at(-1)?.name
        : (change.field ?? "orders");
  if (!selected) throw Error("Missing original output");
  const field = selected;
  const builder = await save("Orders", built(datasourceId, id, sum(field)));
  const further = await save("Further", built(datasourceId, builder, { fields: [col("total")] }));
  const peer = await save("Lookup", native(datasourceId, world.lookupQuery(datasourceId)));
  await runResult(world.admin, runRoutes.question, ask(peer));
  const join = (source: JoinSource): Stage => ({
    joins: [
      {
        alias: "j",
        source,
        strategy: "inner",
        on: call("=", [col("rid"), col("rid", { join: "j" })]),
      },
    ],
    fields: [col(field), col("quantity", { join: "j" })],
    orderBy: [{ by: col("rid"), direction: "asc" }],
  });
  const joined = await save("Join", built(datasourceId, id, join(on(peer))));
  const combined = await save(
    "Combined",
    built(
      datasourceId,
      id,
      join({ type: "table", table: "reference", schema: null, datasourceId: world.peer }),
    ),
  );
  const win = (after: string | null, reading: string | null) =>
    runEvents(world.admin, runRoutes.queryWindow, {
      body: {
        query,
        ...(original.sealedColumns ? { columns: original.sealedColumns } : {}),
        view: { version: 1, sort: [{ column: "rid", direction: "asc" }] },
        window: { part: "rows", parent: [], after, skip: 0, limit: 1 },
        reading,
      },
    });
  const first = await win(null, null);
  const start = first.find((e) => e.type === "window");
  if (refusesMixed) {
    expect(failure(first)).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/distinct names/i),
    });
  } else if (!start?.next)
    throw Error(JSON.stringify(failure(first) ?? "Expected a second window"));
  // Where an initial window is impossible, retry the same sealed columns.
  const next = () => win(start?.next ?? null, start?.reading.token ?? null);
  const repeated = original.columns.filter((c) => c.reportedName === "orders").length > 1;
  if (repeated) await refuseRepeatedLink(world.admin, builder);
  const visitor = repeated ? null : await published(builder);
  return {
    id,
    builder,
    field,
    visitor,
    read: {
      builder: () => run(builder),
      further: () => run(further),
      joined: () => run(joined),
      combined: () => run(combined),
      next,
      upload: () => run(builder),
      visitor,
    },
  };
}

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
}, 60_000);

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
}, 60_000);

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
}, 60_000);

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
}, 60_000);

async function withActivityStatements<T>(id: string, read: (sent: () => string[]) => Promise<T>) {
  // Replacing an upload can also replace the connection.
  const lease = await world.server.services.connections.lease(id);
  const spy = vi.spyOn(lease.connection, "run");
  try {
    return await read(() => {
      const sent = spy.mock.calls.map(([q]) => String(q.text)).filter((s) => s.includes(select));
      spy.mockClear();
      return sent;
    });
  } finally {
    spy.mockRestore();
    lease.release();
  }
}

async function reportFor(id: string, header = false) {
  const { server, admin } = world;
  const [channel] = await admin.ok(subscriptionRoutes.channels, {});
  if (!channel) throw Error("Missing email channel");
  if (!relay) {
    relay = await smtpServer();
    await admin.ok(subscriptionRoutes.test, {
      body: {
        id: channel.id,
        revision: 0,
        value: {
          host: "127.0.0.1",
          port: relay.port,
          from: "reports@example.org",
          security: "plain",
        },
      },
    });
  }
  const { messages } = relay;
  const subscription = await admin.ok(
    subscriptionRoutes.save,
    await confirmed(admin, null, {
      version: 1,
      item: { kind: "question", id },
      people: [(await admin.me()).user.id],
      groups: [],
      parameters: {},
      schedule: { frequency: "daily", hour: 7, minute: 5 },
      tabId: null,
      csv: true,
      channel: channel.id,
    }),
  );
  return async () => {
    // A sync that is due runs first. Beside the report it can raise the
    // source's metadata generation, and the report is then read again.
    await server.services.jobs.runDue();
    const before = messages.length;
    // The engines share one world, whose administrator sends more by hand than an hour allows.
    await server.services.db.delete(rateLimits);
    await admin.ok(subscriptionRoutes.change, {
      params: { id: subscription.id },
      body: { action: "send", revision: 1 },
    });
    await server.services.jobs.runDue();
    const mail = messages[before];
    if (!mail) return null;
    expect(messages).toHaveLength(before + 1);
    const file = mail
      .split(/Content-Type: text\/csv/i)[1]
      ?.split("\r\n\r\n")[1]
      ?.split("\r\n--")[0];
    if (!file) return undefined;
    return Buffer.from(file, "base64")
      .toString()
      .trim()
      .split("\r\n")
      .slice(header ? 0 : 1);
  };
}

const pivot: TableView = {
  version: 1,
  sort: [],
  pivot: {
    by: [{ kind: "value", column: "returns" }],
    across: { kind: "value", column: "rid" },
    aggregates: [{ name: "orders", of: { kind: "column", function: "sum", column: "orders" } }],
    sort: [],
    acrossOrder: "asc",
    maxKeys: 8,
    totals: { row: true, columns: true },
  },
};

async function pivotFor(id: string, view = pivot) {
  const { revision } = await world.admin.ok(questionRoutes.get, { params: { id } });
  const part = (window: ViewWindow, reading: string | null) =>
    runEvents(world.admin, runRoutes.questionWindow, {
      params: { id },
      body: { revision, view, window, reading },
    });
  const first = await part({ part: "across", keys: [], limit: 8, skip: 0, after: null }, null);
  const token = first.find((e) => e.type === "window")?.reading.token;
  const answer = result(first);
  if (!token || !answer) throw Error(JSON.stringify(failure(first)));
  const keys = resultRows(answer).map((row) => row[pivotColumns.key] ?? null);
  expect(keys.map(Number)).toEqual(rid);
  return {
    rows: () => part({ part: "pivot", keys, after: null, limit: 8, skip: 0 }, token),
    totals: () => part({ part: "totals", keys }, token),
  };
}

async function download(id: string, format: "csv" | "jsonl" = "csv") {
  const params = { id };
  const { revision } = await world.admin.ok(questionRoutes.get, { params });
  const response = await rawRequest(world.server, world.admin, runRoutes.downloadQuestion, {
    params,
    body: { revision, format },
  });
  return response.text();
}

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

for (const engine of [
  "sqlite",
  "duckdb",
  "pglite",
  "postgres",
  "mariadb",
  "clickhouse",
  "influxdb",
  "upload",
]) {
  describe(engine, () => {
    it("keeps real tables distinct from generated names in every SQL input", async (ctx) => {
      const source = world.sources.get(engine);
      if (!source) return ctx.skip();
      const { id } = source;
      const left = await save(
        "Returns",
        native(
          id,
          engine === "sqlite"
            ? "SELECT rid, CASE rid WHEN 1 THEN 8 ELSE 12 END AS returns FROM reference"
            : "SELECT 1 AS rid, 8 AS returns UNION ALL SELECT 2 AS rid, 12 AS returns",
        ),
      );
      await runResult(world.admin, runRoutes.question, ask(left));
      const inputs = aliasTables.map((table) => `SELECT c0, c1 FROM ${table}`).join(" UNION ALL ");
      const text = `SELECT c0 AS rid, MIN(c1) AS orders FROM (${inputs}) AS amounts GROUP BY c0`;
      const right = await save("Orders", native(id, text));
      const own = await runResult(world.admin, runRoutes.question, ask(right));
      expect(
        resultRows(own)
          .map((row) => Number(row.orders))
          .sort((a, b) => a - b),
      ).toEqual(orders);
      const join = (source: JoinSource): Stage => ({
        joins: [
          {
            alias: "j",
            source,
            strategy: "inner",
            on: call("=", [col("rid"), col("rid", { join: "j" })]),
          },
        ],
        orderBy: [{ by: col("rid"), direction: "asc" }],
      });
      const joined = await save(
        "Joined",
        built(id, left, {
          ...join(on(right)),
          fields: [col("rid"), col("returns"), col("orders", { join: "j" })],
        }),
      );
      const read = async (id: string) => {
        const events = await run(id);
        return result(events)?.data ?? failure(events);
      };
      expect.soft(await read(joined)).toEqual([rid, returns, orders]);
      const both = await save(
        "Both",
        built(id, right, {
          ...join(on(right)),
          fields: [col("orders"), col("orders", { join: "j" })],
        }),
      );
      expect.soft(await read(both)).toEqual([orders, orders]);
      const nested = await save("Nested", built(id, joined, sum("j__orders")));
      expect.soft(await read(nested)).toEqual([[300]]);
      const combined = await save(
        "Combined",
        built(id, right, {
          ...join({ type: "table", table: "reference", schema: null, datasourceId: world.peer }),
          fields: [col("orders"), col("quantity", { join: "j" })],
        }),
      );
      expect.soft(await read(combined)).toEqual([orders, [50, 60]]);
      const file = await download(joined);
      expect.soft(file.trim().split("\r\n").slice(1)).toEqual(["1,8,120", "2,12,180"]);
      const guest = await published(joined);
      expect.soft(await guest()).toMatchObject({ data: [rid, returns, orders] });
      if (!pivot.pivot) throw Error("Missing pivot");
      const parts = await pivotFor(joined, {
        ...pivot,
        pivot: {
          ...pivot.pivot,
          aggregates: [
            { name: "orders", of: { kind: "column", function: "sum", column: "j__orders" } },
          ],
        },
      });
      const rows = result(await parts.rows()),
        totals = result(await parts.totals());
      expect(rows && resultRows(rows).map((row) => Number(row[pivotColumns.total(0)]))).toEqual(
        orders,
      );
      expect(totals && Number(resultRows(totals)[0]?.[pivotColumns.total(0)])).toBe(300);
    }, 60_000);

    it("checks a builder at public review, in a mailed CSV and in each pivot part", async (ctx) => {
      const source = world.sources.get(engine);
      if (!source) return ctx.skip(`No ${engine} server`);
      const { id, replace } = source;
      await replace(base);
      const sql = await save("Orders source", native(id, select));
      const refresh = () => runResult(world.admin, runRoutes.question, ask(sql));
      await refresh();
      const builder = await save(
        "Orders by day",
        built(id, sql, {
          fields: [col("rid"), col("orders"), col("returns")],
          orderBy: [{ by: col("rid"), direction: "asc" }],
        }),
      );
      const guest = await published(builder);
      const mail = await reportFor(builder);
      await replace(changes.reorder.after);
      const opened = await withActivityStatements(id, async (sent) => {
        expect(await mail()).toEqual(["1,120,8", "2,180,12"]);
        expect(sent().filter((s) => s.startsWith("WITH "))).toHaveLength(2);
        const parts = await pivotFor(builder);
        const rows = result(await parts.rows());
        const totals = result(await parts.totals());
        expect(rows && resultRows(rows).map((row) => Number(row[pivotColumns.total(0)]))).toEqual(
          orders,
        );
        expect(totals && Number(resultRows(totals)[0]?.[pivotColumns.total(0)])).toBe(300);
        expect(sent().filter((s) => s.startsWith("WITH "))).toHaveLength(3);

        return parts;
      });
      await replace(changes.mixed.after);
      await withActivityStatements(id, async (sent) => {
        expect(await mail()).toBeNull();
        // SQLite knows an expression's kind only when it reads the values.
        expect(sent()).toHaveLength(engine === "sqlite" ? 3 : 1);
        expect(await guest()).toBe("This question cannot be shown.");
        const failed = failure(await opened.rows());
        expect(failed?.code).toBe(engine === "upload" ? "conflict" : "invalid-query");
        expect(sent().length).toBeGreaterThan(0);
        const observed = await published(builder);
        expect(sent()).toEqual([select, select]);
        const expected = { data: [rid, changes.mixed.after.orders, returns] };
        expect(await observed()).toMatchObject(expected);
        const stored = await world.admin.ok(questionRoutes.get, { params: { id: sql } });
        expect(stored.resultColumns.find((c) => c.name === "orders")?.baseType).toBe("integer");
        await refresh();
        expect(await guest()).toMatchObject(expected);
        expect(await mail()).toEqual(["1,0008,8", "2,not known,12"]);
      });
    }, 60_000);
    for (const name of Object.keys(changes) as ChangeName[]) {
      it(`reads the right output or refuses after ${name}`, async (ctx) => {
        const source = world.sources.get(engine);
        if (!source) return ctx.skip(`No ${engine} server`);
        const { id, replace } = source;
        const change: Change =
          name === "blank"
            ? {
                ...changes.blank,
                text: cross(`10 AS ${world.quote(engine, engine === "sqlite" ? "" : "   ")}`),
              }
            : name === "decimalText" && (engine === "upload" || engine === "duckdb")
              ? { after: { ...base, orders: ["v120.5", "v180.5"] } }
              : changes[name];
        if ((name === "unique" || name === "firstOfTwo") && engine === "influxdb") {
          await replace(change.before ?? base);
          expect(
            failure(await run(await save("Repeated", native(id, repeated))))?.message,
          ).toContain("Two columns");
          return;
        }
        await replace(change.before ?? base);
        const report = await reports(
          id,
          change,
          engine === "mariadb" && (name === "firstOfTwo" || name === "unique"),
        );
        const direct =
          name === "text" || name === "mixed"
            ? await save(
                "Codes",
                built(id, report.id, {
                  fields: [col("orders")],
                  orderBy: [{ by: col("rid"), direction: "asc" }],
                }),
              )
            : undefined;
        const guest = direct ? await published(direct) : undefined;
        await replace(change.after);
        const lease = await world.server.services.connections.lease(id);
        const spy = vi.spyOn(lease.connection, "run");
        try {
          for (const [index, path] of paths.entries()) {
            if ((engine === "upload") !== (path === "upload")) continue;
            const unreadable =
              (engine === "clickhouse" && name === "dotted") ||
              (engine === "mariadb" && (name === "unusedRepeat" || name === "suffix"));
            const verdict = (unreadable ? refuse : verdicts[name])[index];
            spy.mockClear();
            const read = report.read[path];
            if (!read) {
              expect(path).toBe("visitor");
              expect(verdict).toBe("refuse");
              continue;
            }
            const got = await read();
            const values = change.field ? [150, 150] : orders;
            if (!Array.isArray(got)) {
              if (verdict === "refuse")
                expect.soft(got, path).toBe("This question cannot be shown.");
              else expect.soft(got, path).toMatchObject({ data: [[300]] });
            } else if (verdict === "right") {
              const answer = result(got);
              const pos =
                path === "next"
                  ? (answer?.columns.findIndex((c) => c.name === report.field) ?? -1)
                  : 0;
              const wanted =
                path === "next"
                  ? [values[1]]
                  : path === "joined" || path === "combined"
                    ? values
                    : [300];
              expect.soft(answer?.data[pos] ?? failure(got), path).toEqual(wanted);
            } else {
              expect.soft(failure(got) ?? result(got)?.data, path).toMatchObject(
                verdict === "expired"
                  ? { code: "conflict" }
                  : {
                      code: "invalid-query",
                      message: expect.stringMatching(/Activity.*Run .*again/),
                      details: { questionId: report.id },
                    },
              );
            }
            const sent = spy.mock.calls.map(([q]) => String(q.text));
            expect
              .soft(
                sent.some((s) => s.includes(change.text ?? select)),
                path,
              )
              .toBe(true);
            if (verdict === "right") {
              const own = sent.filter((s) => s.includes(change.text ?? select));
              expect
                .soft(own, path)
                .toEqual([expect.any(String), expect.stringMatching(/^WITH .* AS c0/s), own[0]]);
            }
          }
          if (direct && guest) {
            expect.soft(failure(await run(direct))).toMatchObject({
              code: "invalid-query",
              message: expect.stringMatching(/Activity.*orders.*now text.*whole number/),
              details: { questionId: report.id },
            });
            expect.soft(await guest()).toBe("This question cannot be shown.");
          }
          if (
            [
              "repeat",
              "suffix",
              "text",
              "mixed",
              "unique",
              "firstOfTwo",
              "blank",
              "decimal",
            ].includes(name)
          ) {
            const refresh = await run(report.id);
            if (engine === "influxdb" && ["repeat", "suffix"].includes(name)) {
              expect(failure(refresh)?.message).toContain("Two columns");
              return;
            }
            expect(result(refresh)).toBeDefined();
            if (direct && guest) {
              expect(result(await run(direct))?.data).toEqual([change.after.orders]);
              expect(await guest()).toMatchObject({ data: [change.after.orders] });
            } else if (name === "decimal") {
              expect(result(await run(report.builder))?.data).toEqual([[301]]);
              expect(await report.visitor?.()).toMatchObject({ data: [[301]] });
            } else if (name === "suffix" && engine !== "mariadb") {
              expect(result(await run(report.builder))?.data).toEqual([[300]]);
              expect(await report.visitor?.()).toMatchObject({ data: [[300]] });
            } else {
              expect(failure(await run(report.builder))).toMatchObject({
                code: "invalid-query",
                message: expect.stringMatching(/Activity.*Run .*again/),
                details: { questionId: report.id },
              });
              if (report.visitor)
                expect(await report.visitor()).toBe("This question cannot be shown.");
            }
          }
        } finally {
          spy.mockRestore();
          lease.release();
        }
      }, 60_000);
    }
    if (engine === "postgres" || engine === "clickhouse") {
      it("uses two descriptions per distinct card over a single named SQL column", async (ctx) => {
        const source = world.sources.get(engine);
        if (!source) return ctx.skip();
        const { id, replace } = source;
        await replace(base);
        const sql = await save("Activity", native(id, select));
        await runResult(world.admin, runRoutes.question, ask(sql));
        const board = await world.admin.ok(dashboardRoutes.create, {
          body: { collectionId: ROOT_COLLECTION_ID, name: "Sales" },
        });
        const cards: CardInput[] = [];
        for (let i = 0; i < 20; i++) {
          const questionId = await save(
            "Orders",
            built(id, sql, {
              ...sum("orders"),
              filters: [call(">", [col("rid"), { type: "literal", value: -i }])],
            }),
          );
          cards.push({
            id: newId(),
            kind: "question" as const,
            questionId,
            tabId: null,
            x: 0,
            y: 4 * i,
            w: 4,
            h: 4,
          });
        }
        await world.admin.ok(dashboardRoutes.save, {
          params: { id: board.id },
          body: {
            name: "Sales",
            revision: board.revision,
            description: null,
            tabs: [],
            parameters: [],
            cards,
          },
        });
        await withActivityStatements(id, async (sent) => {
          const events = await runEvents(world.admin, runRoutes.dashboard, {
            params: { id: board.id },
            body: { cardIds: cards.map((c) => c.id), fresh: true },
          });
          expect(events.filter((e) => e.type === "error")).toEqual([]);
          expect(events.filter((e) => e.type === "result").map((e) => e.result.data)).toEqual(
            Array.from({ length: 20 }, () => [[300]]),
          );
          const calls = sent();
          expect(calls.filter((text) => text.startsWith("WITH "))).toHaveLength(20);
          expect(calls.filter((text) => !text.startsWith("WITH "))).toHaveLength(40);
        });
      }, 60_000);
    }
    it("reads a unique measure by name beside used and unused repeats", async (ctx) => {
      const source = world.sources.get(engine);
      if (!source) return ctx.skip();
      const { id, replace } = source;
      const suffix = engine === "sqlite" ? "orders:1" : engine === "duckdb" ? "orders_1" : null;
      for (const mode of ["mixed", "unused", "suffix"]) {
        if (mode === "suffix" && !suffix) continue;
        const label = mode === "suffix" && suffix ? suffix : "orders";
        const first = { rid, [label]: orders, returns };
        const moved = { rid, returns, [label]: orders };
        await replace(first);
        const sql = await save(
          "Activity",
          native(id, "SELECT *, rid AS category, rid AS category FROM activity"),
        );
        const own = await run(sql);
        if (engine === "influxdb") {
          expect(failure(own)?.code).toBe("query-failed");
          return;
        }
        const category = result(own)?.columns.find((c) => c.reportedName === "category")?.name;
        if (!category) throw Error("Missing category");
        const mixed = mode === "mixed";
        const aggregates = [
          { name: "sales", displayName: "Sales", expr: call("sum", [col(label)]) },
        ];
        if (mixed)
          aggregates.push({
            name: "other",
            displayName: "Other",
            expr: call("sum", [col(category)]),
          });
        const report = await save("Totals", built(id, sql, { aggregations: aggregates }));
        const lease = await world.server.services.connections.lease(id);
        const real = lease.connection.run.bind(lease.connection);
        let step = 0;
        const spy = vi.spyOn(lease.connection, "run").mockImplementation(async (req, opts) => {
          step++;
          // An upload replaces the connection as well as the table.
          if (engine !== "upload") {
            if (step === 2) await replace(moved);
            if (step === 3) await replace(first);
          }
          return real(req, opts);
        });
        try {
          const events = await run(report);
          const calls = spy.mock.calls.map(([req]) => String(req.text));
          step = 0;
          const file = await rawRequest(world.server, world.admin, runRoutes.downloadQuestion, {
            params: { id: report },
            body: { revision: 1, format: "csv" },
          });
          const csv = await file.text();
          if (engine === "mariadb") {
            expect.soft(failure(events)?.message, mode).toMatch(/distinct names/i);
            expect.soft(calls, mode).toHaveLength(1);
            expect.soft(file.status).toBe(422);
            expect.soft(csv).toMatch(/distinct names/i);
          } else {
            expect
              .soft(result(events)?.data ?? failure(events), mode)
              .toEqual(mixed ? [[300], [3]] : [[300]]);
            expect.soft(file.status).toBe(200);
            expect.soft(csv, mode).toBe(mixed ? "Sales,Other\r\n300,3\r\n" : "Sales\r\n300\r\n");
            expect.soft(calls).toHaveLength(3);
            expect.soft(calls[1], mode).toContain(world.quote(engine, label));
          }
        } finally {
          spy.mockRestore();
          lease.release();
        }
      }
    }, 60_000);
    if (engine === "upload") return;
    if (engine === "postgres" || engine === "pglite") {
      it("keeps an integer when its database type widens from int4 to int8", async (ctx) => {
        const source = world.sources.get(engine);
        if (!source) return ctx.skip();
        const { id, replace } = source;
        await replace(base);
        const sql = await save("Whole numbers", native(id, select));
        const initial = await runResult(world.admin, runRoutes.question, ask(sql));
        expect(initial.columns.find((c) => c.name === "orders")?.databaseType).toBe("int4");
        const question = await save("Orders", built(id, sql, sum("orders")));
        await replace({ ...base, orders: [2147483648, 2147483649] });
        const lease = await world.server.services.connections.lease(id);
        const spy = vi.spyOn(lease.connection, "run");
        try {
          expect(result(await run(question))?.data).toEqual([[4294967297]]);
          const calls = spy.mock.calls.map(([req]) => req.text);
          expect(calls).toEqual([
            expect.stringContaining(select),
            expect.stringContaining('d0."orders"'),
            calls[0],
          ]);
          await replace({ ...base, orders: [9007199254740993n, 2n] });
          expect(result(await run(question))?.data).toEqual([["9007199254740995"]]);
          const rows = await save("Orders", built(id, sql, { fields: [col("orders")] }));
          expect((await download(rows)).trim().split("\r\n")).toEqual([
            "orders",
            "9007199254740993",
            "2",
          ]);
        } finally {
          spy.mockRestore();
          lease.release();
        }
      });
    }
    const reads = ["legacy", "reported"];
    // A repeated name cannot be saved as a pair on a source with named JSON rows.
    if (engine !== "influxdb") reads.push("repeated name");
    for (const read of reads) {
      const repeated = read === "repeated name";
      const changes = repeated ? ["before"] : ["before", "after", "undo"];
      if (engine === "influxdb" && read === "legacy") changes.push("missing");
      for (const when of changes) {
        const title =
          when === "missing"
            ? "refuses a name removed only during execution"
            : when === "undo"
              ? "reads by name during a change undone before verification"
              : `refuses a change ${when} execution`;
        it(`${title} (${read})`, async (ctx) => {
          const legacy = read === "legacy";
          const source = world.sources.get(engine);
          if (!source) return ctx.skip();
          const { id, replace } = source;
          await replace(base);
          const text = repeated ? "SELECT *, rid AS rid FROM activity" : select;
          const sql = await save("Nightly", native(id, text));
          const original = await runResult(world.admin, runRoutes.question, ask(sql));
          if (legacy) {
            const resultColumns = original.columns.map(
              ({ reportedName: _, encoding: _e, ...c }) => c,
            );
            await world.server.services.db
              .update(questions)
              .set({ resultColumns })
              .where(eq(questions.id, sql));
          }
          const key = repeated ? (original.columns[0]?.name ?? "") : "orders";
          const total = await save("Orders", built(id, sql, sum(key)));
          expect(result(await run(total))?.data).toEqual([[repeated ? 3 : 300]]);
          const lease = await world.server.services.connections.lease(id);
          const real = lease.connection.run.bind(lease.connection);
          const calls: string[] = [];
          const spy = vi.spyOn(lease.connection, "run").mockImplementation(async (req, opts) => {
            calls.push(String(req.text));
            // InfluxDB sorts fields by name. Move orders down one place
            // while keeping both its name and the number of columns.
            const moved: Activity =
              when === "missing"
                ? { aaa: returns, rid, returns: orders }
                : engine === "influxdb"
                  ? { aaa: returns, orders, rid }
                  : { rid, returns, orders };
            if (calls.length === 2 && when !== "after") await replace(moved);
            if (calls.length === 3 && when !== "before")
              await replace(when === "undo" || when === "missing" ? base : moved);
            return real(req, opts);
          });
          try {
            const got = await run(total);
            if (when === "missing") {
              expect(failure(got)?.code).toBe("query-failed");
            } else if (when === "undo") {
              expect(result(got)?.data ?? failure(got)).toEqual([[300]]);
            } else
              expect(failure(got) ?? result(got)?.data).toMatchObject({
                code: "invalid-query",
                message: expect.stringMatching(/Nightly.*changed while.*Run .*again/),
                details: { questionId: sql },
              });
            expect(calls).toEqual([
              expect.stringContaining(text),
              expect.stringMatching(/^WITH .*activity/s),
              calls[0],
            ]);
            const first = spy.mock.calls[0]?.[1];
            for (const [, options] of spy.mock.calls) {
              expect(options.runId).toBe(first?.runId);
              expect(options.place).toBe(first?.place);
              expect(options.signal).toBe(first?.signal);
            }
            if (!repeated) {
              expect(calls[1]).toContain(world.quote(engine, "orders"));
              const stored = await world.admin.ok(questionRoutes.get, { params: { id: sql } });
              expect(stored.resultColumns.find((c) => c.name === "orders")?.reportedName).toBe(
                legacy ? undefined : "orders",
              );
            }
          } finally {
            spy.mockRestore();
            lease.release();
          }
        });
      }
    }
  });
}
