import { createServer } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POSTGRES } from "../src/drivers/postgres/driver.ts";
import { WirePool } from "../src/drivers/postgres/wire.ts";
import {
  assembleExternal,
  assembleLocal,
  type CatalogSession,
  LATE_BINDING_COLUMNS,
  MATERIALIZED_VIEWS,
  PAGE_SIZE,
  parseSmallInts,
  readCatalog,
  readLocalPage,
} from "../src/drivers/redshift/catalog.ts";
import {
  readRedshiftSettings,
  redshiftError,
  redshiftPreamble,
  sessionStatements,
} from "../src/drivers/redshift/driver.ts";
import {
  redshiftBaseType,
  redshiftRowBytes,
  redshiftTypeFromName,
  redshiftTypeParser,
} from "../src/drivers/redshift/types.ts";
import { readRecorded, recordedRead } from "../src/drivers/redshift/usage.ts";
import {
  collect,
  createConnectContext,
  type RunRead,
  redshiftDriver,
  runLabel,
} from "../src/index.ts";
import { checkCapabilities, describeConformance, type Engine } from "./support/conformance.ts";
import { startPglite } from "./support/pglite.ts";

/**
 * The Redshift driver. Without a cluster, what can be checked without one:
 * the form, the session it sets up, types by OID and by name, errors from
 * the fields Redshift sends, the catalog's queries and how their rows
 * become tables, and host checks. With `NOVI_TEST_REDSHIFT_URL`
 * (`postgres://user:password@host:5439/database`), the conformance suite
 * runs on that cluster, in a schema of its own that is dropped after.
 */

const settings = (extra: Record<string, unknown> = {}) => ({
  host: "examplecluster.abc123xyz789.us-east-1.redshift.amazonaws.com",
  port: 5439,
  database: "dev",
  user: "novi_reader",
  password: "secret-password",
  ...extra,
});

/** The settings the Redshift dialect declares (`@novi/sql`'s `redshift.session`). */
const DIALECT_SETTINGS = {
  timezone: "UTC",
  extra_float_digits: 2,
  enable_numeric_rounding: "on",
  enable_case_sensitive_identifier: "true",
};

/** An error as `pg` reports Redshift's `ErrorResponse`: its fields, and `severity`. */
const serverError = (code: string, message: string) =>
  Object.assign(new pg.DatabaseError(message, message.length, "error"), {
    code,
    severity: "ERROR",
  });

describe("Redshift's form", () => {
  it("declares its capabilities and a form that renders", () => {
    checkCapabilities(redshiftDriver());
  });

  it("verifies encryption by default, on Redshift's port, with a small pool", () => {
    const controls = redshiftDriver().form.sections.flatMap((section) => section.controls);
    const byKey = new Map(controls.map((control) => [control.key, control]));
    expect(byKey.get("port")).toMatchObject({ default: 5439 });
    expect(byKey.get("tls")).toMatchObject({ default: "verify" });
    expect(byKey.get("caCertificate")).toMatchObject({ advanced: true });
    expect(byKey.get("maxConnections")).toMatchObject({ default: 4, advanced: true });
    // Labels and examples only: no help text where the fields speak for themselves.
    expect(controls.filter((control) => control.help !== undefined)).toEqual([]);
    expect(readRedshiftSettings(settings())).toMatchObject({ port: 5439, tls: "verify", size: 4 });
  });

  it("asks for the host alone when the console's endpoint is pasted", () => {
    expect(() => readRedshiftSettings(settings({ host: `${settings().host}:5439/dev` }))).toThrow(
      /host alone/,
    );
  });
});

