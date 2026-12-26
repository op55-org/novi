import type { RelationInfo, Stage } from "@novi/core";
import { call, col, custom, metadataFrom } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  addBreakout,
  addField,
  addFilter,
  addJoin,
  filterTargets,
  joinCondition,
  joinSides,
  removePart,
  scope,
  setSource,
} from "../src/index.ts";
import {
  column,
  metadata as everything,
  orders,
  ordersQuery,
  people,
  products,
  QUESTION,
  vendors,
} from "./fixtures.ts";

/**
 * What a person may choose is what they may run: asked to, scopes leave out
 * the tables the person may not build on and edits refuse to bring one in,
 * while a query that reads one already can still be repaired.
 */

/** May build on Orders and Vendors; may only see People and Products. */
const metadata = metadataFrom([
  { ...orders, buildable: true },
  { ...products, buildable: false },
  { ...vendors, buildable: true },
  { ...people, buildable: false },
]);
const building = { metadata, buildableOnly: true };

const groupNames = (query = ordersQuery(), options = building) =>
  scope(query, 0, "breakouts", options.metadata, options).map((group) => group.displayName);

describe("building on what the person may build on", () => {
  it("leaves out of every scope the tables the person may not build on", () => {
    expect(groupNames(ordersQuery(), { metadata, buildableOnly: false })).toEqual([
      "Orders",
      "Product",
      "User",
    ]);
    expect(groupNames()).toEqual(["Orders"]);
    // A source the person may only see offers nothing to build with.
    const onProducts = setSource(
      ordersQuery(),
      { type: "table", schema: "public", table: "products" },
      { metadata },
    ).query;
    expect(scope(onProducts, 0, "filters", metadata, building)).toEqual([]);
    // Reading a query never depends on it: the dashboard's wiring sees every column.
    expect(filterTargets(ordersQuery(), metadata, "text").map((target) => target.label)).toContain(
      "Product → Category",
    );
  });

  it("refuses an edit that brings in a table the person may not build on", () => {
    const query = ordersQuery();
    const viaProduct = col("category", { via: ["product_id"] });
    expect(addBreakout(query, 0, viaProduct, building).refused).toBe(
      "You may not build questions on Products.",
    );
    expect(
      addFilter(query, 0, call("=", [viaProduct, { type: "literal", value: "Toys" }]), building)
        .refused,
    ).toBe("You may not build questions on Products.");
    expect(
      setSource(query, { type: "table", schema: "public", table: "people" }, building).refused,
    ).toBe("You may not build questions on People.");
    expect(
      addJoin(
        query,
        0,
        { source: { type: "table", schema: "public", table: "people" }, strategy: "left" },
        building,
      ).refused,
    ).toBe("You may not build questions on People.");
    // Without the limit, the same edits are made.
    expect(addBreakout(query, 0, viaProduct, { metadata: everything }).refused).toBeUndefined();
  });

  it("refuses a blocked lookup or join before checking a mismatched target", () => {
    const restricted = {
      ...building,
      metadata: metadataFrom([
        orders,
        {
          ...people,
          buildable: false,
          columns: people.columns.map((c) =>
            c.name === "id" ? { ...c, baseType: "float" as const } : c,
          ),
        },
      ]),
    };
    const query = ordersQuery();
    const source = { type: "table", schema: "public", table: "people" } as const;
    const via = col("name", { via: ["user_id"] });
    const reason = "You may not build questions on People.";
    expect.soft(addJoin(query, 0, { source, strategy: "left" }, restricted).refused).toBe(reason);
    expect.soft(addBreakout(query, 0, via, restricted).refused).toBe(reason);
    expect.soft(addFilter(query, 0, call("is-null", [via]), restricted).refused).toBe(reason);
    expect.soft(joinCondition(query, 0, source, restricted)).toBeUndefined();
    expect.soft(joinSides(query, 0, { source }, restricted)).toBeUndefined();
  });

  it("checks build access through the key of a saved question", () => {
    const saved = { ...ordersQuery(), source: { type: "question" as const, questionId: QUESTION } };
    const context = {
      ...building,
      metadata: metadataFrom([orders, { ...people, buildable: false }], {
        [QUESTION]: {
          name: "Orders",
          columns: [
            {
              name: "buyer",
              displayName: "Buyer",
              baseType: "integer",
              kind: "raw",
              role: "dimension",
              field: { schema: "public", table: "orders", column: "user_id" },
            },
          ],
        },
      }),
    };
    expect(addBreakout(saved, 0, col("name", { via: ["buyer"] }), context).refused).toBe(
      "You may not build questions on People.",
    );
  });

  it("keeps the trial join's own refusal at the join limit", () => {
    const query = ordersQuery({
      fields: [col("id")],
      joins: Array.from({ length: 32 }, (_, i) => ({
        source: { type: "table" as const, schema: "public", table: "vendors" },
        alias: `v${i}`,
        strategy: "left" as const,
        on: call("=", [col("id"), col("id", { join: `v${i}` })]),
      })),
    });
    const join = {
      source: { type: "table", schema: "public", table: "products" },
      strategy: "left",
    } as const;
    expect(addJoin(query, 0, join, { metadata: everything }).refused).toBe(
      "A step can have at most 32 joins.",
    );
  });

  it("keeps a query that reads one already repairable: removing parts, other changes, other data", () => {
    const viaProduct = col("category", { via: ["product_id"] });
    const query = addBreakout(ordersQuery(), 0, viaProduct, { metadata }).query;
    // Something that brings nothing new in.
    const filtered = addFilter(
      query,
      0,
      call("=", [col("status"), { type: "literal", value: "Paid" }]),
      building,
    );
    expect(filtered.refused).toBeUndefined();
    // Removing the part that reads it.
    const removed = removePart(query, { stage: 0, clause: "breakouts", index: 0 }, building);
    expect(removed.refused).toBeUndefined();
    expect(removed.query.stages[0]?.breakouts).toBeUndefined();
    // Other data the person may build on.
    const vendorsQuery = setSource(
      query,
      { type: "table", schema: "public", table: "vendors" },
      building,
    );
    expect(vendorsQuery.refused).toBeUndefined();
  });
});

