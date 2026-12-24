import {
  call,
  col,
  type Expr,
  lit,
  permissionRoutes,
  resultRows,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { define, onText, param } from "@novi/query";
import { createFunctions, type FunctionWriter, type Sql, sql } from "@novi/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildSampleWorld,
  type Person,
  runError,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";

/**
 * Functions added to Novi's, through the whole pipeline: what a question
 * may read is decided alike whichever functions it reads it with, a row
 * policy limits what they read, and one may be written with them.
 */

/** SQL of two arguments, giving a value of `type`. */
const written =
  (type: "boolean" | "string", write: (first: Sql, second: Sql) => Sql): FunctionWriter =>
  ({ args: [first, second], unsupported }) =>
    first && second
      ? { sql: write(first.sql, second.sql), type }
      : unsupported("Two arguments are needed.");

const functions = createFunctions([
  {
    definition: define({
      name: "first-letters",
      category: "text",
      displayName: "First letters",
      params: [param("text", "string"), param("many", "number")],
      returns: "string",
      textRules: onText(),
    }),
    writers: { sqlite: written("string", (text, many) => sql`substr(${text}, 1, ${many})`) },
  },
  {
    definition: define({
      name: "at-most",
      category: "comparison",
      displayName: "At most",
      params: [param("value", "number"), param("most", "number")],
      returns: "boolean",
      missing: "never",
    }),
    writers: {
      sqlite: written("boolean", (value, most) => sql`COALESCE(${value} <= ${most}, 0)`),
    },
  },
]);

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld({ functions });
}, 120_000);
afterAll(() => world?.stop());

const count = (text: string, ...params: string[]) =>
  Number((world.sample.prepare(text).get(...params) as { n: number }).n);

/** How many orders meet the conditions, as an ad-hoc question. */
const ordersWhere = (...filters: Expr[]): StructuredQuery => ({
  ...world.table("orders"),
  stages: [{ filters, aggregations: [{ name: "n", expr: call("count", []) }] }],
});
const counted = async (who: Person, ...conditions: Expr[]) =>
  resultRows(
    await runResult(world.clients[who], runRoutes.adHoc, {
      body: { query: ordersWhere(...conditions) },
    }),
  );

describe("a question that calls an added function", () => {
  /** Orders of customers in countries starting with an S, read through the key to customers. */
  const inS = call("=", [
    call("first-letters", [col("country", { via: ["customer_id"] }), lit(1)]),
    lit("S"),
  ]);
  const ORDERS_IN_S =
    "SELECT count(*) AS n FROM orders JOIN customers c ON c.id = customer_id WHERE c.country LIKE 'S%'";

  it("reads what the person may read, their rows alone", async () => {
    expect(await counted("builder", inS)).toEqual([{ n: count(ORDERS_IN_S) }]);
    expect(count(ORDERS_IN_S)).toBeGreaterThan(count(`${ORDERS_IN_S} AND c.country = 'Sweden'`));
    expect(await counted("regional", inS)).toEqual([
      { n: count(`${ORDERS_IN_S} AND c.country = 'Sweden'`) },
    ]);
  });

  it("is refused a table the person may not see, read only inside the function", async () => {
    const error = await runError(world.clients.ordersOnly, runRoutes.adHoc, {
      body: { query: ordersWhere(inS) },
    });
    expect(error.code).toBe("invalid-query");
    const elsewhere = await runError(world.clients.nobody, runRoutes.adHoc, {
      body: { query: ordersWhere(inS) },
    });
    expect(elsewhere.code).toBe("not-found");
  });
});

describe("a row policy written with an added function", () => {
  it("limits what its group reads", async () => {
    const { admin } = world.clients;
    const params = { id: world.ids.source };
    const { revision, grants } = await admin.ok(permissionRoutes.data, { params });
    expect(await counted("ordersOnly")).toEqual([
      { n: count("SELECT count(*) AS n FROM orders") },
    ]);
    // The one grant on a table that has no policy: the group's that sees orders alone.
    const limited = grants.filter((each) => each.scope.kind === "table" && !each.rowPolicy);
    expect(limited).toHaveLength(1);
    await admin.ok(permissionRoutes.replaceData, {
      params,
      body: {
        revision,
        grants: grants.map((each) =>
          limited.includes(each)
            ? { ...each, rowPolicy: call("at-most", [col("customer_id"), lit(10)]) }
            : each,
        ),
      },
    });
    const few = count("SELECT count(*) AS n FROM orders WHERE customer_id <= 10");
    expect(few).toBeGreaterThan(0);
    expect(await counted("ordersOnly")).toEqual([{ n: few }]);
  });
});
