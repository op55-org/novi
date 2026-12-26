import type { RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  addJoin,
  type EditContext,
  joinCondition,
  joinPairs,
  joinSides,
  pairsCondition,
  resolve,
} from "../src/index.ts";
import {
  column,
  DATASOURCE,
  metadata,
  orders,
  ordersQuery,
  people,
  products,
  vendors,
} from "./fixtures.ts";

const context: EditContext = { metadata };
const peopleSource = { type: "table" as const, schema: "public", table: "people" };
const productsSource = { type: "table" as const, schema: "public", table: "products" };

describe("joins as pairs of columns", () => {
  it("reads one equality, or several joined by and, either way round", () => {
    const pair = { left: col("user_id"), right: col("id", { join: "people" }) };
    expect(joinPairs(call("=", [col("user_id"), col("id", { join: "people" })]), "people")).toEqual(
      [pair],
    );
    expect(joinPairs(call("=", [col("id", { join: "people" }), col("user_id")]), "people")).toEqual(
      [pair],
    );
    const two = call("and", [
      call("=", [col("user_id"), col("id", { join: "people" })]),
      call("=", [col("status"), col("name", { join: "people" })]),
    ]);
    expect(joinPairs(two, "people")).toHaveLength(2);
    expect(pairsCondition(joinPairs(two, "people") ?? [])).toEqual(two);
    expect(pairsCondition([pair])).toEqual(call("=", [pair.left, pair.right]));
  });

  it("does not read a condition of another shape", () => {
    expect(joinPairs(call(">", [col("user_id"), col("id", { join: "people" })]), "people")).toBe(
      undefined,
    );
    expect(joinPairs(call("=", [col("user_id"), lit(1)]), "people")).toBe(undefined);
    expect(joinPairs(call("=", [col("user_id"), col("total")]), "people")).toBe(undefined);
  });
});

describe("the columns each side may pair", () => {
  it("distinguishes known different count units from an unknown remote reading", () => {
    const elsewhere = "0193a000-0000-7000-8000-000000000002";
    const id = column("id", "integer", { databaseType: "count" });
    const reference = column("k", "integer", {
      databaseType: "count",
      temporalStorage: "epoch-seconds",
      foreignKey: { schema: "public", table: "products", column: "code" },
    });
    for (const storage of ["epoch-ms", "epoch-seconds"] as const) {
      const right = column("code", "integer", { databaseType: "count", temporalStorage: storage });
      const source = { ...products, columns: [id, right] };
      const metadata = {
        ...metadataFrom(
          [{ ...orders, columns: [id, reference] }, source],
          {},
          { [elsewhere]: { name: "Other", tables: [source] } },
        ),
        keyTypes: [
          {
            baseType: "integer" as const,
            pattern: "count",
            group: "whole",
            keepsKeyOnTransfer: true,
            timeChecks: { "epoch-ms": "milliseconds", "epoch-seconds": "seconds" },
          },
        ],
      };
      const remote = { ...productsSource, datasourceId: elsewhere };
      const query = ordersQuery({
        joins: [
          {
            source: remote,
            strategy: "left",
            alias: "f",
            on: call("=", [col("id"), col("id", { join: "f" })]),
          },
        ],
      });
      const fits = (source: typeof productsSource) => {
        const sides = joinSides(query, 0, { source }, { metadata });
        const a = sides?.left[0]?.columns.find((c) => c.name === "k");
        const b = sides?.right.find((c) => c.name === "code");
        if (!sides || !a || !b) throw Error("Missing time pair");
        return sides.fits(a, b);
      };
      const same = storage === "epoch-seconds";
      expect.soft(fits(productsSource)).toBe(same);
      expect.soft(fits(remote)).toBe(true);
      expect.soft(!!joinCondition(query, 0, productsSource, { metadata })).toBe(same);
      const explicit = addJoin(
        query,
        0,
        {
          source: productsSource,
          strategy: "left",
          on: (alias) => call("=", [col("k"), col("code", { join: alias })]),
        },
        { metadata },
      );
      const errors = resolve(explicit.query, metadata).diagnostics.filter(
        (d) => d.severity === "error",
      );
      if (same) expect(errors).toEqual([]);
      else expect(errors.map((e) => e.message).join(" ")).toMatch(/seconds.*milliseconds/i);
    }
  });

  it("offers the step's columns on the left and the joined table's on the right, before it is added", () => {
    const sides = joinSides(ordersQuery(), 0, { source: peopleSource }, context);
    expect(sides?.alias).toBe("people");
    expect(sides?.joined).toBe("People");
    expect(sides?.left.map((group) => group.displayName)).toEqual(["Orders", "Product", "User"]);
    expect(sides?.right.map((entry) => entry.ref)).toContainEqual(col("email", { join: "people" }));
    // Nothing was added.
    expect(ordersQuery().stages[0]?.joins).toBeUndefined();
  });

  it("offers the same for a join being changed, and the joins before it on the left", () => {
    const first = addJoin(ordersQuery(), 0, { source: peopleSource, strategy: "left" }, context);
    const second = addJoin(first.query, 0, { source: productsSource, strategy: "left" }, context);
    const sides = joinSides(second.query, 0, { index: 1 }, context);
    expect(sides?.alias).toBe("products");
    expect(sides?.left.map((group) => group.displayName)).toContain("People");
    expect(sides?.right.some((entry) => entry.name === "title")).toBe(true);
  });

  it("offers nothing for a table the person may not build on", () => {
    const blocked = metadataFrom([orders, { ...people, buildable: false }, products, vendors], {});
    expect(
      joinSides(
        ordersQuery(),
        0,
        { source: peopleSource },
        { metadata: blocked, buildableOnly: true },
      ),
    ).toBeUndefined();
  });
});

