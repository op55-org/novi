import type { TableMetadata } from "@novi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient, fetchTables, type TableAddress, tableKey } from "../src/api/index.ts";
import { sqlCatalog } from "../src/features/questions/sql/source.ts";
import { customers, DATASOURCE, orders } from "./questions/fixtures.tsx";
import { tableFieldsAnswer, tableListAnswer } from "./tables.ts";
import { type Call, refuse, Wire } from "./wire.ts";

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
    await vi.waitFor(() => expect(held.count()).toBe(1));
    leaving.abort();
    await expect(read).rejects.toBeDefined();
    // The request was stopped: it no longer waits for its answer.
    await vi.waitFor(() => expect(held.count()).toBe(0));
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
    await vi.waitFor(() => expect(held.count()).toBe(1));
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