describe("Redshift's session", () => {
  it("sets the dialect's settings in the run's transaction", () => {
    const statements = sessionStatements({ settings: DIALECT_SETTINGS });
    expect(statements).toEqual([
      "SET LOCAL timezone TO 'UTC'",
      "SET LOCAL extra_float_digits TO 2",
      "SET LOCAL enable_numeric_rounding TO 'on'",
      "SET LOCAL enable_case_sensitive_identifier TO 'true'",
    ]);
    const preamble = redshiftPreamble(statements)(
      62_000.7,
      "novi-run-0193a000-0000-7000-8000-000000000001",
    );
    expect(preamble.split("; ")).toEqual([
      "BEGIN READ ONLY",
      "SET LOCAL query_group TO 'novi-run-0193a000-0000-7000-8000-000000000001'",
      "SET LOCAL statement_timeout TO 62000",
      "SET LOCAL datestyle TO 'ISO, MDY'",
      "SET LOCAL timezone TO 'UTC'",
      ...statements,
    ]);
  });

  it("refuses what it cannot set, rather than run without it", () => {
    expect(() => sessionStatements({ functions: ["novi_fold"] })).toThrow(/no functions/);
    expect(() => sessionStatements({ settings: { wlm_query_slot_count: 2 } })).toThrow(
      /cannot set wlm_query_slot_count/,
    );
    expect(() => sessionStatements({ settings: { timezone: "UTC'; DROP TABLE x; --" } })).toThrow(
      /cannot write the value/,
    );
    expect(() => sessionStatements({ settings: { search_path: "a, b" } })).toThrow(/one plain/);
  });
});

describe("Redshift's types", () => {
  it("reads Redshift's own types by OID", () => {
    expect(redshiftBaseType(4000)).toBe("json");
    expect(redshiftBaseType(6551)).toBe("binary");
    expect(redshiftBaseType(3000)).toBe("unknown");
    expect(redshiftBaseType(1043)).toBe("string");
    expect(redshiftBaseType(1184)).toBe("datetime");
    // VARBYTE arrives as hexadecimal text: its length, never its content.
    expect(redshiftTypeParser(6551)("0a0b0c")).toEqual({ byteLength: 3 });
    expect(redshiftTypeParser(16)("t")).toBe(true);
    expect(redshiftTypeParser(1700)("12345678901234567890.123")).toBe("12345678901234567890.123");
  });

  it("reads types by the names catalogs and external tables give them", () => {
    const cases: [string, string, string | null][] = [
      ["character varying(256)", "string", null],
      ["character(10)", "string", null],
      ["numeric(12,2)", "decimal", null],
      ["double precision", "float", null],
      ["smallint", "integer", null],
      ["boolean", "boolean", null],
      ["date", "date", "date"],
      ["timestamp without time zone", "datetime", "local"],
      ["timestamp(6) with time zone", "datetime", "instant"],
      ["time without time zone", "time", null],
      ["super", "json", null],
      ["varbyte(16)", "binary", null],
      ["geometry", "unknown", null],
      ["interval year to month", "unknown", null],
      // Spectrum's names.
      ["string", "string", null],
      ["int", "integer", null],
      ["double", "float", null],
      ["decimal(10,2)", "decimal", null],
      ["timestamp", "datetime", "local"],
      ["array<int>", "unknown", null],
      ["struct<a:int>", "unknown", null],
    ];
    for (const [name, baseType, storage] of cases) {
      expect({ name, ...redshiftTypeFromName(name) }).toEqual({
        name,
        baseType,
        temporalStorage: storage,
      });
    }
  });

  it("bounds what one read can hold by the bytes the columns' types allow", () => {
    // VARCHAR(n)'s modifier is n + 4; -1 is an expression whose length is not known.
    expect(redshiftRowBytes([{ dataTypeID: 1043, dataTypeModifier: 14 }])).toBe(10);
    expect(redshiftRowBytes([{ dataTypeID: 1043, dataTypeModifier: -1 }])).toBe(65_535);
    expect(redshiftRowBytes([{ dataTypeID: 23, dataTypeModifier: -1 }])).toBe(40);
    expect(redshiftRowBytes([{ dataTypeID: 4000, dataTypeModifier: -1 }])).toBe(16 * 1024 * 1024);
    expect(
      redshiftRowBytes([
        { dataTypeID: 23, dataTypeModifier: -1 },
        { dataTypeID: 1042, dataTypeModifier: 104 },
      ]),
    ).toBe(140);
  });
});

