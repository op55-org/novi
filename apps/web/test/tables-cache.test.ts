import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { metadataRoutes, type TableMetadata } from "@novi/core";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiQuery,
  createQueryClient,
  fetchTables,
  savedTable,
  type TableAddress,
  tableByIdQuery,
  tableKey,
} from "../src/api/index.ts";
import { catalogCompletion } from "../src/features/questions/sql/completion.ts";
import { sqlCatalog } from "../src/features/questions/sql/source.ts";
import { customers, DATASOURCE, datasource, orders } from "./questions/fixtures.tsx";
import { tableFieldsAnswer, tableListAnswer } from "./tables.ts";
import { type Call, ok, refuse, Wire } from "./wire.ts";

/**
 * The page's cache of tables with their fields: the tables asked for at one
 * moment are read together, at most 100 in a request for each data source;
 * what is held is not read again while it is fresh; what is not there for
 * the person is held as null; and a read nobody waits for any more is
 * stopped.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const OTHER = "0193a000-0000-7000-8000-0000000000bb";

function many(count: number, datasourceId: string): TableMetadata[] {
  return Array.from({ length: count }, (_, index) => ({
    ...customers,
    id: `0193a000-0000-7000-b000-${String(index + 1).padStart(12, "0")}`,
    datasourceId,
    name: `t${String(index + 1).padStart(3, "0")}`,
  }));
}

/** A server holding `bySource`'s tables, answering reads by name as the server does. */
function serving(bySource: Record<string, TableMetadata[]>) {
  const wire = new Wire((call: Call) => {
    const source = /^\/api\/v1\/datasources\/([^/]+)\/tables\/fields$/.exec(call.path)?.[1];
    if (call.method !== "POST" || !source) return refuse(404, "not-found", "No such route.");
    return tableFieldsAnswer(bySource[source] ?? [], call.body);
  });
  vi.stubGlobal("fetch", wire.fetch);
  return wire;
}

const at = (datasourceId: string, table: string): TableAddress => ({
  datasourceId,
  schema: null,
  table,
});

const asked = (wire: Wire) =>
  wire.callsTo("POST", /\/tables\/fields$/).map((call) => ({
    path: call.path,
    count: Array.isArray(call.body?.tables) ? call.body.tables.length : 0,
  }));

describe("the page's cache of tables", () => {
  it("reads what is asked for at once in requests of at most 100, one source's apart", async () => {
    const tables = many(150, DATASOURCE);
    const wire = serving({ [DATASOURCE]: tables, [OTHER]: [{ ...orders, datasourceId: OTHER }] });
    const client = createQueryClient();
    const addresses = [
      ...tables.map((table) => at(DATASOURCE, table.name)),
      at(OTHER, "orders"),
      at(DATASOURCE, "gone"),
    ];
    const read = await fetchTables(client, addresses);
    expect(read.slice(0, 150).map((table) => table?.name)).toEqual(tables.map((t) => t.name));
    expect(read[150]?.datasourceId).toBe(OTHER);
    // Not there for the person: held as an answer, null.
    expect(read[151]).toBeNull();
    expect(client.getQueryData(tableKey(at(DATASOURCE, "gone")))).toBeNull();
    expect(asked(wire)).toEqual([
      { path: `/api/v1/datasources/${DATASOURCE}/tables/fields`, count: 100 },
      { path: `/api/v1/datasources/${DATASOURCE}/tables/fields`, count: 51 },
      { path: `/api/v1/datasources/${OTHER}/tables/fields`, count: 1 },
    ]);

    // Held and fresh: nothing is read again.
    await fetchTables(client, addresses.slice(0, 10));
    expect(asked(wire)).toHaveLength(3);
  });

  it("stops a read nobody waits for any more, and disowns it", async () => {
    const wire = serving({ [DATASOURCE]: [orders, customers] });
    const held = wire.hold("POST", /\/tables\/fields$/);
    const client = createQueryClient();
    const leaving = new AbortController();
    const read = fetchTables(client, [at(DATASOURCE, "orders")], leaving.signal);
    await waitFor(() => expect(held.count()).toBe(1));
    leaving.abort();
    await expect(read).rejects.toBeDefined();
    // The request was stopped: it no longer waits for its answer.
    await waitFor(() => expect(held.count()).toBe(0));
    held.end();
    expect(client.getQueryData(tableKey(at(DATASOURCE, "orders")))).toBeUndefined();
  });

  it("keeps a read another still waits for", async () => {
    const wire = serving({ [DATASOURCE]: [orders, customers] });
    const held = wire.hold("POST", /\/tables\/fields$/);
    const client = createQueryClient();
    const leaving = new AbortController();
    const first = fetchTables(client, [at(DATASOURCE, "orders")], leaving.signal);
    const second = fetchTables(client, [at(DATASOURCE, "orders")]);
    await waitFor(() => expect(held.count()).toBe(1));
    leaving.abort();
    await expect(first).rejects.toBeDefined();
    expect(held.count()).toBe(1);
    held.end();
    expect((await second)[0]?.name).toBe("orders");
    expect(asked(wire)).toHaveLength(1);
  });
});

