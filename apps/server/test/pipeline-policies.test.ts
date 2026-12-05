import { call, col, resultRows, runRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSampleWorld, runError, runResult, type SampleWorld } from "./support/sample-world.ts";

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