/**
 * The same key leads elsewhere from other data: Archive's `user_id` is a
 * key to Products, which has an `id` and no `name`.
 */
describe("choosing other data whose keys lead to a table the person may not build on", () => {
  const archive: RelationInfo = {
    schema: "public",
    name: "archive",
    displayName: "Archive",
    columns: [
      column("id", "integer", { primaryKey: true }),
      column("status", "string"),
      column("user_id", "integer", {
        foreignKey: { schema: "public", table: "products", column: "id" },
      }),
    ],
  };
  const buildingOn = (...names: string[]) => ({
    metadata: metadataFrom(
      [orders, people, archive, products].map((table) => ({
        ...table,
        buildable: names.includes(table.name),
      })),
    ),
    buildableOnly: true,
  });
  const seesProducts = buildingOn("orders", "people", "archive");
  const buildsOnProducts = buildingOn("orders", "people", "archive", "products");
  const table = (name: string) => ({ type: "table", schema: "public", table: name }) as const;

  const id = col("id");
  const status = col("status");
  const userName = col("name", { via: ["user_id"] });
  const userId = col("id", { via: ["user_id"] });
  const count = { name: "count", expr: call("count", []) };
  const noName = "Products has no column named name.";
  const onProducts = {
    source: table("products"),
    alias: "p",
    strategy: "left" as const,
    on: call("=", [col("user_id"), col("id", { join: "p" })]),
  };

  it.each<{
    edit: string;
    who: typeof seesProducts;
    stage: Stage;
    to: string;
    kept: Stage;
    dropped: [string, string][];
  }>([
    {
      edit: "a listed column that goes",
      who: seesProducts,
      stage: { fields: [id, userName] },
      to: "archive",
      kept: { fields: [id] },
      dropped: [["fields", noName]],
    },
    {
      edit: "a filter and a grouping that go",
      who: seesProducts,
      stage: {
        filters: [call("is-null", [userName])],
        breakouts: [
          { name: "user", expr: userName },
          { name: "status", expr: status },
        ],
        aggregations: [count],
      },
      to: "archive",
      kept: { breakouts: [{ name: "status", expr: status }], aggregations: [count] },
      dropped: [
        ["filters", noName],
        ["breakouts", noName],
      ],
    },
    {
      edit: "a column of one's own that goes, and what reads it",
      who: seesProducts,
      stage: {
        custom: [{ name: "loud", expr: call("upper", [userName]) }],
        fields: [id, custom("loud")],
      },
      to: "archive",
      kept: { fields: [id] },
      dropped: [
        ["custom", noName],
        ["fields", "There is no custom column named loud before this point."],
      ],
    },
    {
      edit: "a lookup that stays, for someone who may build on what it reads",
      who: buildsOnProducts,
      stage: { fields: [id, userId, userName] },
      to: "archive",
      kept: { fields: [id, userId] },
      dropped: [["fields", noName]],
    },
    {
      edit: "a join the question had already",
      who: seesProducts,
      stage: { joins: [onProducts], fields: [id] },
      to: "archive",
      kept: { joins: [onProducts], fields: [id] },
      dropped: [],
    },
  ])("keeps what fits and needs no leave: $edit", ({ who, stage, to, kept, dropped }) => {
    const result = setSource(ordersQuery(stage), table(to), who);
    expect(result.refused).toBeUndefined();
    expect(result.query).toEqual({ ...ordersQuery(kept), source: table(to) });
    expect(result.dropped.map((part) => [part.clause, part.reason])).toEqual(dropped);
  });

  it("refuses the same of a question as it opened, which has no parts to keep", () => {
    const opened = { ...seesProducts, asOpened: true };
    const refused = setSource(ordersQuery({}), table("products"), opened);
    expect(refused.refused).toBe("You may not build questions on Products.");
    expect(refused.asOpened).toBeUndefined();
    expect(refused.query).toEqual(ordersQuery({}));
    expect(setSource(ordersQuery({}), table("archive"), opened)).toMatchObject({ asOpened: true });
  });

  it.each<{ edit: string; stage: Stage; to: string }>([
    { edit: "a lookup that stays", stage: { fields: [id, userId] }, to: "archive" },
    {
      edit: "a lookup that stays beside one that goes",
      stage: { fields: [id, userName], filters: [call("not-null", [userId])] },
      to: "archive",
    },
    { edit: "the data chosen", stage: {}, to: "products" },
    {
      edit: "the data chosen, whatever would go with it",
      stage: { fields: [status, userName] },
      to: "products",
    },
  ])("refuses what is left that needs leave, and changes nothing: $edit", ({ stage, to }) => {
    const query = ordersQuery(stage);
    const result = setSource(query, table(to), seesProducts);
    expect(result.refused).toBe("You may not build questions on Products.");
    expect(result.query).toBe(query);
    expect(result.dropped).toEqual([]);
  });

  it("refuses at once a lookup or a join added by name, though it would not fit", () => {
    const query = { ...ordersQuery({ fields: [id] }), source: table("archive") };
    const reason = "You may not build questions on Products.";
    expect.soft(addField(query, 0, userName, seesProducts).refused).toBe(reason);
    expect.soft(addBreakout(query, 0, userName, seesProducts).refused).toBe(reason);
    expect
      .soft(addFilter(query, 0, call("is-null", [userName]), seesProducts).refused)
      .toBe(reason);
    const join = {
      source: table("products"),
      strategy: "left" as const,
      on: (alias: string) => call("=", [col("nothing"), col("nothing", { join: alias })]),
    };
    expect.soft(addJoin(query, 0, join, seesProducts).refused).toBe(reason);
  });
});