it("completes an exact table beyond the first part, and never guesses from a partial search", async () => {
  const tables = many(110, DATASOURCE).map((table, index) => ({
    ...table,
    schema: `s${index}`,
    name: index === 0 || index === 109 ? "orders" : `orders_${index}`,
  }));
  const wire = new Wire((call) =>
    call.method === "POST" ? tableFieldsAnswer(tables, call.body) : tableListAnswer(tables, call),
  );
  vi.stubGlobal("fetch", wire.fetch);
  const catalog = sqlCatalog(createQueryClient(), DATASOURCE);
  expect((await catalog.table({ schema: "s109", name: "orders" }))?.id).toBe(tables[109]?.id);
  expect(wire.calls.map((call) => call.body)).toEqual([
    { tables: [{ schema: "s109", name: "orders" }] },
  ]);
  expect(await catalog.table({ schema: null, name: "orders" })).toBeUndefined();
  await catalog.tables("x".repeat(201));
  expect(wire.calls.at(-1)?.query?.get("q")).toHaveLength(200);
});

describe.each(["before", "after"])("a read answered %s a save", (order) => {
  it.each(["list", "id", "name"])("keeps the save by %s", async (kind) => {
    const client = createQueryClient();
    const wire = new Wire((call) =>
      call.method === "POST"
        ? tableFieldsAnswer([orders], call.body)
        : call.path.endsWith("table-list")
          ? tableListAnswer([orders], call)
          : ok(orders),
    );
    vi.stubGlobal("fetch", wire.fetch);
    const held = wire.hold(kind === "name" ? "POST" : "GET", /./);
    const listed = apiQuery(metadataRoutes.tableList, {
      params: { id: DATASOURCE },
      query: { limit: 50 },
    });
    const opened = tableByIdQuery(client, orders.id, DATASOURCE);
    const address = at(DATASOURCE, orders.name);
    const read = (
      kind === "list"
        ? client.fetchQuery(listed)
        : kind === "id"
          ? client.fetchQuery(opened)
          : fetchTables(client, [address])
    ).catch(() => undefined);
    await waitFor(() => expect(held.count()).toBe(1));
    if (order === "before") {
      held.end();
      await read;
    }
    savedTable(client, { ...orders, displayName: "Incoming" }, ["displayName"]);
    held.end();
    await read;
    expect(client.getQueryData(opened.queryKey)?.displayName).toBe("Incoming");
    expect(client.getQueryData<TableMetadata>(tableKey(address))?.displayName).toBe("Incoming");
    expect(client.getQueryData(listed.queryKey)?.tables[0]?.displayName).toBe(
      kind === "list" && order === "before" ? "Incoming" : undefined,
    );
  });
});
it("reads searches again when a rename changes which lists include the table", async () => {
  const client = createQueryClient();
  let table = { ...orders, displayName: "Incoming" };
  const wire = new Wire((call) => tableListAnswer([table], call));
  vi.stubGlobal("fetch", wire.fetch);
  const catalog = sqlCatalog(client, DATASOURCE);
  expect((await catalog.tables("Incoming")).tables).toHaveLength(1);
  expect((await catalog.tables("Outgoing")).tables).toHaveLength(0);
  table = { ...table, displayName: "Outgoing" };
  savedTable(client, table, ["displayName"]);
  expect((await catalog.tables("Incoming")).tables).toHaveLength(0);
  expect((await catalog.tables("Outgoing")).tables).toHaveLength(1);
});

