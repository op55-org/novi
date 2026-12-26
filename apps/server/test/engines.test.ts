import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type DriverValue,
  type IntrospectedTable,
  type RunHandle,
  resourcesExhausted,
} from "@novi/connectors";
import {
  call,
  col,
  collectionRoutes,
  datasourceRoutes,
  lit,
  NoviError,
  questionRoutes,
  runRoutes,
  SQLITE_FUNCTIONS,
  type StructuredQuery,
  searchRoutes,
  valueAt,
} from "@novi/core";
import { type Dialect, type NativeLanguage, sqlite, sqlLanguage } from "@novi/sql";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { queryExecutions } from "../src/db/schema.ts";
import { builtinEngines, createEngineRegistry, type EngineDefinition } from "../src/engines.ts";
import { cacheKey } from "../src/pipeline/cache.ts";
import { runError, runEvents, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestServer } from "./support/server.ts";
import { tablesWithFields } from "./support/tables.ts";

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

/**
 * A language of the toy's own, with no dialect: written and bound as
 * SQLite's SQL is, but run as requests of its own kind. Its text takes
 * values, and no field filters, which only a dialect writes.
 */
const toyLanguage: NativeLanguage = {
  id: "toyql",
  displayName: "ToyQL",
  syntax: { ...sqlite.syntax, tagKinds: ["value"] },
  target: sqlite,
};

/**
 * A language whose text is its own all through: no optional clauses (its
 * `[[` is always its text) and no tags (its engine binds nothing), as a
 * language whose text is JSON would declare.
 */
const plainLanguage: NativeLanguage = {
  id: "toyplain",
  displayName: "ToyPlain",
  syntax: { ...sqlite.syntax, optionalClauses: false, tagKinds: [] },
  target: sqlite,
};

interface ToyOptions {
  binds: boolean;
  /** What each `connect` received, for checking what the server handed over. */
  sessions: string[][];
  /** Whether it runs questions built without SQL; as `binds` unless said. */
  structured?: boolean;
  /** The kinds of request it runs; `sql` alone unless said. */
  kinds?: readonly string[];
  /** Each request's kind, as it arrived. */
  received?: string[];
  /** Statements it cannot finish within its memory, failing as its driver declares that. */
  exhausted?: (text: string) => boolean;
}