describe("whether a join repeats rows", () => {
  it("is not said through the joined table's key, and is said at the join on any other column", () => {
    const counted = (query: StructuredQuery): StructuredQuery => ({
      ...query,
      stages: [{ ...query.stages[0], aggregations: [{ name: "count", expr: call("count", []) }] }],
    });
    const byKey = addJoin(ordersQuery(), 0, { source: peopleSource, strategy: "left" }, context);
    expect(joinCondition(ordersQuery(), 0, peopleSource, context)).toBeDefined();
    expect(resolve(counted(byKey.query), metadata).diagnostics).toEqual([]);
    const byName = addJoin(
      ordersQuery(),
      0,
      {
        source: peopleSource,
        strategy: "left",
        on: (alias) => call("=", [col("status"), col("name", { join: alias })]),
      },
      context,
    );
    expect(
      resolve(counted(byName.query), metadata).diagnostics.map((d) => [d.path, d.code]),
    ).toEqual([["stages[0].joins[0]", "join-repeats-rows"]]);
  });
});

describe("data of another data source", () => {
  const MARKETING = "0193a000-0000-7000-8000-0000000000c1";
  const CAMPAIGNS_QUESTION = "0193a000-0000-7000-8000-0000000000c2";
  const COMBINED_QUESTION = "0193a000-0000-7000-8000-0000000000c3";
  // Marketing has a table named as one of ours, whose key our orders' key names.
  const theirPeople = { ...people, displayName: "Their people" };
  const campaigns: RelationInfo = {
    schema: "public",
    name: "campaigns",
    displayName: "Campaigns",
    columns: [column("id", "integer", { primaryKey: true }), column("region", "string")],
  };
  const withMarketing = (buildable = true) =>
    metadataFrom(
      [orders, products, vendors, people],
      {
        [CAMPAIGNS_QUESTION]: {
          name: "Campaigns by person",
          datasourceId: MARKETING,
          columns: [
            {
              name: "id",
              displayName: "ID",
              baseType: "integer",
              kind: "raw",
              role: "dimension",
              field: { schema: "public", table: "people", column: "id" },
            },
            {
              name: "title",
              displayName: "Title",
              baseType: "string",
              kind: "raw",
              role: "dimension",
              // A field of the reading query's own data source, as Marketing's question names it.
              field: {
                schema: "public",
                table: "products",
                column: "title",
                datasourceId: DATASOURCE,
              },
            },
          ],
        },
        [COMBINED_QUESTION]: {
          name: "Orders with campaigns",
          datasourceId: DATASOURCE,
          combined: true,
          columns: [
            {
              name: "user_id",
              displayName: "User ID",
              baseType: "integer",
              kind: "raw",
              role: "dimension",
              // Read from Marketing's orders, whose key leads within Marketing only.
              field: {
                schema: "public",
                table: "orders",
                column: "user_id",
                datasourceId: MARKETING,
              },
            },
          ],
        },
      },
      {
        [MARKETING]: {
          name: "Marketing",
          tables: [{ ...theirPeople, buildable }, campaigns, orders],
        },
      },
    );
  const theirs = {
    type: "table" as const,
    datasourceId: MARKETING,
    schema: "public",
    table: "people",
  };

  it("is linked by no key, so its columns are paired, and each names its data source", () => {
    const given: EditContext = { metadata: withMarketing() };
    // Our orders' key names public.people, which Marketing has too: it leads to ours only.
    expect(joinCondition(ordersQuery(), 0, theirs, given)).toBeUndefined();
    expect(addJoin(ordersQuery(), 0, { source: theirs, strategy: "left" }, given).refused).toBe(
      "Novi found no single key that links these. Choose the columns whose values must match.",
    );
    const sides = joinSides(ordersQuery(), 0, { source: theirs }, given);
    expect(sides?.joined).toBe("Their people");
    const name = sides?.right.find((entry) => entry.name === "name");
    expect(name?.field).toEqual({
      schema: "public",
      table: "people",
      column: "name",
      datasourceId: MARKETING,
    });
    const added = addJoin(
      ordersQuery(),
      0,
      {
        source: theirs,
        strategy: "inner",
        on: (alias) => call("=", [col("user_id"), col("id", { join: alias })]),
      },
      given,
    );
    expect(added.refused).toBeUndefined();
    expect(added.query.stages[0]?.joins?.[0]?.source).toEqual(theirs);
    const joined = resolve(added.query, given.metadata).stages[0]?.joins[0];
    expect(joined?.source).toMatchObject({ datasource: { id: MARKETING, name: "Marketing" } });
  });

  it("is refused where the person may not build on its table, as one of the question's own is", () => {
    const given: EditContext = { metadata: withMarketing(false), buildableOnly: true };
    const added = addJoin(
      ordersQuery(),
      0,
      {
        source: theirs,
        strategy: "inner",
        on: (alias) => call("=", [col("user_id"), col("id", { join: alias })]),
      },
      given,
    );
    expect(added.refused).toContain("Their people");
    expect(joinSides(ordersQuery(), 0, { source: theirs }, given)).toBeUndefined();
  });

  it("reads a question of another data source with its fields named as this question reads them", () => {
    const given: EditContext = { metadata: withMarketing() };
    const source = { type: "question" as const, questionId: CAMPAIGNS_QUESTION };
    expect(joinCondition(ordersQuery(), 0, source, given)).toBeUndefined();
    const sides = joinSides(ordersQuery(), 0, { source }, given);
    expect(sides?.right.map((entry) => entry.field)).toEqual([
      { schema: "public", table: "people", column: "id", datasourceId: MARKETING },
      { schema: "public", table: "products", column: "title" },
    ]);
  });

  it("follows no key of another data source's field, though our own table has its name", () => {
    const given: EditContext = { metadata: withMarketing() };
    const onCombined: StructuredQuery = {
      ...ordersQuery(),
      source: { type: "question", questionId: COMBINED_QUESTION },
    };
    const sides = joinSides(onCombined, 0, { source: productsSource }, given);
    // Without the data source on its field, user_id would lead to our people as "User".
    expect(sides?.left.map((group) => group.displayName)).toEqual(["Orders with campaigns"]);
  });
});