it("never reuses a fresh SQL search or fields after a refused refresh", async () => {
  const client = createQueryClient();
  const wire = new Wire((call) =>
    call.method === "POST"
      ? tableFieldsAnswer([orders], call.body)
      : tableListAnswer([orders], call),
  );
  vi.stubGlobal("fetch", wire.fetch);
  const catalog = sqlCatalog(client, DATASOURCE);
  expect((await catalog.tables("orders")).tables).toHaveLength(1);
  expect((await catalog.fields(orders)).length).toBeGreaterThan(0);
  const query = apiQuery(metadataRoutes.tableList, {
    params: { id: DATASOURCE },
    query: { limit: 50, q: "orders" },
  });
  wire.failWhile("GET", /table-list$/, () =>
    refuse(403, "forbidden", "You cannot see this source."),
  );
  await expect(client.fetchQuery({ ...query, staleTime: 0 })).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(catalog.tables("orders")).rejects.toMatchObject({ code: "forbidden" });
  expect(await catalog.fields(orders)).toHaveLength(0);
});

it.each([
  ["list", "id"],
  ["id", "list"],
  ["name", "id"],
  ["id", "name"],
] as const)("disowns a first read by %s overtaken by a refusal by %s", async (older, newer) => {
  const client = createQueryClient();
  const wire = new Wire((call) =>
    call.method === "POST"
      ? tableFieldsAnswer([orders], call.body)
      : call.path.endsWith("table-list")
        ? tableListAnswer([orders], call)
        : ok(orders),
  );
  vi.stubGlobal("fetch", wire.fetch);
  const list = apiQuery(metadataRoutes.tableList, {
    params: { id: DATASOURCE },
    query: { limit: 50 },
  });
  const link = tableByIdQuery(client, orders.id, DATASOURCE);
  const address = at(DATASOURCE, orders.name);
  const read = {
    list: () => client.fetchQuery(list),
    id: () => client.fetchQuery(link),
    name: () => fetchTables(client, [address]),
  };
  const held = wire.hold(
    older === "name" ? "POST" : "GET",
    older === "id" ? /\/tables\// : /table-list$|fields$/,
  );
  const pending = read[older]().catch(() => undefined);
  await waitFor(() => expect(held.count()).toBe(1));
  wire.failWhile("GET", /./, () => refuse(404, "not-found", "No longer available."));
  wire.failWhile("POST", /fields$/, () => ok({ tables: [] }));
  if (newer === "id") expect(await read.id()).toBeNull();
  else if (newer === "name") expect(await read.name()).toEqual([null]);
  else await expect(read.list()).rejects.toMatchObject({ code: "not-found" });
  held.end();
  await pending;
  expect(client.getQueryData(list.queryKey)?.tables).toBeUndefined();
  expect(client.getQueryData(link.queryKey)?.id).toBeUndefined();
  expect(client.getQueryData<TableMetadata>(tableKey(address))?.id).toBeUndefined();
});

