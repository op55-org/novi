import {
  call,
  col,
  type DataGrant,
  type Expr,
  lit,
  permissionRoutes,
  resultRows,
  runRoutes,
} from "@novi/core";
import { buildFilter, readFilterExpr } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSampleWorld, runError, runResult, type SampleWorld } from "./support/sample-world.ts";
import { makeGroup, type TestClient } from "./support/server.ts";
import { tableIdOf } from "./support/tables.ts";

/**
 * Row policies through the real pipeline. The Regional group sees
 * customers only of the person's `country` (a policy on a column of the
 * table) and orders only of the person's `customer_ids` (a policy through
 * the key to customers). Expected answers come straight from the file.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
}, 120_000);
afterAll(() => world?.stop());

type Row = Record<string, string | number | null>;
const sql = (text: string, ...params: (string | number)[]) =>
  world.sample.prepare(text).all(...params) as Row[];
const inCountries = (countries: string[]) =>
  `customer_id IN (SELECT id FROM customers WHERE country IN (${countries.map((c) => `'${c}'`).join(", ")}))`;

const byStatusFor = (countries: string[]) =>
  sql(
    `SELECT status, count(*) AS count FROM orders WHERE ${inCountries(countries)} GROUP BY status ORDER BY status`,
  );

describe("row policies", () => {
  it("limit a plain run to the person's rows", async () => {
    const result = await runResult(world.clients.regional, runRoutes.question, {
      params: { id: world.ids.questions.plainOrders },
      body: {},
    });
    const allowed = new Set(
      sql("SELECT id FROM customers WHERE country = ?", world.country).map((row) => row.id),
    );
    const expected = sql(
      `SELECT count(*) AS n FROM orders WHERE ${inCountries([world.country])}`,
    )[0]?.n;
    expect(result.rowCount).toBe(Math.min(Number(expected), 2000));
    expect(resultRows(result).every((row) => allowed.has(row.customer_id as number))).toBe(true);
  });

  it("apply under aggregation", async () => {
    const result = await runResult(world.clients.regional, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    expect(resultRows(result)).toEqual(byStatusFor([world.country]));
  });

  it("apply to a joined table and to one reached through a foreign key", async () => {
    const expected = [
      {
        country: world.country,
        count: Number(
          sql(`SELECT count(*) AS n FROM orders WHERE ${inCountries([world.country])}`)[0]?.n,
        ),
      },
    ];
    for (const id of [world.ids.questions.byCountryJoin, world.ids.questions.byCountryVia]) {
      const result = await runResult(world.clients.regional, runRoutes.question, {
        params: { id },
        body: {},
      });
      expect(resultRows(result)).toEqual(expected);
    }
  });

  it("apply inside a question built on another", async () => {
    const result = await runResult(world.clients.regional, runRoutes.question, {
      params: { id: world.ids.questions.onByStatus },
      body: {},
    });
    expect(resultRows(result)).toEqual(
      byStatusFor([world.country]).filter((row) => Number(row.count) > 1000),
    );
  });

  it("apply to an ad-hoc query that reads the table directly", async () => {
    const result = await runResult(world.clients.regional, runRoutes.adHoc, {
      body: {
        query: {
          ...world.table("customers"),
          stages: [
            {
              breakouts: [{ name: "country", expr: col("country") }],
              aggregations: [{ name: "count", expr: call("count", []) }],
            },
          ],
        },
      },
    });
    expect(resultRows(result)).toEqual(
      sql(
        "SELECT country, count(*) AS count FROM customers WHERE country = ? GROUP BY country",
        world.country,
      ),
    );
  });

  it("apply to field values", async () => {
    const countries = await world.clients.regional.ok(runRoutes.fieldValues, {
      params: { id: world.ids.fields["customers.country"] as string },
      query: {},
    });
    expect(countries).toEqual({
      values: [{ value: world.country }],
      truncated: false,
      timedOut: false,
      someFailed: false,
    });
    const statuses = await world.clients.regional.ok(runRoutes.fieldValues, {
      params: { id: world.ids.fields["orders.status"] as string },
      query: {},
    });
    expect(statuses.values.map((v) => v.value)).toEqual(
      byStatusFor([world.country]).map((r) => r.status),
    );
  });

  it("apply to a dashboard filter's values", async () => {
    const statuses = await world.clients.regional.ok(runRoutes.parameterValues, {
      params: { id: world.ids.dashboard, parameterId: "status" },
      body: {},
    });
    expect(statuses.values.map((v) => v.value)).toEqual(
      byStatusFor([world.country]).map((r) => r.status),
    );
    const countries = await world.clients.regional.ok(runRoutes.parameterValues, {
      params: { id: world.ids.dashboard, parameterId: "country" },
      body: {},
    });
    expect(countries).toEqual({
      values: [{ value: world.country }],
      truncated: false,
      timedOut: false,
      someFailed: false,
    });
    const everyone = await world.clients.viewer.ok(runRoutes.parameterValues, {
      params: { id: world.ids.dashboard, parameterId: "country" },
      body: { search: "an" },
    });
    expect(everyone.values.map((v) => v.value)).toEqual(
      sql("SELECT DISTINCT country FROM customers WHERE country LIKE '%an%' ORDER BY country").map(
        (row) => row.country,
      ),
    );
  });

  it("are lifted by another group that gives the table without one", async () => {
    const result = await runResult(world.clients.regionalLifted, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    expect(resultRows(result)).toEqual(
      sql("SELECT status, count(*) AS count FROM orders GROUP BY status ORDER BY status"),
    );
  });

  it("match no rows for an attribute the person lacks", async () => {
    const result = await runResult(world.clients.regionalMissing, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    expect(result.rowCount).toBe(0);
    const values = await world.clients.regionalMissing.ok(runRoutes.fieldValues, {
      params: { id: world.ids.fields["customers.country"] as string },
      query: {},
    });
    expect(values.values).toEqual([]);
  });

  it("match any of an attribute's several values", async () => {
    const result = await runResult(world.clients.regionalUnion, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    expect(resultRows(result)).toEqual(byStatusFor(world.countries));
    const countries = await world.clients.regionalUnion.ok(runRoutes.fieldValues, {
      params: { id: world.ids.fields["customers.country"] as string },
      query: {},
    });
    expect(countries.values.map((v) => v.value)).toEqual([...world.countries].sort());
  });

  it("refuse SQL to people they limit, saved or written", async () => {
    const saved = await runError(world.clients.regional, runRoutes.question, {
      params: { id: world.ids.questions.native },
      body: {},
    });
    expect(saved.code).toBe("forbidden");
    const onNative = await runError(world.clients.regional, runRoutes.question, {
      params: { id: world.ids.questions.onNative },
      body: {},
    });
    expect(onNative.code).toBe("forbidden");
    const written = await runError(world.clients.regional, runRoutes.adHoc, {
      body: { query: world.native("SELECT count(*) FROM orders") },
    });
    expect(written.code).toBe("forbidden");
  });

  it("hide the SQL that would show them", async () => {
    await world.clients.regional.fails(
      runRoutes.sql,
      { body: { query: world.table("orders") } },
      "forbidden",
    );
  });
});

/**
 * A policy limits a group's orders to a range that starts and ends at
 * instants inside a day. An administrator moves one end to a day, as the
 * policy's editor does: it reads the stored range, changes that end, and
 * builds the range again. At the end nobody moved, a member reads what
 * they read before: no row more, and none less.
 */
