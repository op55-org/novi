import { describe, expect, it } from "vitest";
import { warehouse } from "./admin/people/helpers.ts";
import { customers, orders } from "./questions/fixtures.tsx";
import { tableFieldsAnswer, tableListAnswer } from "./tables.ts";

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