/** A driver over rows in memory, as small as the contract allows. */
function toyDriver(id: string, options: ToyOptions): Driver {
  return {
    id,
    displayName: `Toy (${id})`,
    experimental: true,
    form: {
      sections: [{ controls: [{ key: "region", kind: "text", label: "Only this region" }] }],
    },
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: options.structured ?? options.binds,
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
            mainTime: "sold_at",
          };
          yield [table];
        },
        async run(request, run): Promise<RunHandle> {
          options.received?.push(request.kind);
          if (
            !(options.kinds ?? ["sql"]).includes(request.kind) ||
            typeof request.text !== "string"
          ) {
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
          if (options.exhausted?.(request.text)) {
            throw resourcesExhausted(
              "The toy needed more memory than it has. Narrow the query.",
              "Out of Memory Error: the toy could not allocate 268435456 bytes",
            );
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
            readAhead: () => ({ rows: 0, bytes: 0 }),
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
    // Its own word that it has not run against the real thing, for the form to say.
    expect(toy?.experimental).toBe(true);
    // How many statements its sources run at once unless an administrator says, as its driver has it.
    expect(toy?.defaultStatementLimit).toBe(DEFAULT_STATEMENT_LIMIT);

    // It bills by data read, so it is not profiled unless asked.
    expect(source.profiling).toBe(false);
    // What its dialect needs of every session reached its driver.
    expect(sessions.at(-1)).toEqual(toyDialect.session?.functions);

    // Synced, with its sort key, its main time, and its declared key shown as declared only.
    const tables = await tablesWithFields(admin, source.id);
    const sales = tables.find((table) => table.name === "sales");
    expect(sales?.sortKey).toEqual(["sold_at", "id"]);
    expect(sales?.partitionKey).toEqual([]);
    expect(sales?.mainTime).toBe("sold_at");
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

  it("says its answers' text compares as its dialect declares, which a table's groups follow", async () => {
    // The toy's SQL, declared as an engine whose collation sets case aside would declare it.
    const { server, admin, source } = await withToy({
      driver: toyDriver("toy", { binds: true, sessions: [] }),
      dialect: { ...toyDialect, textOrderTotal: false },
    });
    const limits = server.services.pipeline.limits;
    limits.defaultRows = 2;
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: source.id,
      source: { type: "table", schema: null, table: "sales" },
      stages: [{}],
    };
    const cut = await runResult(admin, runRoutes.adHoc, { body: { query } });
    expect(cut).toMatchObject({ truncated: true, textEquality: "source" });
    // An answer that holds every row says nothing of it.
    limits.defaultRows = 100;
    const whole = await runResult(admin, runRoutes.adHoc, { body: { query } });
    expect(whole.truncated).toBe(false);
    expect(whole.textEquality).toBeUndefined();
  });

  it("says which functions it computes of some types only, and refuses them of the others", async () => {
    const { admin, source } = await withToy({
      driver: toyDriver("toy", { binds: true, sessions: [] }),
      dialect: { ...toyDialect, withheld: { stddev: ["float"], median: ["float"] } },
    });
    const { datasources } = await admin.ok(datasourceRoutes.list, {});
    const listed = datasources.find((item) => item.id === source.id);
    expect(listed?.functions).toContain("stddev");
    // Its dialect has no median, so there is none to withhold.
    expect(listed?.functionsWithheld).toEqual({ stddev: ["float"] });
    const others = datasources.filter((item) => item.id !== source.id);
    expect(others.every((item) => item.functionsWithheld === undefined)).toBe(true);

    const spread = (column: string): StructuredQuery => ({
      type: "structured",
      version: 1,
      datasourceId: source.id,
      source: { type: "table", schema: null, table: "sales" },
      stages: [{ aggregations: [{ name: "v", expr: call("stddev", [col(column)]) }] }],
    });
    const whole = await runResult(admin, runRoutes.adHoc, { body: { query: spread("id") } });
    // 1, 2, 3, 4.
    expect(valueAt(whole.data[0] ?? [], 0)).toBeCloseTo(Math.sqrt(5 / 3), 12);
    const refused = await runError(admin, runRoutes.adHoc, { body: { query: spread("amount") } });
    expect(refused.message).toBe(
      "This data source cannot compute Standard deviation of floating-point numbers.",
    );
  });

  it("refuses a window its engine cannot skip to as the reading's own refusal, in the reading's words", async () => {
    // An engine that runs out of memory on any statement that skips rows (`OFFSET`), as DuckDB
    // with no disk does past a place far into 50 million rows.
    const { admin, source } = await withToy({
      driver: toyDriver("toy", {
        binds: true,
        sessions: [],
        exhausted: (text) => /OFFSET [1-9]/.test(text),
      }),
      dialect: toyDialect,
    });
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: source.id,
      source: { type: "table", schema: null, table: "sales" },
      stages: [{}],
    };
    const view = { version: 1 as const, sort: [{ column: "id", direction: "asc" as const }] };
    const window = (skip: number) =>
      runEvents(admin, runRoutes.queryWindow, {
        body: {
          query,
          view,
          window: { part: "rows", parent: [], after: null, skip, limit: 2 },
          reading: null,
        },
      });
    // A window that skips nothing is read.
    const first = (await window(0)).find((event) => event.type === "result");
    expect(first?.type === "result" ? first.result.rowCount : null).toBe(2);
    // One that skips rows meets the engine's memory: the reading's refusal, which nothing offers
    // to try again, and none of the engine's words, even for someone who may write SQL on it.
    const refused = (await window(2)).find((event) => event.type === "error");
    expect(refused?.type === "error" ? refused.error : null).toEqual({
      code: "invalid-request",
      message:
        "The data source cannot reach these rows from the last ones read. Scroll to them from the rows above, sort the other way, or filter the table.",
      details: { reading: "too-far" },
    });
    // The same failure of a statement that is no window's is the engine's, as its driver said.
    const run = await runError(admin, runRoutes.adHoc, {
      body: {
        query: {
          type: "native",
          version: 1,
          datasourceId: source.id,
          text: "SELECT id FROM sales LIMIT 2 OFFSET 2",
          tags: [],
        },
      },
    });
    expect(run).toMatchObject({
      code: "query-failed",
      message: "The toy needed more memory than it has. Narrow the query.",
      details: {
        exhausted: true,
        databaseMessage: "Out of Memory Error: the toy could not allocate 268435456 bytes",
      },
    });
  });

  it("keeps the engine's failure on a window that skips nothing, where no jump could be the cause", async () => {
    const { admin, source } = await withToy({
      driver: toyDriver("toy", {
        binds: true,
        sessions: [],
        exhausted: (text) => /LIMIT/.test(text),
      }),
      dialect: toyDialect,
    });
    const refused = await runError(admin, runRoutes.queryWindow, {
      body: {
        query: {
          type: "structured",
          version: 1,
          datasourceId: source.id,
          source: { type: "table", schema: null, table: "sales" },
          stages: [{}],
        },
        view: { version: 1, sort: [{ column: "id", direction: "asc" }] },
        window: { part: "rows", parent: [], after: null, skip: 0, limit: 2 },
        reading: null,
      },
    });
    expect(refused).toMatchObject({
      code: "query-failed",
      message: "The toy needed more memory than it has. Narrow the query.",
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
    // An engine that binds nothing declares languages that take no tags.
    const textDialect = {
      ...toyDialect,
      id: "toy-text",
      syntax: { ...toyDialect.syntax, tagKinds: [] },
    };
    const { admin, source } = await withToy({
      driver: toyDriver("toy-text", { binds: false, sessions: [] }),
      dialect: textDialect,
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
    // Refused by the language's declaration, as the template is read, in words that say why.
    expect(tagged).toMatchObject({
      code: "invalid-query",
      message:
        "This language takes no variables: its engine takes no values apart from the text, and Novi never writes one into it. Write the value in the query instead.",
    });
  });

  it("is refused at registration when it runs questions without a dialect to write them", () => {
    const bare = { driver: toyDriver("toy-bare", { binds: true, sessions: [] }) };
    expect(() => createEngineRegistry([bare])).toThrow(/needs the dialect/);
    const twice = { driver: toyDriver("postgres", { binds: true, sessions: [] }), dialect: sqlite };
    expect(() => createEngineRegistry([...builtinEngines(), twice])).toThrow(/already registered/);
  });

  it("is refused at registration when its languages are not as an engine lists them", () => {
    const driver = (id: string) => toyDriver(id, { binds: true, sessions: [] });
    // Native queries in no language.
    expect(() =>
      createEngineRegistry([
        { driver: toyDriver("toy-mute", { binds: true, structured: false, sessions: [] }) },
      ]),
    ).toThrow(/needs a language/);
    // A language listed twice.
    expect(() =>
      createEngineRegistry([
        {
          driver: driver("toy-twice"),
          dialect: toyDialect,
          languages: [sqlLanguage(toyDialect), toyLanguage, toyLanguage],
        },
      ]),
    ).toThrow(/lists a language twice/);
    // With a dialect, its SQL first: a question saved without a language was written in it.
    expect(() =>
      createEngineRegistry([
        {
          driver: driver("toy-first"),
          dialect: toyDialect,
          languages: [toyLanguage, sqlLanguage(toyDialect)],
        },
      ]),
    ).toThrow(/first language is that dialect's SQL/);
    expect(() =>
      createEngineRegistry([
        { driver: driver("toy-other"), dialect: toyDialect, languages: [sqlLanguage(sqlite)] },
      ]),
    ).toThrow(/first language is that dialect's SQL/);
    // Its SQL is the one language with a dialect, which the summary calls SQL by.
    expect(() =>
      createEngineRegistry([
        {
          driver: driver("toy-second"),
          dialect: toyDialect,
          languages: [sqlLanguage(toyDialect), { ...toyLanguage, dialect: toyDialect }],
        },
      ]),
    ).toThrow(/only its own dialect's SQL, listed first, has a dialect/);
    expect(() =>
      createEngineRegistry([
        {
          driver: toyDriver("toy-borrowed", { binds: true, structured: false, sessions: [] }),
          languages: [toyLanguage, sqlLanguage(sqlite)],
        },
      ]),
    ).toThrow(/only its own dialect's SQL, listed first, has a dialect/);
    // What a language's text may hold is declared, and must be what its engine can do.
    expect(() =>
      createEngineRegistry([
        {
          driver: toyDriver("toy-filters", { binds: true, structured: false, sessions: [] }),
          languages: [{ ...toyLanguage, syntax: sqlite.syntax }],
        },
      ]),
    ).toThrow(/ToyQL as taking field filters, which only a language with a dialect writes/);
    expect(() =>
      createEngineRegistry([
        { driver: toyDriver("toy-unbound", { binds: false, sessions: [] }), dialect: toyDialect },
      ]),
    ).toThrow(/binds no values, so SQL takes no tags/);
  });
});

describe("an engine's languages", () => {
  const native = (datasourceId: string, text: string, language?: string) => ({
    type: "native" as const,
    version: 1 as const,
    datasourceId,
    ...(language === undefined ? {} : { language }),
    text,
    tags: [{ name: "region", kind: "value" as const, type: "text" as const }],
  });

  it("without a dialect: a question names its own language, and it runs nothing else", async () => {
    const received: string[] = [];
    const { admin, source } = await withToy({
      driver: toyDriver("toy-own", {
        binds: true,
        structured: false,
        sessions: [],
        kinds: ["toyql"],
        received,
      }),
      languages: [toyLanguage],
    });
    const { engines } = await admin.ok(datasourceRoutes.engines, {});
    expect(engines.find((engine) => engine.id === "toy-own")?.languages).toEqual([
      { id: "toyql", displayName: "ToyQL" },
    ]);
    expect(engines.find((engine) => engine.id === "postgres")?.languages).toEqual([
      { id: "sql", displayName: "SQL" },
    ]);
    expect(engines.find((engine) => engine.id === "influxdb")?.languages).toEqual([
      { id: "sql", displayName: "SQL" },
      { id: "influxql", displayName: "InfluxQL" },
    ]);
    const { datasources } = await admin.ok(datasourceRoutes.list, {});
    // The summary gives each language as the editor reads it: how it is written, and not SQL.
    expect(datasources.find((item) => item.id === source.id)?.languages).toEqual([
      { id: "toyql", displayName: "ToyQL", syntax: toyLanguage.syntax, sql: false },
    ]);
    expect(datasources.find((item) => item.id === source.id)?.functions).toBeUndefined();

    // A question that names no language is in SQL, which this engine does not take: one in its
    // own language names it, whatever the engine lists first.
    const text = "SELECT count(*) AS n FROM sales WHERE region = {{region}}";
    const unnamed = await runError(admin, runRoutes.adHoc, {
      body: { query: native(source.id, text), parameters: { region: "North" } },
    });
    expect(unnamed).toMatchObject({
      code: "unsupported",
      message: "This data source does not take questions written in “sql”. Write it in ToyQL.",
    });
    const counted = await runResult(admin, runRoutes.adHoc, {
      body: { query: native(source.id, text, "toyql"), parameters: { region: "North" } },
    });
    expect(valueAt(counted.data[0] ?? [], 0)).toBe(2);
    const named = await runResult(admin, runRoutes.adHoc, {
      body: { query: native(source.id, text, "toyql"), parameters: { region: "East" } },
    });
    expect(valueAt(named.data[0] ?? [], 0)).toBe(1);
    expect(received).toEqual(["toyql", "toyql"]);

    // A language it does not take, and questions built without SQL, are refused before the driver.
    const sql = await runError(admin, runRoutes.adHoc, {
      body: { query: native(source.id, text, "sql"), parameters: { region: "North" } },
    });
    expect(sql).toMatchObject({
      code: "unsupported",
      message: "This data source does not take questions written in “sql”. Write it in ToyQL.",
    });
    const structured = await runError(admin, runRoutes.adHoc, {
      body: {
        query: {
          type: "structured",
          version: 1,
          datasourceId: source.id,
          source: { type: "table", schema: null, table: "sales" },
          stages: [{}],
        },
      },
    });
    expect(structured).toMatchObject({
      code: "unsupported",
      message:
        "This data source cannot run questions built without SQL. Write the question in ToyQL, which its engine takes.",
    });
    expect(received).toEqual(["toyql", "toyql"]);
  });

  it("as declared: one whose text holds no tags refuses them in words, and runs its own text", async () => {
    const received: string[] = [];
    const { admin, source } = await withToy({
      driver: toyDriver("toy-plain", {
        binds: true,
        structured: false,
        sessions: [],
        kinds: ["toyplain"],
        received,
      }),
      languages: [plainLanguage],
    });
    const { datasources } = await admin.ok(datasourceRoutes.list, {});
    expect(datasources.find((item) => item.id === source.id)?.languages).toEqual([
      { id: "toyplain", displayName: "ToyPlain", syntax: plainLanguage.syntax, sql: false },
    ]);
    // No question can be built on its table, so searching for one to start on does not find it.
    expect(
      (await admin.ok(searchRoutes.tables, { query: { q: "sales" } })).tables.filter(
        (table) => table.datasourceId === source.id,
      ),
    ).toEqual([]);
    const counted = await runResult(admin, runRoutes.adHoc, {
      body: {
        query: { ...native(source.id, "SELECT count(*) AS n FROM sales", "toyplain"), tags: [] },
      },
    });
    expect(valueAt(counted.data[0] ?? [], 0)).toBe(4);
    const tagged = await runError(admin, runRoutes.adHoc, {
      body: {
        query: native(
          source.id,
          "SELECT count(*) FROM sales WHERE region = {{region}}",
          "toyplain",
        ),
        parameters: { region: "North" },
      },
    });
    expect(tagged).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/^This language takes no variables/),
    });
    expect(received).toEqual(["toyplain"]);
  });

  it("beside SQL: each runs as its own kind, and only SQL is built on", async () => {
    const received: string[] = [];
    const { server, admin, source } = await withToy({
      driver: toyDriver("toy-both", {
        binds: true,
        sessions: [],
        kinds: ["sql", "toyql"],
        received,
      }),
      dialect: toyDialect,
      languages: [sqlLanguage(toyDialect), toyLanguage],
    });
    // The summary says which is SQL, from the engine's declaration, with how each is written.
    const { datasources } = await admin.ok(datasourceRoutes.list, {});
    expect(datasources.find((item) => item.id === source.id)?.languages).toEqual([
      { id: "sql", displayName: "SQL", syntax: toyDialect.syntax, sql: true },
      { id: "toyql", displayName: "ToyQL", syntax: toyLanguage.syntax, sql: false },
    ]);
    const text = "SELECT region, amount FROM sales WHERE region = {{region}}";
    await runResult(admin, runRoutes.adHoc, {
      body: { query: native(source.id, text), parameters: { region: "North" } },
    });
    await runResult(admin, runRoutes.adHoc, {
      body: { query: native(source.id, text, "toyql"), parameters: { region: "North" } },
    });
    expect(received).toEqual(["sql", "toyql"]);

    // A question built on one in the other language is refused; on one in SQL, it runs.
    const { collections } = await admin.ok(collectionRoutes.tree, {});
    const collectionId = collections[0]?.id;
    if (collectionId === undefined) throw new Error("There is no collection to save in.");
    const save = async (language?: string) =>
      (
        await admin.ok(questionRoutes.create, {
          body: {
            name: `In ${language ?? "the first"}`,
            collectionId,
            query: { ...native(source.id, "SELECT region, amount FROM sales", language), tags: [] },
          },
        })
      ).id;
    const builtOn = (questionId: string) => ({
      type: "structured" as const,
      version: 1 as const,
      datasourceId: source.id,
      source: { type: "question" as const, questionId },
      stages: [{ aggregations: [{ name: "n", expr: call("count", []) }] }],
    });
    const toyql = await save("toyql");
    const inSql = await save();
    // Saved with the id of its language, though it was sent naming none.
    const stored = async (id: string) =>
      rowsOf(
        await server.services.db.execute(
          sql`select query->>'language' as language from questions where id = ${id}::uuid`,
        ),
      )[0];
    expect(await stored(inSql)).toEqual({ language: "sql" });
    expect(await stored(toyql)).toEqual({ language: "toyql" });
    // One stored naming none, as every question saved before languages, is in SQL.
    await server.services.db.execute(
      sql`update questions set query = query - 'language' where id = ${inSql}::uuid`,
    );
    expect(await stored(inSql)).toEqual({ language: null });
    // Each is run once, so its columns are known.
    for (const questionId of [toyql, inSql]) {
      await runResult(admin, runRoutes.question, { params: { id: questionId }, body: {} });
    }
    expect(received).toEqual(["sql", "toyql", "toyql", "sql"]);
    const refused = await runError(admin, runRoutes.adHoc, { body: { query: builtOn(toyql) } });
    expect(refused).toMatchObject({
      code: "unsupported",
      message: expect.stringMatching(
        /not written in SQL\. A question can be built only on questions written in SQL/,
      ),
    });
    const counted = await runResult(admin, runRoutes.adHoc, { body: { query: builtOn(inSql) } });
    expect(valueAt(counted.data[0] ?? [], 0)).toBe(4);
  });

  it("keeps results apart across languages and from answers made before value checks", () => {
    const parts = {
      datasourceId: "source",
      settingsVersion: 1,
      metadataGeneration: 1,
      reading: 1,
      text: "SELECT 1",
      params: [],
      kinds: [],
      policies: {},
      reportTimeZone: "UTC",
      sourceTimeZone: "UTC",
      weekStart: 1,
      maxRows: 10,
      maxBytes: 10,
      decodings: null,
    };
    expect(cacheKey({ ...parts, kind: "sql" })).not.toBe(cacheKey({ ...parts, kind: "toyql" }));
    const sql = { ...parts, kind: "sql" };
    expect(cacheKey(sql)).not.toBe(cacheKey({ ...sql, reading: 2 }));
    const prior = createHash("sha256").update(JSON.stringify(sql)).digest("hex");
    expect(cacheKey(sql)).not.toBe(prior);
  });
});