describe("Redshift's errors", () => {
  const where = settings();
  const read = (error: unknown) => {
    const mapped = redshiftError(error, { ...where, tls: "verify", ca: undefined, size: 4 });
    return mapped === undefined ? undefined : { code: mapped.code, message: mapped.message };
  };

  it("say why a run was refused or stopped, from the protocol's error fields", () => {
    expect(read(serverError("42501", "permission denied for relation orders"))?.code).toBe(
      "forbidden",
    );
    expect(read(serverError("57014", "Query (150) canceled on user's request"))?.code).toBe(
      "query-cancelled",
    );
    expect(
      read(
        serverError(
          "XX000",
          'Query (500) cancelled by WLM abort action of Query Monitoring Rule "long_scans".',
        ),
      ),
    ).toMatchObject({ code: "query-cancelled", message: /workload management/ });
    expect(
      read(
        serverError(
          "XX000",
          "within group ORDER BY clauses for aggregate functions must be the same",
        ),
      ),
    ).toMatchObject({ code: "query-failed", message: /medians and percentiles/ });
    expect(
      read(
        serverError(
          "0A000",
          "Specified types or functions (one per INFO message) not supported on Redshift tables.",
        ),
      ),
    ).toMatchObject({ code: "query-failed", message: /leader node/ });
    expect(
      read(serverError("53300", 'connection limit "500" exceeded for non-superusers')),
    ).toMatchObject({ code: "datasource-unavailable", message: /as many connections/ });
    expect(read(serverError("XX000", "Query reached usage limit"))).toMatchObject({
      code: "datasource-unavailable",
      message: /usage limit/,
    });
    // The protocol's common errors are read by the shared translation.
    expect(read(serverError("42703", 'column "nope" does not exist'))).toBeUndefined();
  });

  it("name a paused cluster when nothing answers", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    expect(read(refused)).toMatchObject({
      code: "datasource-unavailable",
      message: /paused cluster/,
    });
    expect(read(new Error("timeout expired"))).toMatchObject({ message: /security group/ });
    const unknown = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    expect(read(unknown)).toBeUndefined();
  });

  it("keep the password out of the database's message", () => {
    const error = redshiftError(serverError("42501", "permission denied for secret-password"), {
      ...where,
      tls: "verify",
      ca: undefined,
      size: 4,
    });
    expect(JSON.stringify(error?.details)).not.toContain("secret-password");
  });
});

