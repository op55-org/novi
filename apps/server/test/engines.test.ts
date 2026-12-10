import { DatabaseSync } from "node:sqlite";
import type {
  Connection,
  Driver,
  DriverValue,
  IntrospectedTable,
  RunHandle,
} from "@novi/connectors";
import {
  call,
  col,
  datasourceRoutes,
  lit,
  metadataRoutes,
  NoviError,
  runRoutes,
  SQLITE_FUNCTIONS,
  type StructuredQuery,
  valueAt,
} from "@novi/core";
import { type Dialect, sqlite } from "@novi/sql";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { queryExecutions } from "../src/db/schema.ts";
import { builtinEngines, createEngineRegistry, type EngineDefinition } from "../src/engines.ts";
import { runError, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestServer } from "./support/server.ts";

/**
 * An engine added from outside: a toy driver over rows held in memory, and
 * a dialect for it, defined here and nowhere else, registered through the
 * same call as Novi's own engines. Nothing outside this file knows it, and
 * it goes the whole way: listed with its form, added as a data source,
 * synced, and queried through the real pipeline.
 */

/** The toy engine's rows: sales, held in memory. */
const SALES: [number, string, number, string][] = [
  [1, "North", 10.5, "2026-01-05 10:00:00"],
  [2, "South", 20, "2026-01-06 11:00:00"],
  [3, "North", 4.5, "2026-02-01 09:30:00"],
  [4, "East", 7, "2026-02-03 12:00:00"],
];

/** The toy's dialect: SQLite's SQL under its own id. */
const toyDialect: Dialect = { ...sqlite, id: "toy", displayName: "Toy SQL" };

interface ToyOptions {
  binds: boolean;
  /** What each `connect` received, for checking what the server handed over. */
  sessions: string[][];
}

/** A driver over rows in memory, as small as the contract allows. */
function toyDriver(id: string, options: ToyOptions): Driver {
  return {
    id,
    displayName: `Toy (${id})`,
    form: {
      sections: [{ controls: [{ key: "region", kind: "text", label: "Only this region" }] }],
    },
    capabilities: {
      structured: options.binds,
      native: true,
      schemas: false,
      foreignKeys: false,
      cancellation: "abandon",
      readOnly: "connection",
      binds: options.binds,
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: true,
      resumesListing: false,
    },
    async connect(config, context): Promise<Connection> {
      const db = new DatabaseSync(":memory:");
      // What the dialect needs, as the server handed it over: registered as named.
      const functions = context.session.functions ?? [];
      options.sessions.push([...functions]);
      for (const name of functions) {
        const scalar = SQLITE_FUNCTIONS.scalar[name];
        const aggregate = SQLITE_FUNCTIONS.aggregate[name];
        if (scalar) db.function(name, { deterministic: true }, scalar as never);
        else if (aggregate) db.aggregate(name, aggregate as never);
        else throw new NoviError("unsupported", `The toy has no function ${name}.`);
      }
      db.exec(
        "CREATE TABLE sales (id INTEGER, region TEXT, amount REAL, sold_at TEXT); INSERT INTO sales VALUES (1,'North',10.5,'2026-01-05 10:00:00'),(2,'South',20,'2026-01-06 11:00:00'),(3,'North',4.5,'2026-02-01 09:30:00'),(4,'East',7,'2026-02-03 12:00:00')",
      );
      const only = typeof config.region === "string" && config.region !== "" ? config.region : null;
      if (only !== null) db.prepare("DELETE FROM sales WHERE region <> ?").run(only);
      return {
        async test() {
          return { version: "Toy 1" };
        },
        async *introspect() {
          const table: IntrospectedTable = {
            schema: null,
            name: "sales",
            kind: "table",
            description: "Sales held in memory",
            rowEstimate: SALES.length,
            columns: [
              ["id", "integer", "INTEGER"],
              ["region", "string", "TEXT"],
              ["amount", "float", "REAL"],
              ["sold_at", "datetime", "TEXT"],
            ].map(([name, baseType, databaseType], position) => ({
              name: name as string,
              databaseType: databaseType as string,
              baseType: baseType as "integer",
              temporalStorage: name === "sold_at" ? "iso-text" : null,
              nullable: name !== "id",
              primaryKey: false,
              // Declared, not enforced: never trusted to be unique.
              declaredPrimaryKey: name === "id",
              position,
              description: null,
            })),
            foreignKeys: [],
            partitionKey: [],
            sortKey: ["sold_at", "id"],
          };
          yield [table];
        },
        async run(request, run): Promise<RunHandle> {
          if (request.kind !== "sql" || typeof request.text !== "string") {
            throw new NoviError("unsupported", "The toy runs SQL.");
          }
          const params = Array.isArray(request.params) ? request.params : [];
          if (!options.binds && params.length > 0) {
            throw new NoviError("unsupported", "The toy takes no bound values.");
          }
          // An engine that names where a statement fails: SQLite's "near" word, as characters
          // from 1 into the statement it was given.
          let statement: ReturnType<typeof db.prepare>;
          try {
            statement = db.prepare(request.text);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const near = /near "([^"]+)"/.exec(message)?.[1];
            const at = near === undefined ? -1 : request.text.indexOf(near);
            // Marked so, it counts bytes of the statement's UTF-8, as some engines do.
            const bytes = request.text.includes("/* counts bytes */");
            const position = bytes ? Buffer.byteLength(request.text.slice(0, at)) + 1 : at + 1;
            throw new NoviError("query-failed", "The toy could not run this query.", {
              details: {
                databaseMessage: message,
                ...(at < 0
                  ? {}
                  : {
                      databasePosition: position,
                      databasePositionUnit: bytes ? "byte" : "character",
                    }),
              },
            });
          }
          statement.setReturnArrays(true);
          const rows = statement.all(...(params as never[])) as unknown as DriverValue[][];
          // Typed by what the first row holds, as a driver of an untyped engine would.
          const first = rows[0] ?? [];
          const columns = statement.columns().map((column, index) => ({
            name: column.name,
            databaseType: column.type ?? "",
            baseType:
              typeof first[index] === "number"
                ? ("float" as const)
                : typeof first[index] === "bigint"
                  ? ("integer" as const)
                  : ("string" as const),
          }));
          // It reads the whole table, and says so; a statement marked to fail
          // fails after its first rows, and its totals are recorded a moment
          // after it ended, as a warehouse records them.
          const failing = request.text.includes("/* fail after reading */");
          const read = (final: boolean) =>
            run.reportRead?.({
              rows: SALES.length,
              bytes: SALES.length * 32,
              billedBytes: SALES.length * 32,
              final,
            });
          return {
            columns,
            engineId: `toy-${run.runId}`,
            batches: (async function* () {
              read(false);
              if (rows.length > 0) yield rows;
              if (failing) {
                setTimeout(() => read(true), 100);
                throw new NoviError("query-failed", "The toy failed after reading, as asked.");
              }
              read(true);
              return { complete: true } as const;
            })(),
          };
        },
        async close() {
          db.close();
        },
      };
    },
  };
}

