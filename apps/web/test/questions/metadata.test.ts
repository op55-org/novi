import { call, col, type StructuredQuery, type TableMetadata } from "@novi/core";
import { outputColumns, resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import { questionMetadata } from "../../src/features/questions/metadata.ts";
import { customers, datasource, orders, ordersQuery } from "./fixtures.tsx";

/**
 * The page's metadata of a question that joins another data source's
 * table: the table is known as that data source's, its fields are found as
 * its own though the question's data source has a table of the same name,
 * and the person may build on the question only where they may build on
 * every table it reads.
 */

const WAREHOUSE = "0193a000-0000-7000-8000-0000000000aa";
const warehouse = { ...datasource, id: WAREHOUSE, name: "Warehouse" };

/** The Warehouse's own Customers, at `level`, its fields with ids of their own. */
const theirCustomers = (level: TableMetadata["access"]["level"]): TableMetadata => ({
  ...customers,
  id: "0193a000-0000-7000-9000-0000000000e0",
  datasourceId: WAREHOUSE,
  displayName: "Warehouse customers",
  access: { ...customers.access, level },
  fields: customers.fields.map((field, at) => ({
    ...field,
    id: `0193a000-0000-7000-8000-0000000000e${at + 1}`,
  })),
});

const joined = (): StructuredQuery => {
  const query = ordersQuery();
  return {
    ...query,
    stages: [
      {
        joins: [
          {
            alias: "theirs",
            strategy: "left",
            source: { type: "table", datasourceId: WAREHOUSE, schema: null, table: "customers" },
            on: call("=", [col("customer_id"), col("id", { join: "theirs" })]),
          },
        ],
      },
    ],
  };
};

describe("a question that joins another data source's table", () => {
  it("finds a joined column's field in its own data source, not in the question's table of its name", () => {
    const metadata = questionMetadata(datasource, [customers, theirCustomers("query")], {}, [
      datasource,
      warehouse,
    ]);
    const columns = outputColumns(resolve(joined(), metadata.provider));
    const country = columns.find((column) => column.name === "theirs__country");
    expect(country?.field).toMatchObject({ table: "customers", datasourceId: WAREHOUSE });
    const field = country?.field ? metadata.field(country.field) : undefined;
    expect(field?.id).toBe(theirCustomers("query").fields[2]?.id);
    // The question's own Customers is found as it is.
    expect(metadata.field({ schema: null, table: "customers", column: "country" })?.id).toBe(
      customers.fields[2]?.id,
    );
  });

  it("may be built on only where every table it reads, of each data source, may be queried", () => {
    const own = [orders, customers];
    const listed = [datasource, warehouse];
    expect(
      questionMetadata(datasource, [...own, theirCustomers("query")], {}, listed).canQuery(
        joined(),
      ),
    ).toBe(true);
    expect(
      questionMetadata(datasource, [...own, theirCustomers("view")], {}, listed).canQuery(joined()),
    ).toBe(false);
    // A data source the person may not use is not known: its table is not there for them.
    expect(questionMetadata(datasource, own, {}, [datasource]).canQuery(joined())).toBe(false);
  });

  it("names the other data source by the name the list of data sources gives it", () => {
    const metadata = questionMetadata(datasource, [theirCustomers("query")], {}, [
      datasource,
      warehouse,
    ]);
    const join = resolve(joined(), metadata.provider).stages[0]?.joins[0];
    expect(join?.source).toMatchObject({ datasource: { id: WAREHOUSE, name: "Warehouse" } });
  });
});