describe("Redshift's catalog", () => {
  it("reads keys as declared, sort keys in order, and comments", () => {
    const tables = assembleLocal({
      relations: [
        {
          oid: 10,
          schema: "sales",
          name: "customers",
          kind: "r",
          description: "People who buy",
          estimate: 3,
        },
        { oid: 11, schema: "sales", name: "orders", kind: "r", description: null, estimate: null },
        {
          oid: 12,
          schema: "sales",
          name: "mv_tbl__daily__0",
          kind: "r",
          description: null,
          estimate: 5,
        },
        { oid: 13, schema: "sales", name: "daily", kind: "v", description: null, estimate: null },
        { oid: 14, schema: "sales", name: "late", kind: "v", description: null, estimate: null },
      ],
      columns: [
        {
          rel: 10,
          num: 1,
          name: "id",
          type: "integer",
          type_oid: 23,
          not_null: true,
          description: null,
          sort_order: 1,
        },
        {
          rel: 10,
          num: 2,
          name: "name",
          type: "character varying(256)",
          type_oid: 1043,
          not_null: true,
          description: "Full name",
          sort_order: 0,
        },
        {
          rel: 11,
          num: 1,
          name: "id",
          type: "integer",
          type_oid: 23,
          not_null: true,
          description: null,
          sort_order: -2,
        },
        {
          rel: 11,
          num: 2,
          name: "created_at",
          type: "timestamp without time zone",
          type_oid: 1114,
          not_null: false,
          description: null,
          sort_order: 1,
        },
        {
          rel: 11,
          num: 3,
          name: "customer_id",
          type: "integer",
          type_oid: 23,
          not_null: false,
          description: null,
          sort_order: 0,
        },
        {
          rel: 13,
          num: 1,
          name: "day",
          type: "date",
          type_oid: 1082,
          not_null: false,
          description: null,
          sort_order: 0,
        },
      ],
      constraints: [
        { rel: 10, type: "p", columns: "{1}", ref: 0, ref_columns: null },
        { rel: 11, type: "f", columns: "{3}", ref: 10, ref_columns: "{1}" },
      ],
      referenced: [{ rel: 10, num: 1, name: "id", schema: "sales", table_name: "customers" }],
      late: [
        {
          view_schema: "sales",
          view_name: "late",
          col_name: "total",
          col_type: "numeric(12,2)",
          col_num: 2,
        },
        {
          view_schema: "sales",
          view_name: "late",
          col_name: "at",
          col_type: "timestamp with time zone",
          col_num: 1,
        },
      ],
      materialized: new Set(["sales\u0000daily"]),
    });
    const byName = new Map(tables.map((table) => [table.name, table]));
    // The materialized view's backing table is read through the view.
    expect([...byName.keys()]).toEqual(["customers", "orders", "daily", "late"]);
    const customers = byName.get("customers");
    expect(customers).toMatchObject({
      kind: "table",
      description: "People who buy",
      rowEstimate: 3,
      sortKey: ["id"],
      partitionKey: [],
    });
    expect(customers?.columns[0]).toMatchObject({
      name: "id",
      primaryKey: false,
      declaredPrimaryKey: true,
      nullable: false,
    });
    expect(customers?.columns[1]).toMatchObject({ description: "Full name", baseType: "string" });
    const orders = byName.get("orders");
    // Interleaved sort keys are alternately negative; their order is the absolute value.
    expect(orders?.sortKey).toEqual(["created_at", "id"]);
    expect(orders?.columns[1]).toMatchObject({ baseType: "datetime", temporalStorage: "local" });
    expect(orders?.foreignKeys).toEqual([
      {
        column: "customer_id",
        references: { schema: "sales", table: "customers", column: "id" },
        enforced: false,
      },
    ]);
    expect(byName.get("daily")?.kind).toBe("materialized-view");
    const late = byName.get("late");
    expect(late?.kind).toBe("view");
    expect(late?.columns.map((column) => [column.name, column.baseType, column.position])).toEqual([
      ["at", "datetime", 0],
      ["total", "decimal", 1],
    ]);
  });

  it("reads Spectrum's tables as external, with their partitions and counts", () => {
    const [table] = assembleExternal(
      [{ schema: "lake", name: "events", parameters: '{"numRows":"1200","EXTERNAL":"TRUE"}' }],
      [
        {
          schema: "lake",
          name: "events",
          column_name: "id",
          type: "bigint",
          position: 1,
          part_key: 0,
          is_nullable: "true",
        },
        {
          schema: "lake",
          name: "events",
          column_name: "day",
          type: "date",
          position: 3,
          part_key: 2,
          is_nullable: "true",
        },
        {
          schema: "lake",
          name: "events",
          column_name: "region",
          type: "string",
          position: 2,
          part_key: 1,
          is_nullable: "false",
        },
      ],
    );
    expect(table).toMatchObject({
      kind: "external",
      rowEstimate: 1200,
      partitionKey: ["region", "day"],
      sortKey: [],
    });
    expect(table?.columns.map((column) => [column.name, column.baseType, column.nullable])).toEqual(
      [
        ["id", "integer", true],
        ["region", "string", false],
        ["day", "date", true],
      ],
    );
  });

  it("asks the leader node only what it can answer, with every value bound", async () => {
    const queries: { text: string; values: unknown[] }[] = [];
    const client = {
      query: async (text: string, values: unknown[] = []) => {
        queries.push({ text, values });
        if (/FROM pg_catalog\.pg_class c\n/.test(text)) {
          return {
            rows: Array.from({ length: PAGE_SIZE }, (_, index) => ({
              oid: 100 + index,
              schema: "s",
              name: `t${String(index).padStart(3, "0")}`,
              kind: "r",
            })),
          };
        }
        return { rows: [] };
      },
    } as unknown as pg.PoolClient;
    const page = await readLocalPage(client, ["s", "o'brien"], ["s", "after"], {
      lateBinding: async () => [],
      materialized: async () => new Set(),
    });
    expect(page.next).toEqual(["s", "t099"]);
    for (const { text } of queries) {
      expect(text).not.toMatch(/ANY\(|::\w+\[\]|LATERAL|array_agg|\) > \(/i);
      expect(text).not.toContain("o'brien");
    }
    expect(queries[0]?.values).toEqual(["s", "after", "s", "o'brien"]);
    expect(queries[1]?.values).toHaveLength(PAGE_SIZE);
    expect(parseSmallInts("{1,3}")).toEqual([1, 3]);
  });

  /**
   * A catalog with a table, a late-binding view, a materialized view, and
   * an external table, behind a pool of one session that refuses a second
   * while one is held. `failing` names a lookup that fails.
   */
  function poolOfOne(failing?: string) {
    const asked: string[] = [];
    let held = false;
    const answer = (text: string): Record<string, unknown>[] => {
      if (text === failing) throw new Error("permission denied");
      if (text === LATE_BINDING_COLUMNS) {
        return [
          { view_schema: "s", view_name: "late", col_name: "x", col_type: "integer", col_num: 1 },
        ];
      }
      if (text === MATERIALIZED_VIEWS) return [{ schema: "s", name: "daily" }];
      if (/FROM pg_catalog\.pg_class c\n/.test(text)) {
        return [
          { oid: 1, schema: "s", name: "daily", kind: "v" },
          { oid: 2, schema: "s", name: "late", kind: "v" },
          { oid: 3, schema: "s", name: "orders", kind: "r" },
        ];
      }
      if (/FROM pg_catalog\.pg_attribute a\nWHERE/.test(text)) {
        return [1, 3].map((rel) => ({ rel, num: 1, name: "x", type: "integer", type_oid: 23 }));
      }
      if (/FROM svv_external_tables/.test(text)) return [{ schema: "spectrum", name: "events" }];
      if (/FROM svv_external_columns/.test(text)) {
        return [{ schema: "spectrum", name: "events", column_name: "x", type: "int", position: 1 }];
      }
      return [];
    };
    const client = {
      query: async (text: string) => {
        asked.push(text);
        if (!held) throw new Error("A query ran outside the session it was given.");
        return { rows: answer(text) };
      },
    } as unknown as pg.PoolClient;
    const session: CatalogSession = async (work) => {
      if (held) throw new Error("A second session was asked for while one was held.");
      held = true;
      try {
        return await work(client);
      } finally {
        held = false;
      }
    };
    return { session, asked };
  }

  it("reads a page and everything it needs on one session", async () => {
    const { session, asked } = poolOfOne();
    const tables = [];
    for await (const page of readCatalog(session, null)) tables.push(...page);
    expect(tables.map((table) => [table.schema, table.name, table.kind])).toEqual([
      ["s", "daily", "materialized-view"],
      ["s", "late", "view"],
      ["s", "orders", "table"],
      ["spectrum", "events", "external"],
    ]);
    expect(tables[1]?.columns.map((column) => column.name)).toEqual(["x"]);
    // Asked once per read of the catalog, not once per page.
    expect(asked.filter((text) => text === MATERIALIZED_VIEWS)).toHaveLength(1);
    // Only the current database's external tables.
    for (const text of asked.filter((each) => /svv_external/.test(each))) {
      expect(text).toContain("redshift_database_name = current_database()");
    }
  });

  it.each([
    ["materialized views", MATERIALIZED_VIEWS],
    ["late-binding views' columns", LATE_BINDING_COLUMNS],
  ])("fails rather than describe tables wrongly when reading %s fails", async (_, failing) => {
    const { session } = poolOfOne(failing);
    const read = async () => {
      for await (const _page of readCatalog(session, null)) {
        // Every page is read.
      }
    };
    await expect(read()).rejects.toThrow("permission denied");
  });
});

describe("what a Redshift statement read", () => {
  it("is said once every statement under the label has ended", () => {
    expect(recordedRead([])).toBeNull();
    expect(recordedRead([["running", "10"]])).toBeNull();
    expect(recordedRead([["success", "120"]])).toEqual({
      rows: 120,
      bytes: null,
      billedBytes: null,
      final: true,
    });
    // A statement Redshift rewrote into several is counted whole.
    expect(
      recordedRead([
        ["canceled", "5"],
        ["failed", null],
      ]),
    ).toMatchObject({ rows: 5 });
    expect(
      recordedRead([
        ["success", "5"],
        ["returning", "7"],
      ]),
    ).toBeNull();
  });

  // Redshift's monitoring views, as stand-ins on PGlite: only the columns read.
  const VIEWS = `
CREATE TABLE sys_query_history (query_id bigint, query_label text, query_type text, status text);
CREATE TABLE sys_query_detail (query_id bigint, step_name text, table_id integer, input_rows bigint);
INSERT INTO sys_query_history VALUES
  (1, '${runLabel("0193a000-0000-7000-8000-0000000000b1")}', 'SELECT', 'success   '),
  (2, '${runLabel("0193a000-0000-7000-8000-0000000000b1")}', 'UTILITY', 'success'),
  (3, 'another', 'SELECT', 'success');
INSERT INTO sys_query_detail VALUES
  (1, 'scan   ', 100, 300), (1, 'scan', 101, 200), (1, 'scan', 0, 999), (1, 'hash', 100, 77),
  (2, 'scan', 100, 1), (3, 'scan', 100, 4000);
`;
  let child: Awaited<ReturnType<typeof startPglite>>["child"] | undefined;
  let port = 0;
  beforeAll(async () => {
    ({ child, port } = await startPglite(VIEWS));
  }, 30_000);
  afterAll(() => {
    child?.kill("SIGTERM");
  });
  const local = {
    host: "127.0.0.1",
    database: "postgres",
    user: "postgres",
    password: "secret-password",
    tls: "disable" as const,
    ca: undefined,
    size: 1,
  };

  it("is the rows its scans of tables took in, from the query's own record", async () => {
    const client = new pg.Client({ ...local, port });
    await client.connect();
    try {
      const read = await readRecorded(
        client as unknown as pg.PoolClient,
        runLabel("0193a000-0000-7000-8000-0000000000b1"),
      );
      expect(read).toEqual({ rows: 500, bytes: null, billedBytes: null, final: true });
      expect(await readRecorded(client as unknown as pg.PoolClient, "nothing")).toBeNull();
    } finally {
      await client.end();
    }
  });

  it("reaches the run's report once its statement has ended", async () => {
    const wire = new WirePool({ ...local, port }, createConnectContext(), {
      ...POSTGRES,
      recordedRead: readRecorded,
    });
    try {
      const reads: RunRead[] = [];
      const handle = await wire.run(
        { kind: "sql", text: "SELECT 1 AS one", params: [], kinds: [] },
        {
          runId: "0193a000-0000-7000-8000-0000000000b1",
          signal: new AbortController().signal,
          timeoutMs: 10_000,
          reportRead: (read) => reads.push(read),
        },
      );
      await collect(handle, {
        maxRows: 10,
        maxBytes: 1_000_000,
        timeZone: "UTC",
        sourceTimeZone: "UTC",
      });
      for (let waited = 0; reads.length === 0 && waited < 5000; waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(reads).toEqual([{ rows: 500, bytes: null, billedBytes: null, final: true }]);
    } finally {
      await wire.close();
    }
  });
});

describe("Redshift's hosts", () => {
  it("connects only where the operator allows", async () => {
    for (const [host, context, message] of [
      ["169.254.169.254", createConnectContext(), /link-local/],
      ["127.0.0.1", createConnectContext({ allowedHosts: ["db.internal"] }), /NOVI_ALLOWED_HOSTS/],
    ] as const) {
      const connection = await redshiftDriver().connect(
        { ...settings({ host }), tls: "disable" },
        context,
      );
      try {
        await expect(connection.test()).rejects.toMatchObject({ code: "forbidden", message });
      } finally {
        await connection.close();
      }
    }
  });

  it("refuses at once what the dialect needs and the driver cannot set", async () => {
    const connection = await redshiftDriver().connect(
      settings(),
      createConnectContext({ session: { settings: { nonsense: 1 } } }),
    );
    await expect(connection.test()).rejects.toMatchObject({ code: "unsupported" });
    await connection.close();
  });
});

/** A local port with nothing listening on it. */
function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 1;
      server.close(() => resolve(port));
    });
  });
}

