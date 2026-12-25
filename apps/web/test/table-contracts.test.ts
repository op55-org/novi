import { call, col, lit, type TableMatch } from "@novi/core";
import { describe, expect, it } from "vitest";
import { warehouse } from "./admin/people/helpers.ts";
import { customers, datasource, orders } from "./questions/fixtures.tsx";
import { tableFieldsAnswer, tableListAnswer, tableSearchAnswer } from "./tables.ts";
import { ok, refuse, Wire } from "./wire.ts";

describe("the metadata fakes", () => {
  it("checks the request before answering, and binds the cursor to its source and search", () => {
    const list = (id: string, query: Record<string, string>) =>
      tableListAnswer([orders, customers], {
        method: "GET",
        path: `/api/v1/datasources/${id}/table-list`,
        query: new URLSearchParams(query),
        body: undefined,
      });
    const id = orders.datasourceId;
    const { nextCursor: cursor } = list(id, { limit: "1" }).body as { nextCursor: string };
    expect(list(id, { cursor }).status).toBe(200);
    expect(list(customers.id, { cursor }).status).toBe(400);
    const invalid: Record<string, string>[] = [
      { cursor, q: "o" },
      { cursor, buildable: "true" },
      { q: "x".repeat(201) },
      { extra: "value" },
    ];
    for (const query of invalid) {
      expect(list(id, query).status).toBe(400);
    }
    expect(tableFieldsAnswer([orders], { tables: [{ name: orders.name }] }).status).toBe(400);
    expect(tableFieldsAnswer([orders], { tableIds: [orders.id], extra: true }).status).toBe(400);
    expect(
      tableFieldsAnswer([{ ...orders, active: false }], { tableIds: [orders.id] }).body,
    ).toEqual({ tables: [] });
  });
  describe("searching the tables of every source", () => {
    const ANA = "01a24000-0000-7000-8000-000000000001";
    const BEN = "01a24000-0000-7000-8000-000000000002";
    /** Tables by display name and the last figure of their ids; their own names go the other way. */
    const named = (...names: [displayName: string, id: number][]) =>
      names.map(([displayName, id]) => ({
        ...orders,
        id: `0193a000-0000-7000-9000-00000000000${id}`,
        name: `t${9 - id}`,
        displayName,
      }));
    const search = (
      reader: string,
      query: Record<string, string>,
      tables = named(["Events", 1], ["Entries", 2], ["Sessions", 3]),
    ) =>
      tableSearchAnswer(reader, [{ source: datasource, tables }], {
        method: "GET",
        path: "/api/v1/search/tables",
        query: new URLSearchParams(query),
        body: undefined,
      });
    const cursorOf = (query: Record<string, string>) =>
      (search(ANA, query).body as { nextCursor: string }).nextCursor;

    it("goes on for the reader and under the words a cursor was given for, as typed", () => {
      const cursor = cursorOf({ q: "e", limit: "1" });
      expect(search(ANA, { q: "e", cursor }).status).toBe(200);
      expect(search(ANA, { q: " e ", cursor }).status).toBe(200);
      expect(search(BEN, { q: "e", cursor }).status).toBe(400);
      expect(search(ANA, { q: "E", cursor }).status).toBe(400);
      expect(search(ANA, { q: "s", cursor }).status).toBe(400);
    });

    it("orders as the server does: by the match, the name without case as bytes, then the id", () => {
      const order = (q: string, ...names: [string, number][]) =>
        (search(ANA, { q }, named(...names)).body as { tables: TableMatch[] }).tables.map(
          (table) => `${table.displayName} ${table.id.at(-1)}`,
        );
      expect(order("report", ["Report 9", 1], ["My report", 2], ["Report 10", 3])).toEqual([
        "Report 10 3",
        "Report 9 1",
        "My report 2",
      ]);
      // A name before the longer one it begins, whatever follows; one name twice goes by id.
      expect(
        order("report", ["Report !x", 1], ["report", 4], ["Report -x", 2], ["Report", 3]),
      ).toEqual(["Report 3", "report 4", "Report !x 1", "Report -x 2"]);
      // Only the first 200 characters of a name are read: past them, the id decides.
      const long = "a".repeat(200);
      expect(order("a", [`${long}z`, 1], [`${long}b`, 2]).map((each) => each.at(-1))).toEqual([
        "1",
        "2",
      ]);
    });

    it("refuses what the contract refuses", () => {
      for (const query of [{ q: "a\0b" }, { q: " " }, { q: "a", extra: "x" }, {}] as Record<
        string,
        string
      >[]) {
        expect(search(ANA, query).status).toBe(400);
      }
    });
  });
  it("can return consecutive empty parts between short ones", () => {
    let cursor: string | null = null;
    for (const count of [1, 0, 0, 1]) {
      const query = new URLSearchParams();
      if (cursor !== null) query.set("cursor", cursor);
      const answer = tableListAnswer(
        [orders, customers],
        { method: "GET", path: "", query, body: undefined },
        { sizes: [1, 0, 0] },
      );
      const part = answer.body as { tables: unknown[]; nextCursor: string | null };
      expect(part.tables).toHaveLength(count);
      cursor = part.nextCursor;
    }
    expect(cursor).toBeNull();
  });
  it("refuses a bad schema search, a malformed grant and two grants on the same scope without saving", async () => {
    const { api, source } = warehouse();
    const path = `/api/v1/permissions/data/${source.id}`;
    expect((await api.fetch(`${path}/schemas?q=${"a".repeat(201)}`)).status).toBe(400);
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("Missing grants");
    for (const grants of [[{}], [...held.grants, held.grants[0]]]) {
      const response = await api.fetch(path, {
        method: "PUT",
        body: JSON.stringify({ revision: held.revision, grants }),
      });
      expect(response.status).toBe(400);
      expect(api.dataGrants.get(source.id)).toBe(held);
    }
  });
});

it("rejects a change before a fake or its interruption can act", async () => {
  const wire = new Wire(() => ok({}));
  wire.interrupt("PATCH", /questions/, () => refuse(409, "conflict", "Try again."));
  const change = (body: unknown) =>
    wire.fetch(`/api/v1/questions/${orders.id}`, { method: "PATCH", body: JSON.stringify(body) });
  const valid = { revision: 1, name: "Changed" };
  expect((await change({ ...valid, extra: true })).status).toBe(400);
  expect((await change(valid)).status).toBe(409);
  expect((await change(valid)).status).toBe(200);
});

it("leaves the grants and revision alone when the table or a column is not the grant's", async () => {
  const { api, source, orders } = warehouse();
  const other = api.addSource("Other", [["orders", "id:integer"]]);
  const held = api.dataGrants.get(source.id);
  if (!held) throw new Error("Missing grants");
  for (const tableId of [orders, api.tableId(other.id, "orders")]) {
    const grant = {
      ...held.grants[0],
      scope: { kind: "table", tableId },
      rowPolicy: call("=", [col(tableId === orders ? "absent" : "id"), lit(1)]),
    };
    const answer = await api.fetch(`/api/v1/permissions/data/${source.id}`, {
      method: "PUT",
      body: JSON.stringify({ revision: held.revision, grants: [...held.grants, grant] }),
    });
    expect(answer.status).toBe(400);
    expect(api.dataGrants.get(source.id)).toBe(held);
  }
});