let server: TestServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

/** A server with Novi's engines and `extra`, an administrator, and a toy source synced. */
async function withToy(extra: EngineDefinition) {
  server = await createTestServer({ engines: [...builtinEngines(), extra] });
  const admin = await server.setupAdmin();
  const source = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Toy sales",
      engine: extra.driver.id,
      settings: { region: "" },
      access: "none",
    },
  });
  await server.services.jobs.runDue();
  return { server, admin, source };
}

describe("an engine registered from outside", () => {
  it("is listed, added, synced, and queried through the real pipeline", async () => {
    const sessions: string[][] = [];
    const { server, admin, source } = await withToy({
      driver: toyDriver("toy", { binds: true, sessions }),
      dialect: toyDialect,
    });

    // Listed with Novi's own engines, with its form and what it can do.
    const { engines } = await admin.ok(datasourceRoutes.engines, {});
    expect(engines.map((engine) => engine.id)).toEqual([
      ...builtinEngines().map((engine) => engine.driver.id),
      "toy",
    ]);
    const toy = engines.find((engine) => engine.id === "toy");
    expect(toy?.form.sections[0]?.controls[0]?.key).toBe("region");
    expect(toy?.capabilities).toMatchObject({ billsByRead: true, cancellation: "abandon" });

    // It bills by data read, so it is not profiled unless asked.
    expect(source.profiling).toBe(false);
    // What its dialect needs of every session reached its driver.
    expect(sessions.at(-1)).toEqual(toyDialect.session?.functions);

    // Synced, with its sort key, and its declared key shown as declared only.
    const { tables } = await admin.ok(metadataRoutes.tables, { params: { id: source.id } });
    const sales = tables.find((table) => table.name === "sales");
    expect(sales?.sortKey).toEqual(["sold_at", "id"]);
    expect(sales?.partitionKey).toEqual([]);
    const id = sales?.fields.find((field) => field.name === "id");
    expect(id).toMatchObject({ primaryKey: false, declaredPrimaryKey: true, semanticType: "key" });

    // A structured question: amount by region, in the toy's own dialect.
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: source.id,
      source: { type: "table", schema: null, table: "sales" },
      stages: [
        {
          filters: [call(">", [col("amount"), lit(5)])],
          breakouts: [{ name: "region", expr: col("region") }],
          aggregations: [{ name: "sum", expr: call("sum", [col("amount")]) }],
        },
      ],
    };
    const result = await runResult(admin, runRoutes.adHoc, { body: { query } });
    const rows = Array.from({ length: result.rowCount }, (_, row) =>
      result.data.map((data) => valueAt(data, row)),
    );
    expect(rows).toEqual([
      ["East", 7],
      ["North", 10.5],
      ["South", 20],
    ]);

    // A native question with a tag, bound as a value.
    const native = await runResult(admin, runRoutes.adHoc, {
      body: {
        query: {
          type: "native",
          version: 1,
          datasourceId: source.id,
          text: "SELECT count(*) AS n FROM sales WHERE region = {{region}}",
          tags: [{ name: "region", kind: "value", type: "text" }],
        },
        parameters: { region: "North" },
      },
    });
    expect(valueAt(native.data[0] ?? [], 0)).toBe(2);

    // What the engine said it read is recorded on the run.
    const [recorded] = await server.services.db
      .select()
      .from(queryExecutions)
      .where(eq(queryExecutions.id, native.runId));
    expect(recorded).toMatchObject({
      rowsRead: 4,
      bytesRead: 128,
      bytesBilled: 128,
      readFinal: true,
    });
  });

  it("records what a failed run read, and its totals once the engine has them", async () => {
    const { server, admin, source } = await withToy({
      driver: toyDriver("toy", { binds: true, sessions: [] }),
      dialect: toyDialect,
    });
    const failed = await runError(admin, runRoutes.adHoc, {
      body: {
        query: {
          type: "native",
          version: 1,
          datasourceId: source.id,
          text: "SELECT region FROM sales /* fail after reading */",
          tags: [],
        },
      },
    });
    expect(failed.code).toBe("query-failed");
    const recorded = async () => {
      const rows = await server.services.db
        .select()
        .from(queryExecutions)
        .where(eq(queryExecutions.errorCode, "query-failed"));
      return rows[0];
    };
    // Recorded with what it had read when it failed.
    expect(await recorded()).toMatchObject({ rowsRead: 4, bytesBilled: 128 });
    // Then the totals the engine recorded after the statement ended.
    for (let waited = 0; (await recorded())?.readFinal !== true && waited < 5000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await recorded()).toMatchObject({ rowsRead: 4, bytesBilled: 128, readFinal: true });
  });

  it("says where in a SQL question's text the engine says it failed, to whoever may write SQL", async () => {
    const { admin, source } = await withToy({
      driver: toyDriver("toy", { binds: true, sessions: [] }),
      dialect: toyDialect,
    });
    // The statement the engine runs has a placeholder where the text has a tag, and drops the
    // optional clause: the engine's place is found in the text past both.
    const text =
      "SELECT region FROM sales WHERE amount > {{least}} [[AND region = {{region}}]] ordr BY 1";
    const failed = await runError(admin, runRoutes.adHoc, {
      body: {
        query: {
          type: "native",
          version: 1,
          datasourceId: source.id,
          text,
          tags: [
            { name: "least", kind: "value", type: "number" },
            { name: "region", kind: "value", type: "text" },
          ],
        },
        parameters: { least: 5 },
      },
    });
    expect(failed.code).toBe("query-failed");
    expect(failed.details?.position).toBe(text.indexOf("ordr"));
    expect(failed.details?.databasePosition).toBeUndefined();
    expect(String(failed.details?.databaseMessage)).toContain("ordr");

    // An engine that counts bytes: "é" and "€" are two and three, the text's index one each.
    const wide =
      "SELECT 'é€' AS e /* counts bytes */, region FROM sales WHERE amount > {{least}} ordr BY 1";
    const counted = await runError(admin, runRoutes.adHoc, {
      body: {
        query: {
          type: "native",
          version: 1,
          datasourceId: source.id,
          text: wide,
          tags: [{ name: "least", kind: "value", type: "number" }],
        },
        parameters: { least: 5 },
      },
    });
    expect(counted.details?.position).toBe(wide.indexOf("ordr"));
  });

  it("runs only SQL without tags on an engine that takes no bound values", async () => {
    const { admin, source } = await withToy({
      driver: toyDriver("toy-text", { binds: false, sessions: [] }),
      dialect: { ...toyDialect, id: "toy-text" },
    });
    const native = (text: string, tags: { name: string; kind: "value"; type: "text" }[] = []) => ({
      type: "native" as const,
      version: 1 as const,
      datasourceId: source.id,
      text,
      tags,
    });
    const plain = await runResult(admin, runRoutes.adHoc, {
      body: { query: native("SELECT count(*) AS n FROM sales") },
    });
    expect(valueAt(plain.data[0] ?? [], 0)).toBe(4);
    const tagged = await runError(admin, runRoutes.adHoc, {
      body: {
        query: native("SELECT count(*) FROM sales WHERE region = {{region}}", [
          { name: "region", kind: "value", type: "text" },
        ]),
        parameters: { region: "North" },
      },
    });
    expect(tagged).toMatchObject({
      code: "unsupported",
      message: expect.stringMatching(/never writes a value into a query's text/),
    });
  });

  it("is refused at registration when it runs questions without a dialect to write them", () => {
    const bare = { driver: toyDriver("toy-bare", { binds: true, sessions: [] }) };
    expect(() => createEngineRegistry([bare])).toThrow(/needs the dialect/);
    const twice = { driver: toyDriver("postgres", { binds: true, sessions: [] }), dialect: sqlite };
    expect(() => createEngineRegistry([...builtinEngines(), twice])).toThrow(/already registered/);
  });
});