const CLUSTER = process.env.NOVI_TEST_REDSHIFT_URL;

if (CLUSTER === undefined) {
  describe.skip("Redshift conformance: set NOVI_TEST_REDSHIFT_URL to run it on a cluster", () => {
    it("runs on a cluster", () => undefined);
  });
} else {
  describeConformance("Redshift", () => startCluster(CLUSTER));
}

/**
 * The whole numbers from 1 to `count`, as `g`, made from the fixture's
 * `digits` table: Redshift runs `GENERATE_SERIES` on the leader node only.
 */
function numbers(count: number): string {
  const places = Math.max(1, Math.ceil(Math.log10(count + 1)));
  const tables = Array.from({ length: places }, (_, place) => `digits p${place}`).join(", ");
  const value = Array.from({ length: places }, (_, place) => `p${place}.d * ${10 ** place}`);
  return `(SELECT ${value.join(" + ")} + 1 AS g FROM ${tables}) AS numbers WHERE g <= ${count}`;
}

/**
 * The conformance fixture on a cluster, in a schema of this process's own:
 * keys are declared (Redshift does not enforce them) and `customers` is
 * sorted by `id`.
 */
async function startCluster(url: string): Promise<Engine> {
  const target = new URL(url);
  const schema = `novi_conformance_${process.pid}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const fixture = `
DROP SCHEMA IF EXISTS ${schema} CASCADE;
CREATE SCHEMA ${schema};
SET search_path TO ${schema};
CREATE TABLE customers (id integer NOT NULL, name varchar(256) NOT NULL, PRIMARY KEY (id)) SORTKEY (id);
COMMENT ON TABLE customers IS 'People who buy';
COMMENT ON COLUMN customers.name IS 'Full name';
CREATE TABLE orders (
  id integer NOT NULL PRIMARY KEY,
  customer_id integer REFERENCES customers (id),
  total numeric(12, 2),
  created_at timestamp
);
CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 100;
CREATE TABLE types_demo (
  id integer, small_int integer, big_int bigint, ratio double precision,
  amount numeric(12, 2), wide numeric(38, 6), flag boolean, day date, local_ts timestamp,
  instant timestamptz, clock time, doc super, bytes varbyte(16), label varchar(64)
);
CREATE TABLE digits (d integer);
INSERT INTO digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9);
INSERT INTO customers VALUES (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, 'O''Brien; DROP TABLE customers');
INSERT INTO orders VALUES
  (1, 1, 25.5, '2024-01-02 10:00:00'), (2, 1, 150, '2024-02-03 11:00:00'), (3, 2, 300.25, '2024-03-04 12:00:00');
