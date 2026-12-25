import {
  call,
  col,
  type DataGrant,
  type Expr,
  lit,
  permissionRoutes,
  resultRows,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { define, onText, param } from "@novi/query";
import { createFunctions, type FunctionWriter, type Sql, sql } from "@novi/sql";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataGrants } from "../src/db/schema.ts";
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

/** One that only another engine than the sample's has SQL for. */
const soundsLike = define({
  name: "sounds-like",
  category: "comparison",
  displayName: "Sounds like",
  params: [param("text", "string"), param("other", "string")],
  returns: "boolean",
  missing: "never",
});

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
      name: "no-more-than",
      category: "comparison",
      displayName: "No more than",
      params: [param("value", "number"), param("most", "number")],
      returns: "boolean",
      missing: "never",
    }),
    writers: {
      sqlite: written("boolean", (value, most) => sql`COALESCE(${value} <= ${most}, 0)`),
    },
  },
  {
    definition: soundsLike,
    writers: { another: written("boolean", (text, other) => sql`sounds(${text}, ${other})`) },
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

/** The one grant on the sample source of the group of this name. */
async function grantOf(name: string): Promise<DataGrant> {
  const { groups, grants } = await world.clients.admin.ok(permissionRoutes.data, {
    params: { id: world.ids.source },
  });
  const group = groups.find((each) => each.name === name);
  const [grant, ...more] = grants.filter((each) => each.groupId === group?.id);
  if (grant === undefined || more.length > 0) throw new Error(`Not one grant of ${name}.`);
  return grant;
}
const same = (a: DataGrant, b: DataGrant) =>
  a.groupId === b.groupId && JSON.stringify(a.scope) === JSON.stringify(b.scope);

describe("a row policy written with an added function", () => {
  it("limits what its group reads", async () => {
    const { admin } = world.clients;
    const params = { id: world.ids.source };
    const { revision, grants } = await admin.ok(permissionRoutes.data, { params });
    expect(await counted("ordersOnly")).toEqual([{ n: count("SELECT count(*) AS n FROM orders") }]);
    // The one grant on a table that has no policy: the group's that sees orders alone.
    const limited = grants.filter((each) => each.scope.kind === "table" && !each.rowPolicy);
    expect(limited).toHaveLength(1);
    await admin.ok(permissionRoutes.replaceData, {
      params,
      body: {
        revision,
        grants: grants.map((each) =>
          limited.includes(each)
            ? { ...each, rowPolicy: call("no-more-than", [col("customer_id"), lit(10)]) }
            : each,
        ),
      },
    });
    const few = count("SELECT count(*) AS n FROM orders WHERE customer_id <= 10");
    expect(few).toBeGreaterThan(0);
    expect(await counted("ordersOnly")).toEqual([{ n: few }]);
  });

  it("is refused as it is saved where the source's engine lacks the function", async () => {
    const { admin } = world.clients;
    const params = { id: world.ids.source };
    const { revision, grants } = await admin.ok(permissionRoutes.data, { params });
    const limited = await grantOf("OrdersOnly");
    const status = col("status");
    const alike = call("sounds-like", [status, lit("paid")]);
    const cases: [Expr, string][] = [
      [alike, "This data source cannot compute Sounds like."],
      // Wherever in the policy it is.
      [
        call("or", [call("=", [status, lit("paid")]), alike]),
        "This data source cannot compute Sounds like.",
      ],
      [call("rhymes", [status, lit("paid")]), "There is no function named rhymes."],
    ];
    for (const [rowPolicy, why] of cases) {
      const { status: answered, body } = await admin.call(permissionRoutes.replaceData, {
        params,
        body: {
          revision,
          grants: grants.map((each) => (same(each, limited) ? { ...each, rowPolicy } : each)),
        },
      });
      expect(answered).toBe(400);
      expect(body).toMatchObject({
        error: {
          code: "invalid-request",
          message: `The row policy of OrdersOnly on Orders cannot be saved: ${why} Change that condition or remove it, then save again.`,
        },
      });
    }
    // Nothing of a refused change is kept.
    expect((await admin.ok(permissionRoutes.data, { params })).revision).toBe(revision);
  });

  it("holds back a change to another grant until it is mended, and both are saved at once", async () => {
    const { admin } = world.clients;
    const params = { id: world.ids.source };
    const limited = await grantOf("OrdersOnly");
    const viewers = await grantOf("Viewers");
    /** Saves the change one came for, what Viewers may do, and OrdersOnly's policy as given. */
    const save = async (level: DataGrant["level"], rowPolicy: Expr | undefined) => {
      const { revision, grants } = await admin.ok(permissionRoutes.data, { params });
      return admin.call(permissionRoutes.replaceData, {
        params,
        body: {
          revision,
          grants: grants.map((each) => {
            if (same(each, viewers)) return { ...each, level };
            return same(each, limited) ? { ...each, rowPolicy } : each;
          }),
        },
      });
    };
    const lacking = call("sounds-like", [col("status"), lit("paid")]);
    /** A policy as it was saved when the source's engine had the function. */
    const store = () =>
      world.server.services.db
        .update(dataGrants)
        .set({ rowPolicy: lacking })
        .where(and(eq(dataGrants.groupId, limited.groupId), eq(dataGrants.scope, "table")));

    await store();
    const refused = await save("query", lacking);
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      error: {
        message:
          "The row policy of OrdersOnly on Orders cannot be saved: This data source cannot compute Sounds like. Change that condition or remove it, then save again.",
      },
    });

    // Changed to a condition the engine computes.
    const paid = call("=", [col("status"), lit("paid")]);
    expect((await save("query", paid)).status).toBe(200);
    expect((await grantOf("Viewers")).level).toBe("query");
    expect((await grantOf("OrdersOnly")).rowPolicy).toEqual(paid);

    // Removed.
    await store();
    expect((await save("view", undefined)).status).toBe(200);
    expect((await grantOf("Viewers")).level).toBe("view");
    expect((await grantOf("OrdersOnly")).rowPolicy).toBeUndefined();
  });
});