describe("a range of times one end of which an administrator moves", () => {
  const START = "2026-01-01 09:30:00";
  /** When the first order of February was made, so that "is between" gives it and "is within" does not. */
  let end = "";
  let member: TestClient;
  let save: (rowPolicy: Expr) => Promise<void>;
  let stored: () => Promise<Expr>;
  beforeAll(async () => {
    const { admin } = world.clients;
    end = String(
      sql("SELECT min(created_at) AS at FROM orders WHERE created_at >= '2026-02-01'")[0]?.at,
    );
    const groupId = await makeGroup(admin, "January");
    member = await world.server.addUser(admin, {
      email: "january@example.com",
      name: "January",
      groupIds: [groupId],
    });
    const params = { id: world.ids.source };
    const scope = { kind: "table", tableId: await tableIdOf(admin, params.id, "orders") } as const;
    save = async (rowPolicy) => {
      const { revision, grants } = await admin.ok(permissionRoutes.data, { params });
      const grant: DataGrant = {
        groupId,
        datasourceId: params.id,
        scope,
        level: "query",
        rowPolicy,
      };
      const others = grants.filter((each) => each.groupId !== groupId);
      await admin.ok(permissionRoutes.replaceData, {
        params,
        body: { revision, grants: [...others, grant] },
      });
    };
    stored = async () => {
      const { grants } = await admin.ok(permissionRoutes.data, { params });
      const policy = grants.find((each) => each.groupId === groupId)?.rowPolicy;
      if (!policy) throw new Error("The group has no row policy.");
      return policy;
    };
  });

  /** An instant as the file writes it, as a constant of a query. The source's clock is UTC. */
  const at = (text: string) => lit(`${text.replace(" ", "T")}Z`, "datetime");

  /** Moves the ends given of the range the server holds. */
  const move = async (ends: { from?: string; to?: string }) => {
    const reading = readFilterExpr(await stored(), "datetime");
    if (reading.kind !== "operator" || reading.input.editor !== "date-range")
      throw new Error("The policy is not a range of times.");
    const built = buildFilter(reading.column, reading.operator, { ...reading.input, ...ends });
    if ("error" in built) throw new Error(built.error);
    await save(built);
  };

  /** How many orders the member reads: all they may, or those of them that pass `filters`. */
  const reads = async (...filters: Expr[]) => {
    const result = await runResult(member, runRoutes.adHoc, {
      body: {
        query: {
          ...world.table("orders"),
          stages: [{ filters, aggregations: [{ name: "count", expr: call("count", []) }] }],
        },
      },
    });
    return Number(resultRows(result)[0]?.count);
  };
  const orders = (where: string, ...params: string[]) =>
    Number(sql(`SELECT count(*) AS n FROM orders WHERE ${where}`, ...params)[0]?.n);

  it.each([
    { fn: "between", within: "<=", past: ">" },
    { fn: "time-range", within: "<", past: ">=" },
  ])(
    "gives no order past the last instant of a policy's $fn whose first day moves",
    async ({ fn, within, past }) => {
      await save(call(fn, [col("created_at"), at(START), at(end)]));
      const beyond = call(past, [col("created_at"), at(end)]);
      expect(await reads()).toBe(orders(`created_at >= ? AND created_at ${within} ?`, START, end));
      expect(await reads(beyond)).toBe(0);

      await move({ from: "2026-01-15" });
      expect(await reads()).toBe(
        orders(`created_at >= '2026-01-15' AND created_at ${within} ?`, end),
      );
      expect(await reads(beyond)).toBe(0);

      // Were the last day it shows written over the instant, the rest of that day would be read.
      await move({ to: "2026-02-01" });
      const rest = orders(`created_at ${past} ? AND created_at < '2026-02-02'`, end);
      expect(rest).toBeGreaterThan(0);
      expect(await reads(beyond)).toBe(rest);
    },
  );

  it.each(["between", "time-range"])(
    "gives no order before the first instant of a policy's %s whose last day moves",
    async (fn) => {
      await save(call(fn, [col("created_at"), at(START), at(end)]));
      const before = call("<", [col("created_at"), at(START)]);
      expect(await reads(before)).toBe(0);

      await move({ to: "2026-01-20" });
      expect(await reads()).toBe(orders("created_at >= ? AND created_at < '2026-01-21'", START));
      expect(await reads(before)).toBe(0);

      // Were the first day it shows written over the instant, that whole day would be read.
      await move({ from: "2026-01-01" });
      const rest = orders("created_at >= '2026-01-01' AND created_at < ?", START);
      expect(rest).toBeGreaterThan(0);
      expect(await reads(before)).toBe(rest);
    },
  );
});
