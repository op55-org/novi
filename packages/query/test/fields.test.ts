import { col, metadataFrom, type RelationInfo, type StructuredQuery } from "@novi/core";
import { expect, describe as group, it } from "vitest";
import { describe, filterTargets, sameColumnAcross, sameField } from "../src/index.ts";
import { column, DATASOURCE } from "./fixtures.ts";

/** Shipments, with two keys to one table: where each is sent, and who pays for it. */
const addresses: RelationInfo = {
  schema: "public",
  name: "addresses",
  displayName: "Addresses",
  columns: [
    column("id", "integer", { primaryKey: true }),
    column("country", "string", { semanticType: "country" }),
  ],
};
const shipments: RelationInfo = {
  schema: "public",
  name: "shipments",
  displayName: "Shipments",
  columns: [
    column("id", "integer", { primaryKey: true }),
    column("ship_to_id", "integer", {
      displayName: "Ship to",
      foreignKey: { schema: "public", table: "addresses", column: "id" },
    }),
    column("bill_to_id", "integer", {
      displayName: "Bill to",
      foreignKey: { schema: "public", table: "addresses", column: "id" },
    }),
  ],
};
const metadata = metadataFrom([shipments, addresses]);

const byCountries: StructuredQuery = {
  type: "structured",
  version: 1,
  datasourceId: DATASOURCE,
  source: { type: "table", schema: "public", table: "shipments" },
  stages: [
    {
      breakouts: [
        { name: "ship_country", expr: col("country", { via: ["ship_to_id"] }) },
        { name: "bill_country", expr: col("country", { via: ["bill_to_id"] }) },
      ],
    },
  ],
};

const SHOP = "0193a000-0000-7000-8000-0000000000a1";
const COPY = "0193a000-0000-7000-8000-0000000000a2";
const LEDGER = "0193a000-0000-7000-8000-0000000000c1";

group("which columns are the same field", () => {
  it("tells apart two keys to one table, and knows they read one column of it", () => {
    const [shipTo, billTo] = describe(byCountries, metadata).map((each) => each.field);
    expect(shipTo).toMatchObject({ table: "addresses", column: "country", via: ["ship_to_id"] });
    expect(sameField(shipTo, billTo)).toBe(false);
    expect(sameColumnAcross(shipTo, SHOP, billTo, SHOP)).toBe(true);
    expect(sameField(shipTo, { ...shipTo, via: ["ship_to_id"] } as typeof shipTo)).toBe(true);
  });

  it("matches a column a result returns to the filter target it came from, and no other", () => {
    const [shipTo] = describe(byCountries, metadata).map((each) => each.field);
    const targets = filterTargets(byCountries, metadata, "text").filter((target) =>
      sameField(target.field, shipTo),
    );
    expect(targets.map((target) => target.label)).toEqual(["Ship to → Country"]);
  });

  it("counts a column the source holds itself as reached by no keys", () => {
    const own = { schema: "public", table: "addresses", column: "country" };
    expect(sameField(own, { ...own, via: [] })).toBe(true);
    expect(sameField(own, { ...own, via: ["ship_to_id"] })).toBe(false);
    expect(sameField(own, undefined)).toBe(false);
  });

  it("tells apart a table of another data source that has the name of one of the question's own", () => {
    const own = { schema: "public", table: "addresses", column: "country" };
    const theirs = { ...own, datasourceId: "0193a000-0000-7000-8000-0000000000c1" };
    expect(sameColumnAcross(own, SHOP, theirs, SHOP)).toBe(false);
    expect(sameField(own, theirs)).toBe(false);
    expect(sameField(theirs, { ...theirs })).toBe(true);
  });
});

group("which columns of two questions are the same", () => {
  const accounts = { schema: null, table: "accounts", column: "tier" };

  it("finds one column where one question reads its own table and another joins it from that data source", () => {
    // A question of Ledger reading `accounts`, and a question of Shop joining Ledger's `accounts`.
    const ofLedger = accounts;
    const joinedFromShop = { ...accounts, datasourceId: LEDGER };
    expect(sameColumnAcross(ofLedger, LEDGER, joinedFromShop, SHOP)).toBe(true);
    expect(sameColumnAcross(joinedFromShop, SHOP, ofLedger, LEDGER)).toBe(true);
    // However each reached it.
    expect(
      sameColumnAcross({ ...ofLedger, via: ["account_id"] }, LEDGER, joinedFromShop, SHOP),
    ).toBe(true);
  });

  it("tells apart two tables of one name in two data sources", () => {
    const status = { schema: null, table: "orders", column: "status" };
    expect(sameColumnAcross(status, SHOP, status, COPY)).toBe(false);
    expect(sameColumnAcross(status, SHOP, { ...status, datasourceId: COPY }, SHOP)).toBe(false);
    expect(sameColumnAcross(status, SHOP, status, SHOP)).toBe(true);
    expect(sameColumnAcross(status, SHOP, undefined, SHOP)).toBe(false);
  });
});