it("looks up SQL names and prefixes inside the schema with the declared case rule", async () => {
  const tables = many(112, DATASOURCE).map((table, i) => ({
    ...table,
    schema: `d${i}`,
    name: i === 1 ? "CaseName" : "orders",
  }));
  const wire = new Wire((call) =>
    call.method === "POST" ? tableFieldsAnswer(tables, call.body) : tableListAnswer(tables, call),
  );
  vi.stubGlobal("fetch", wire.fetch);
  const catalog = sqlCatalog(createQueryClient(), DATASOURCE);
  expect((await catalog.tables("ord", "d111")).tables.map((table) => table.schema)).toEqual([
    "d111",
  ]);
  expect((await catalog.table({ schema: "D111", name: "ORDERS" }, true))?.id).toBe(tables[111]?.id);
  expect((await catalog.table({ schema: "d1", name: "casename" }, true))?.name).toBe("CaseName");
  expect(await catalog.table({ schema: null, name: "ORDERS" }, true)).toBeUndefined();
  expect(await catalog.table({ schema: "d1", name: "casename" })).toBeUndefined();
});

it("checks a table again after a refusal on saved choices without declaring it missing", async () => {
  const client = createQueryClient();
  const wire = new Wire((call) =>
    call.method === "POST"
      ? tableFieldsAnswer([orders], call.body)
      : refuse(404, "not-found", "The list is unavailable."),
  );
  vi.stubGlobal("fetch", wire.fetch);
  const catalog = sqlCatalog(client, DATASOURCE);
  expect((await catalog.fields(orders)).length).toBeGreaterThan(0);
  await expect(
    client.fetchQuery(
      apiQuery(metadataRoutes.questions, { params: { id: DATASOURCE }, query: { limit: 50 } }),
    ),
  ).rejects.toMatchObject({ code: "not-found" });
  expect((await catalog.fields(orders)).length).toBeGreaterThan(0);
  expect(wire.callsTo("POST", /fields$/)).toHaveLength(2);
});

it("offers the right kind of SQL name through the editor and its paged catalog", async () => {
  const syntax = datasource.languages?.[0]?.syntax;
  if (!syntax) throw new Error("The SQL fixture needs syntax.");
  const tables = many(112, DATASOURCE).map((table, i) => ({
    ...table,
    schema: `d${String(i).padStart(3, "0")}`,
    name: "orders",
    fields: table.fields.map((field) => ({ ...field, name: `only_${i}_${field.name}` })),
  }));
  tables.push(
    { ...orders, schema: "orders", name: "items" },
    {
      ...customers,
      schema: "d001",
      name: "CaseName",
      // A replaced file spells one column in other letters than its field.
      fields: customers.fields.map((field) =>
        field.name === "country" ? { ...field, storedAs: "Country" } : field,
      ),
    },
  );
  const wire = new Wire((call) =>
    call.method === "POST" ? tableFieldsAnswer(tables, call.body) : tableListAnswer(tables, call),
  );
  vi.stubGlobal("fetch", wire.fetch);
  const complete = catalogCompletion(sqlCatalog(createQueryClient(), DATASOURCE), {
    ...syntax,
    identifierCase: "insensitive",
  });
  const offered = async (doc: string) => {
    const result = await complete(
      new CompletionContext(EditorState.create({ doc }), doc.length, true),
    );
    return result?.options.map((choice) => choice.label) ?? [];
  };
  expect(await offered("select * from orders.")).toEqual(["items"]);
  expect(await offered("select * from d111.ord")).toEqual(["orders"]);
  expect(await offered("select * from d001.orders join d111.orders o on o.")).toContain(
    "only_111_id",
  );
  expect(await offered("select * from D111.ORDERS o where o.")).toContain("only_111_id");
  const cased = await offered("select * from d001.casename x where x.");
  expect(cased).toEqual(expect.arrayContaining(["id", "Country"]));
  expect(cased).not.toContain("country");
  expect(await offered("select * from orders o where o.")).toEqual([]);
});