INSERT INTO types_demo VALUES
  (1, 42, 9007199254740993, 1.25, 12345.67, 12345678901234567890.123, true, '2024-03-10',
   '2024-03-10 12:30:00', '2024-03-10 12:30:00+00', '13:45:30', JSON_PARSE('{"a": 1}'), FROM_HEX('0102'), 'héllo'),
  (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
`;
  await admin.query(fixture);
  const unused = await closedPort();
  const config = {
    host: target.hostname,
    port: Number(target.port || 5439),
    database: target.pathname.replace(/^\//, ""),
    user: decodeURIComponent(target.username),
    password: decodeURIComponent(target.password),
    tls: "verify",
    maxConnections: 1,
  };
  // The fixture's schema first, so its tables are found by their names alone.
  const context = createConnectContext({
    session: { settings: { ...DIALECT_SETTINGS, search_path: schema } },
  });
  // Eight digits a row: 10^9 rows to count, which takes a cluster several seconds.
  const nine = Array.from({ length: 9 }, (_, index) => `digits d${index}`).join(", ");
  return {
    driver: redshiftDriver(),
    config,
    context,
    param: (n) => `$${n}`,
    slowQuery: `SELECT COUNT(*) FROM ${nine}`,
    engineLimit:
      "SELECT CAST(setting AS integer) AS ms FROM pg_settings WHERE name = 'statement_timeout'",
    manyRows: (count) =>
      `SELECT g AS x, 'row ' || CAST(g AS VARCHAR(20)) AS label FROM ${numbers(count)} ORDER BY g`,
    wideRows: (count, width) =>
      `SELECT g AS x, REPEAT('x', ${width}) AS label FROM ${numbers(count)} ORDER BY g`,
    denseRows: (count) => `SELECT CAST(g % 2 AS DECIMAL(38, 0)) AS x FROM ${numbers(count)}`,
    schema,
    comments: true,
    wideDecimals: true,
    createdAt: "local",
    declaresKeys: true,
    stopWithinMs: 3000,
    // Reads the digits, then divides by zero at 500.
    failsAfterReading:
      "SELECT 1 / (a.d * 100 + b.d * 10 + c.d - 500) AS x FROM digits a, digits b, digits c",
    failures: [
      {
        name: "a port nothing listens on",
        config: { ...config, host: "127.0.0.1", port: unused, tls: "disable" },
        context: createConnectContext({ session: { settings: DIALECT_SETTINGS } }),
        code: "datasource-unavailable",
        message: new RegExp(`127.0.0.1:${unused}`),
      },
      {
        name: "a cloud metadata address",
        config: { ...config, host: "169.254.169.254" },
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config,
        context: createConnectContext({ allowedHosts: ["db.internal"] }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      {
        name: "a wrong password",
        config: { ...config, password: "not-the-password" },
        code: "datasource-unavailable",
        message: /user name or password/,
      },
      {
        name: "no host",
        config: { ...config, host: "" },
        code: "invalid-request",
        message: /host/,
      },
    ],
    stop: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    },
  };
}
