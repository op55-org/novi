import {
  call,
  col,
  lit,
  metadataFrom,
  metadataRoutes,
  type QueryColumn,
  questionRoutes,
  type ResultSet,
  resultRows,
  runRoutes,
  type StructuredQuery,
  toRelationInfo,
} from "@novi/core";
import { describe as describeColumns } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildSampleWorld,
  runError,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
}, 120_000);
afterAll(() => world?.stop());

/** The columns of a result without how their values travel, to compare with `describe()`. */
const descriptions = (result: ResultSet): QueryColumn[] =>
  result.columns.map(({ encoding: _e, lossy: _l, nonFinite: _n, ...column }) => column);

/** Rows of the sample database, straight from the file. */
const sql = (text: string, ...params: (string | number)[]) =>
  world.sample.prepare(text).all(...params) as Record<string, string | number | null>[];

describe("a structured question over the sample", () => {
  it("returns the rows the database holds, with the columns describe() gives", async () => {
    const result = await runResult(world.clients.builder, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    const expected = sql(
      "SELECT status, count(*) AS count FROM orders GROUP BY status ORDER BY status",
    );
    expect(resultRows(result)).toEqual(expected);
    expect(result.truncated).toBe(false);
    expect(result.timeZone).toBe("UTC");

    const { tables } = await world.clients.admin.ok(metadataRoutes.tables, {
      params: { id: world.ids.source },
    });
    const question = await world.clients.admin.ok(questionRoutes.get, {
      params: { id: world.ids.questions.byStatus },
    });
    const columns = describeColumns(
      question.query as StructuredQuery,
      metadataFrom(tables.map(toRelationInfo)),
    );
    expect(descriptions(result)).toEqual(columns);
    // Saving stored the same columns.
    expect(question.resultColumns).toEqual(columns);
  });

  it("streams started, then the result", async () => {
    const events = await runEvents(world.clients.builder, runRoutes.adHoc, {
      body: { query: world.table("products") },
    });
    expect(events.map((event) => event.type)).toEqual(["started", "result"]);
    const [started, result] = events;
    expect(started?.type === "started" && result?.type === "result" && result.result.runId).toBe(
      started?.type === "started" ? started.runId : null,
    );
  });

  it("reads through a join and through a foreign key alike", async () => {
    const expected = sql(
      "SELECT c.country AS country, count(*) AS count FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY c.country ORDER BY c.country",
    );
    for (const id of [world.ids.questions.byCountryVia, world.ids.questions.byCountryJoin]) {
      const result = await runResult(world.clients.builder, runRoutes.question, {
        params: { id },
        body: {},
      });
      expect(resultRows(result)).toEqual(expected);
    }
  });

  it("runs a question built on a question, and one built on SQL", async () => {
    const busy = sql(
      "SELECT status, count(*) AS count FROM orders GROUP BY status HAVING count(*) > 1000 ORDER BY status",
    );
    const nested = await runResult(world.clients.builder, runRoutes.question, {
      params: { id: world.ids.questions.onByStatus },
      body: {},
    });
    expect(resultRows(nested)).toEqual(busy);
    const onNative = await runResult(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.onNative },
      body: {},
    });
    expect(resultRows(onNative).map((row) => row.status)).toEqual(busy.map((row) => row.status));
  });

  it("refuses a query that does not resolve, with the diagnostics' paths", async () => {
    const error = await runError(world.clients.builder, runRoutes.adHoc, {
      body: {
        query: {
          ...world.table("orders"),
          stages: [{ filters: [call("=", [col("no_such_column"), lit(1)])] }],
        },
      },
    });
    expect(error.code).toBe("invalid-query");
    expect(error.details?.diagnostics).toEqual([
      expect.objectContaining({ path: "stages[0].filters[0].args[0]", code: "unknown-column" }),
    ]);
  });
});
