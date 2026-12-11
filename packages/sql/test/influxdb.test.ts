import {
  addUnits,
  type ColumnInfo,
  call,
  col,
  type Expr,
  isNoviError,
  lit,
  metadataFrom,
  type NativeQuery,
  parseIsoText,
  type RelationInfo,
  type StructuredQuery,
  startOf,
  type TemplateTag,
  TIME_UNITS,
  type TimeUnit,
} from "@novi/core";
import { drills, lex, resolve, templateTags } from "@novi/query";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { foldTable, lowerTable, upperTable } from "../src/dialects/case.ts";
import {
  compile,
  influxdb,
  influxql,
  param,
  render,
  renderNative,
  type SqlParam,
  sql,
  sqlLanguage,
} from "../src/index.ts";
import { isLacking } from "./engines/descriptor.ts";
import { INFLUXDB, openInfluxdb } from "./engines/influxdb.ts";
import { type Engine, forEachEngine, run } from "./engines.ts";
import { DATASOURCE } from "./fixtures.ts";
import { expectNested } from "./nested-arrays.ts";
import { between, mulberry32, pick } from "./random.ts";

/**
 * What must hold in InfluxDB statements themselves: values are `$n`
 * parameters, and a filter on a table's `time` is a range on the column as
 * it is stored, so the server prunes by it, at the nanoseconds it holds.
 * What the SQL means is held by the suites every engine runs.
 */

const NY = "America/New_York";

/** A table as InfluxDB 3 describes one: its time in nanoseconds, a tag, and a field. */
const column = (name: string, baseType: ColumnInfo["baseType"], databaseType: string) => ({
  name,
  displayName: name,
  baseType,
  databaseType,
  semanticType: null,
  temporalStorage: null,
  primaryKey: false,
  foreignKey: null,
  visibility: "visible" as const,
  display: null,
  fingerprint: null,
});
const CPU: RelationInfo = {
  schema: null,
  name: "cpu",
  displayName: "Cpu",
  columns: [
    column("time", "datetime", "Timestamp(ns)"),
    column("host", "string", "Dictionary(Int32, Utf8)"),
    column("usage", "float", "Float64"),
  ],
};
const metadata = metadataFrom([CPU]);

const cpuQuery = (stage: StructuredQuery["stages"][number]): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: DATASOURCE,
  source: { type: "table", schema: null, table: "cpu" },
  stages: [stage],
});

const rowsWhere = (filters: Expr[]): StructuredQuery =>
  cpuQuery({ filters, fields: [col("time"), col("host")] });

const compiled = (query: StructuredQuery, dialect = influxdb) => {
  const resolved = resolve(query, metadata);
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, dialect, { reportTimeZone: NY, weekStart: 0 });
};

/** The `WHERE` clause of a statement. */
const where = (text: string) => /\nWHERE (.*)/.exec(text)?.[1] ?? "";
/** The `n`th parameter, as the dialect binds a time: its text, read as milliseconds. */
const time = (n: number) => `arrow_cast(CAST($${n} AS VARCHAR), 'Timestamp(ms)')`;
/** The `n`th parameter as a constant of `time` as stored: its nanoseconds' digits. */
const stored = (n: number) => `arrow_cast(CAST(CAST($${n} AS VARCHAR) AS BIGINT), 'Timestamp(ns)')`;
/** An instant's nanoseconds, as `stored` binds them. */
const ns = (iso: string) => String(BigInt(Date.parse(iso)) * 1_000_000n);
/** A range on `time` as stored, from the first parameter to before the second. */
const RANGE = `((t0."time" >= ${stored(1)}) AND (t0."time" < ${stored(2)}))`;

const byMonth = cpuQuery({
  breakouts: [{ name: "month", expr: call("time-bucket", [col("time")], { unit: "month" }) }],
  aggregations: [{ name: "count", expr: call("count", []) }],
});

/** The rows behind a clicked bar of the count by month: the drill a person takes. */
function clickedMonth(start: number): StructuredQuery {
  const drill = drills(byMonth, [{ column: "month", value: start }], metadata, {
    timeZone: NY,
  }).find((each) => each.kind === "underlying");
  if (drill?.query === undefined) throw new Error("No drill to the rows behind a month.");
  return drill.query;
}

describe("InfluxDB statements", { meta: { engine: "influxdb" } }, () => {
  it("bind every value as a `$n` parameter, never as text", () => {
    const request = compiled(
      rowsWhere([
        call("=", [col("host"), lit("a'); DROP TABLE cpu; --")]),
        call(">", [col("usage"), lit(10.5)]),
        call(">=", [col("time"), lit("2026-01-15T10:00:00Z", "datetime")]),
      ]),
    ).request;
    expect(request.text).not.toContain("DROP TABLE");
    expect(request.text).not.toContain("10.5");
    expect(request.text).not.toContain("2026");
    expect(request.params).toEqual(["a'); DROP TABLE cpu; --", "10.5", ns("2026-01-15T10:00:00Z")]);
    expect(request.text).toContain(stored(3));
  });

  it("give a missing value a type, and refuse an exact number past 38 digits", () => {
    const missing = render(sql`${param(null, "instant")}`, influxdb);
    expect(missing.text).toBe(time(1));
    expect(missing.params).toEqual([null]);
    expect(() => render(sql`${param("1".repeat(39), "exact")}`, influxdb)).toThrow(/38 digits/);
  });

  it("decide a comparison with a time past what `time` holds, and refuse one DataFusion cannot read", () => {
    const after = lit("2300-01-01T00:00:00Z", "datetime");
    const before = lit("1600-01-01T00:00:00Z", "datetime");
    const on = (operator: string, constant: Expr) =>
      where(compiled(rowsWhere([call(operator, [col("time"), constant])])).request.text);
    expect(on(">=", after)).toBe(on("<", before));
    expect(on("<", after)).toBe(`(t0."time" IS NOT NULL)`);
    expect(on(">", before)).toBe(`(t0."time" IS NOT NULL)`);
    expect(() =>
      render(sql`${param(Date.parse("+010000-01-01T00:00:00Z"), "instant")}`, influxdb),
    ).toThrow(/year 1 to 9999/);
  });

  it("filter a period as a range on `time` as stored", () => {
    const { request } = compiled(
      rowsWhere([
        // From March 1st to before April 1st.
        call("time-range", [col("time"), lit("2026-03-01", "date"), lit("2026-04-01", "date")]),
      ]),
    );
    expect(where(request.text)).toBe(RANGE);
    // The first moment of March 1st and of April 1st in New York.
    expect(request.params).toEqual([ns("2026-03-01T05:00:00Z"), ns("2026-04-01T04:00:00Z")]);
  });

  it("filter a day as a range on `time` as stored, the clock change included", () => {
    const { request } = compiled(rowsWhere([call("=", [col("time"), lit("2026-03-08", "date")])]));
    expect(where(request.text)).toBe(RANGE);
    // New York's March 8th has 23 hours.
    expect(request.params).toEqual([ns("2026-03-08T05:00:00Z"), ns("2026-03-09T04:00:00Z")]);
  });

  it("filter the rows behind a clicked month bar as a range on `time` as stored", () => {
    const { request } = compiled(clickedMonth(Date.parse("2026-03-01T05:00:00Z")));
    expect(where(request.text)).toBe(RANGE);
    expect(request.params).toEqual([ns("2026-03-01T05:00:00Z"), ns("2026-04-01T04:00:00Z")]);
  });

  it("compare a shown time with the millisecond it stands for", () => {
    const shown = lit("2026-03-01T04:59:59.999Z", "datetime");
    const at = (operator: string) =>
      compiled(rowsWhere([call(operator, [col("time"), shown])])).request;
    expect(where(at("=").text)).toBe(RANGE);
    expect(at("=").params).toEqual([ns("2026-03-01T04:59:59.999Z"), ns("2026-03-01T05:00:00Z")]);
    expect(where(at("<=").text)).toBe(`(t0."time" < ${stored(1)})`);
    expect(at("<=").params).toEqual([ns("2026-03-01T05:00:00Z")]);
    expect(where(at(">").text)).toBe(`(t0."time" >= ${stored(1)})`);
    expect(at(">").params).toEqual([ns("2026-03-01T05:00:00Z")]);
    expect(where(at(">=").text)).toBe(`(t0."time" >= ${stored(1)})`);
    expect(at(">=").params).toEqual([ns("2026-03-01T04:59:59.999Z")]);
  });

  it("read and group `time` at the millisecond it is shown at", () => {
    const { request } = compiled(cpuQuery({ fields: [col("time")] }));
    // Its nanoseconds divided toward the past, which holds at 1677's first millisecond too.
    expect(request.text).toContain(
      `(CAST(t0."time" AS BIGINT) / 1000000 - CASE WHEN CAST(t0."time" AS BIGINT) % 1000000 < 0 THEN 1 ELSE 0 END)`,
    );
  });

  it("write a zone's name from Node's own list, never the text supplied, or refuse it", () => {
    const listed = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
    const hostile = [
      "America/New_York') --",
      'America/New_York")',
      "Europe/../../etc/passwd",
      "a'b",
      "UTC'",
      "America/New_York\u0000",
      "+05:30",
      "-0800",
      "",
      " ",
      "$1",
      "\\",
      "Etc/GMT+5'; DROP TABLE cpu; --",
      `${"A".repeat(200)}/B`,
    ];
    const aliases = ["US/Eastern", "america/new_york", "Etc/UTC", "utc", "Asia/Kolkata", "GMT"];
    const written = (zone: string): string[] | "refused" => {
      try {
        const resolved = resolve(byMonth, metadata);
        const { request } = compile(resolved, influxdb, { reportTimeZone: zone, weekStart: 0 });
        return [...request.text.matchAll(/'Timestamp\(ms, "([^"]*)"\)'/g)].map(
          (m) => m[1] as string,
        );
      } catch (error) {
        if (isNoviError(error)) return "refused";
        throw error;
      }
    };
    for (const zone of [...listed, ...aliases, ...hostile]) {
      const names = written(zone);
      const resolved = (() => {
        try {
          return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
        } catch {
          return undefined;
        }
      })();
      if (names === "refused") {
        expect({ zone, refused: true }).toEqual({ zone, refused: !listed.has(resolved ?? "") });
        continue;
      }
      // Every name written is one of the list's: UTC, which instants are
      // marked as before they are read on a clock, and the zone resolved.
      expect({ zone, unlisted: names.filter((name) => !listed.has(name)) }).toEqual({
        zone,
        unlisted: [],
      });
      expect({ zone, names: [...new Set(names)].filter((name) => name !== "UTC") }).toEqual({
        zone,
        names: resolved === "UTC" ? [] : [resolved],
      });
    }
    for (const zone of hostile)
      expect({ zone, refused: written(zone) }).toEqual({ zone, refused: "refused" });
  });

  it("find DataFusion's placeholders and quoted names in native text", () => {
    const { tokens } = lex(
      `select "a""{{x}}", $1, $name from t where z = {{z}} -- {{comment}}`,
      influxdb.syntax,
    );
    expect(tokens.flatMap((token) => (token.kind === "tag" ? [token.name] : []))).toEqual(["z"]);
  });
});

/**
 * InfluxQL, InfluxDB's own language for questions written by hand: its
 * strings, names, and regular expressions hide `{{`, and every value is a
 * named parameter.
 */
describe("InfluxQL", { meta: { engine: "influxdb" } }, () => {
  const tagNames = (text: string) => templateTags(text, influxql.syntax).names;
  const native = (text: string, tags: TemplateTag[]): NativeQuery => ({
    type: "native",
    version: 1,
    datasourceId: DATASOURCE,
    language: "influxql",
    text,
    tags,
  });
  const options = { reportTimeZone: "UTC", weekStart: 1, now: Date.parse("2026-03-10T15:00:00Z") };
  const errorOf = (action: () => unknown): string => {
    try {
      action();
    } catch (error) {
      return isNoviError(error) ? `${error.code}: ${error.message}` : String(error);
    }
    return "no error";
  };

  it("finds tags outside strings, names, comments, and regular expressions", () => {
    expect(
      tagNames(
        `SELECT "a\\"{{x}}" FROM m WHERE s = 'it\\'s {{y}}' AND host =~ /{{r}}'/ AND v = {{v}} -- {{c}}`,
      ),
    ).toEqual(["v"]);
    expect(tagNames("SELECT /{{f}}/ FROM /{{m}}/, /{{n}}/ GROUP BY /{{g}}/")).toEqual([]);
    expect(tagNames("SELECT v FROM m WHERE host !~/{{a}}/ /* {{b}} */")).toEqual([]);
  });

  it("reads `/` after an operand as division, so tags after it are tags", () => {
    expect(tagNames("SELECT v / {{a}} / 2, w/{{b}} FROM m WHERE x = 1 / {{c}}")).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(tagNames(`SELECT "v" / {{a}}, (w) / {{b}}, sum(x)/{{c}} FROM m`)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("refuses InfluxQL's own placeholders in the text", () => {
    expect(
      templateTags("SELECT v FROM m WHERE host = $host", influxql.syntax).diagnostics,
    ).toHaveLength(1);
    expect(
      templateTags("SELECT v FROM m WHERE host = $1", influxql.syntax).diagnostics,
    ).toHaveLength(1);
    expect(templateTags("SELECT v FROM m WHERE host =~ /a$/", influxql.syntax).diagnostics).toEqual(
      [],
    );
  });

  it("binds each value as a numbered parameter, a value used twice once", () => {
    const tags: TemplateTag[] = [
      { name: "host", kind: "value", type: "text" },
      { name: "least", kind: "value", type: "number" },
      { name: "big", kind: "value", type: "number" },
      { name: "since", kind: "value", type: "date" },
      { name: "on", kind: "value", type: "boolean" },
    ];
    const rendered = renderNative(
      native(
        "SELECT v FROM m WHERE host = {{host}} AND v > {{least}} AND n = {{big}} AND time >= {{since}} AND (b = {{on}} OR h = {{host}})",
        tags,
      ),
      {
        host: "a'b",
        least: "0.5",
        big: "9007199254740993",
        since: "2026-03-01T10:00:00Z",
        on: "true",
      },
      influxql,
      options,
    );
    expect(rendered.text).toBe(
      "SELECT v FROM m WHERE host = $1 AND v > $2 AND n = $3 AND time >= $4 AND (b = $5 OR h = $1)",
    );
    expect(rendered.params).toEqual([
      "a'b",
      0.5,
      "9007199254740993",
      "2026-03-01T10:00:00.000Z",
      true,
    ]);
    expect(rendered.kinds).toEqual(["text", "number", "exact", "instant", "boolean"]);
  });

  it("refuses a number InfluxQL cannot hold, a time InfluxDB cannot, and field filters", () => {
    const number: TemplateTag[] = [{ name: "n", kind: "value", type: "number" }];
    const sent = (n: string) =>
      renderNative(native("SELECT v FROM m WHERE n = {{n}}", number), { n }, influxql, options);
    // The endpoint takes unsigned 64-bit whole numbers too, sent as their digits.
    for (const n of ["9223372036854775808", "18446744073709551615", "-9223372036854775808"]) {
      expect(sent(n).params).toEqual([n]);
    }
    for (const n of ["18446744073709551616", "-9223372036854775809"]) {
      expect(errorOf(() => sent(n))).toMatch(
        new RegExp(`InfluxQL cannot hold the number ${n} exactly`),
      );
    }
    expect(
      errorOf(() =>
        renderNative(
          native("SELECT v FROM m WHERE n = {{n}}", number),
          { n: "0.1000000000000000055511151231257827" },
          influxql,
          options,
        ),
      ),
    ).toMatch(/InfluxQL cannot hold the number/);
    const date: TemplateTag[] = [{ name: "d", kind: "value", type: "date" }];
    expect(
      errorOf(() =>
        renderNative(
          native("SELECT v FROM m WHERE time > {{d}}", date),
          { d: "2300-01-01T00:00:00Z" },
          influxql,
          options,
        ),
      ),
    ).toMatch(/from 1677-09-21 to 2262-04-11/);
    const filter: TemplateTag[] = [
      {
        name: "f",
        kind: "field-filter",
        type: "text",
        field: { schema: null, table: "m", column: "host" },
      },
    ];
    expect(
      errorOf(() =>
        renderNative(native("SELECT v FROM m WHERE {{f}}", filter), { f: "a" }, influxql, options),
      ),
    ).toBe("invalid-query: f is a field filter, which InfluxQL does not take. Make it a value.");
  });

  it("quotes names with backslashes", () => {
    expect(influxql.target.quoteIdentifier('a"b\\c')).toBe('"a\\"b\\\\c"');
  });

  it("is not InfluxDB's SQL, which a dialect writes", () => {
    expect(sqlLanguage(influxdb)).toMatchObject({
      id: "sql",
      displayName: "SQL",
      dialect: influxdb,
    });
    expect(influxql.dialect).toBeUndefined();
  });
});

/**
 * The same filters on a real server, around the last nanosecond of a day
 * in New York: every row a range holds is counted, whatever its
 * nanoseconds below the millisecond.
 */
describe("InfluxDB `time` on a server", { meta: { engine: "influxdb" } }, () => {
  let engine: Engine | null = null;
  let lacking = "No InfluxDB server.";
  beforeAll(async () => {
    const opened = await openInfluxdb();
    if (isLacking(opened)) lacking = opened.lacking;
    else engine = opened;
    await engine?.create(
      "cpu",
      [
        ["time", "Timestamp(ns)"],
        ["host", "Dictionary(Int32, Utf8)"],
        ["usage", "Float64"],
      ],
      [
        // The last nanosecond of February 28th in New York, and one in its last millisecond.
        ["1772341199999999999", "a", 1],
        ["1772341199999000001", "b", 2],
        // The first nanosecond of March 1st, and one 500 nanoseconds into March 2nd.
        ["1772341200000000000", "a", 3],
        ["1772427600000000500", "b", 4],
      ],
    );
  });
  afterAll(async () => {
    await engine?.close();
  });

  const count = async (query: StructuredQuery): Promise<unknown[][]> => {
    if (engine === null) return [];
    const resolved = resolve(query, metadata);
    const { request, decoding } = compile(resolved, engine.dialect, {
      reportTimeZone: NY,
      weekStart: 0,
    });
    return run(engine, request, decoding, { reportTimeZone: NY, sourceTimeZone: "UTC" });
  };
  const countWhere = (filters: Expr[]) =>
    count(cpuQuery({ filters, aggregations: [{ name: "count", expr: call("count", []) }] }));

  it("counts the last nanosecond of a day in that day", async (context) => {
    if (engine === null) context.skip(lacking);
    expect(await countWhere([call("=", [col("time"), lit("2026-02-28", "date")])])).toEqual([[2]]);
    expect(await countWhere([call("=", [col("time"), lit("2026-03-01", "date")])])).toEqual([[1]]);
    expect(
      await countWhere([
        call("time-range", [col("time"), lit("2026-03-01", "date"), lit("2026-03-03", "date")]),
      ]),
    ).toEqual([[2]]);
  });

  it("counts by month, and the rows behind a clicked month are the month's", async (context) => {
    if (engine === null) context.skip(lacking);
    expect(await count(byMonth)).toEqual([
      [Date.parse("2026-02-01T05:00:00Z"), 2],
      [Date.parse("2026-03-01T05:00:00Z"), 2],
    ]);
    // The drill has no sort: its rows come in no particular order.
    const march = await count(clickedMonth(Date.parse("2026-03-01T05:00:00Z")));
    expect(march.map((row) => row[1]).sort()).toEqual(["a", "b"]);
  });

  it("says what to do where the filters on time leave no time, which InfluxDB refuses", async (context) => {
    if (engine === null) context.skip(lacking);
    const refusal = await countWhere([
      call(">=", [col("time"), lit("2026-03-02", "date")]),
      call("<", [col("time"), lit("2026-03-01", "date")]),
    ]).then(
      () => "no error",
      (error: unknown) => influxdb.mapError(error).message,
    );
    expect(refusal).toMatch(/filters on time leave no time at all/);
  });

  it("selects every row a shown time stands for, and none it does not", async (context) => {
    if (engine === null) context.skip(lacking);
    const shown = lit("2026-03-01T04:59:59.999Z", "datetime");
    const at = (operator: string) => countWhere([call(operator, [col("time"), shown])]);
    expect(await at("=")).toEqual([[2]]);
    expect(await at("<=")).toEqual([[2]]);
    expect(await at("<")).toEqual([[0]]);
    expect(await at(">")).toEqual([[2]]);
    expect(await at(">=")).toEqual([[4]]);
    const times = await count(cpuQuery({ fields: [col("time")] }));
    expect(times.sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [Date.parse("2026-03-01T04:59:59.999Z")],
      [Date.parse("2026-03-01T04:59:59.999Z")],
      [Date.parse("2026-03-01T05:00:00.000Z")],
      [Date.parse("2026-03-02T05:00:00.000Z")],
    ]);
  });
});

/**
 * The first and last two milliseconds InfluxDB stores: from the first
 * nanosecond a timestamp holds (1677-09-21T00:12:43.145224192, in a
 * millisecond that starts before it) to the last one it takes on write
 * (2262-04-11T23:39:59.999999999). Each thing the dialect writes on them
 * gives core's answer, past either end too: no operation on a time wraps.
 * InfluxDB's zone data holds each zone's rules through 2099, so from 2100
 * on a time is not read on a zone's clock but UTC's: what is read there is
 * missing, as on MariaDB past its range.
 */
describe("InfluxDB `time` at the ends of what it stores", { meta: { engine: "influxdb" } }, () => {
  const STORED = [
    "-9223372036854775808",
    "-9223372036854000001",
    "-9223372036854000000",
    "-9223372036853000001",
    "9223371599998000000",
    "9223371599998999999",
    "9223371599999000000",
    "9223371599999999999",
  ];
  /** Each stored time's millisecond, toward the past. */
  const SHOWN = STORED.map((digits) => {
    const ns = BigInt(digits);
    const ms = ns / 1_000_000n;
    return Number(ns % 1_000_000n < 0n ? ms - 1n : ms);
  });
  const EDGES: RelationInfo = {
    schema: null,
    name: "edges",
    displayName: "Edges",
    columns: [column("id", "integer", "Int64"), column("time", "datetime", "Timestamp(ns)")],
  };
  const edgeMetadata = metadataFrom([EDGES]);
  /** UTC, a zone west of it, and the one furthest east. */
  const ZONES = ["UTC", NY, "Pacific/Kiritimati"];
  /** The first instant InfluxDB reads on no zone's clock but UTC's. */
  const ZONES_END = Date.UTC(2100, 0, 1);
  /** Whether a time is read on `zone`'s clock: minutes are spans, not read on a clock. */
  const onClock = (zone: string, at: number, unit: TimeUnit) =>
    zone === "UTC" || unit === "minute" || at < ZONES_END;
  const byId = { orderBy: [{ by: col("id"), direction: "asc" as const }] };

  let engine: Engine | null = null;
  let lacking = "No InfluxDB server.";
  beforeAll(async () => {
    const opened = await openInfluxdb();
    if (isLacking(opened)) lacking = opened.lacking;
    else engine = opened;
    await engine?.create(
      "edges",
      [
        ["id", "Int64"],
        ["time", "Timestamp(ns)"],
      ],
      STORED.map((ns, index) => [index + 1, ns]),
    );
  });
  afterAll(async () => {
    await engine?.close();
  });

  /** A stage's rows on `zone`'s clock, numbers and instants as numbers. */
  const rows = async (
    stage: StructuredQuery["stages"][number],
    zone: string,
  ): Promise<(number | null)[][]> => {
    if (engine === null) return [];
    const resolved = resolve(
      {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema: null, table: "edges" },
        stages: [stage],
      },
      edgeMetadata,
    );
    expect(resolved.diagnostics).toEqual([]);
    const { request, decoding } = compile(resolved, engine.dialect, {
      reportTimeZone: zone,
      weekStart: 0,
    });
    const found = await run(engine, request, decoding, {
      reportTimeZone: zone,
      sourceTimeZone: "UTC",
    });
    return found.map((row) => row.map((value) => (value === null ? null : Number(value))));
  };
  const custom = (exprs: [string, Expr][]) => ({
    ...byId,
    fields: [col("id"), ...exprs.map(([name]) => ({ type: "custom" as const, name }))],
    custom: exprs.map(([name, expr]) => ({ name, expr })),
  });

  it("reads each time at its millisecond and puts it in core's bucket of every unit", async (context) => {
    if (engine === null) context.skip(lacking);
    for (const zone of ZONES) {
      const buckets = TIME_UNITS.map((unit): [string, Expr] => [
        unit,
        call("time-bucket", [col("time")], { unit }),
      ]);
      expect({ zone, rows: await rows(custom([["time", col("time")], ...buckets]), zone) }).toEqual(
        {
          zone,
          rows: SHOWN.map((at, index) => [
            index + 1,
            at,
            ...TIME_UNITS.map((unit) =>
              onClock(zone, at, unit) ? startOf(at, unit, zone, 0) : null,
            ),
          ]),
        },
      );
    }
  });

  it("moves each time past either end as core moves it", async (context) => {
    if (engine === null) context.skip(lacking);
    const moves = TIME_UNITS.flatMap((unit) => [-1, 1].map((amount) => ({ unit, amount })));
    for (const zone of ZONES) {
      const exprs = moves.map(({ unit, amount }, index): [string, Expr] => [
        `m${index}`,
        call("time-add", [col("time"), lit(amount)], { unit }),
      ]);
      expect({ zone, rows: await rows(custom(exprs), zone) }).toEqual({
        zone,
        rows: SHOWN.map((at, index) => [
          index + 1,
          // An hour is sixty minutes, moved on no clock.
          ...moves.map(({ unit, amount }) =>
            onClock(zone, at, unit === "hour" ? "minute" : unit)
              ? addUnits(at, amount, unit, zone)
              : null,
          ),
        ]),
      });
    }
  });

  it("compares each time as the millisecond it shows with a constant, past either end too", async (context) => {
    if (engine === null) context.skip(lacking);
    const count = async (filter: Expr, zone: string) =>
      (
        await rows(
          { filters: [filter], aggregations: [{ name: "n", expr: call("count", []) }] },
          zone,
        )
      )[0]?.[0];
    const constants = [
      ...new Set(SHOWN.flatMap((at) => [at - 1, at, at + 1])),
      Date.parse("1600-01-01T00:00:00Z"),
      Date.parse("2300-01-01T00:00:00Z"),
    ];
    const holds: Record<string, (at: number, constant: number) => boolean> = {
      "=": (at, constant) => at === constant,
      "<": (at, constant) => at < constant,
      "<=": (at, constant) => at <= constant,
      ">": (at, constant) => at > constant,
      ">=": (at, constant) => at >= constant,
    };
    const found: string[] = [];
    const expected: string[] = [];
    for (const constant of constants) {
      const shown = lit(new Date(constant).toISOString(), "datetime");
      for (const [operator, test] of Object.entries(holds)) {
        const n = await count(call(operator, [col("time"), shown]), "UTC");
        found.push(`${operator} ${new Date(constant).toISOString()}: ${n}`);
        expected.push(
          `${operator} ${new Date(constant).toISOString()}: ${SHOWN.filter((at) => test(at, constant)).length}`,
        );
      }
    }
    // A time moved past either end, compared with a constant there, which is bound as a time.
    for (const amount of [-1, 1]) {
      const moved = call("time-add", [col("time"), lit(amount)], { unit: "year" });
      const targets = SHOWN.map((at) => addUnits(at, amount, "year", "UTC"));
      for (const constant of new Set(targets.flatMap((at) => [at - 1, at, at + 1]))) {
        const shown = lit(new Date(constant).toISOString(), "datetime");
        for (const [operator, test] of Object.entries(holds)) {
          const label = `moved ${amount} year ${operator} ${new Date(constant).toISOString()}`;
          found.push(`${label}: ${await count(call(operator, [moved, shown]), "UTC")}`);
          expected.push(`${label}: ${targets.filter((at) => test(at, constant)).length}`);
        }
      }
    }
    // A bucket compared with its start, as a click on it filters, east and west of UTC.
    for (const zone of ZONES) {
      for (const unit of TIME_UNITS) {
        for (const start of new Set(SHOWN.map((at) => startOf(at, unit, zone, 0)))) {
          const bucket = call("time-bucket", [col("time")], { unit });
          const n = await count(
            call("=", [bucket, lit(new Date(start).toISOString(), "datetime")]),
            zone,
          );
          const label = `${zone} ${unit} ${new Date(start).toISOString()}`;
          found.push(`${label}: ${n}`);
          expected.push(
            `${label}: ${SHOWN.filter((at) => onClock(zone, at, unit) && startOf(at, unit, zone, 0) === start).length}`,
          );
        }
      }
    }
    expect(found).toEqual(expected);
  });
});

/**
 * Text an administrator marked as a time, read at the instant it names for
 * every text of the grammar: its years 1 to 9999, the 1680s and 1690s
 * among them, and an offset that carries a time past year 1 or 9999. On a
 * zone's clock, a reading is read as on every other (the zone's range,
 * which ends in 2100, applying).
 */
describe("InfluxDB text read as a time", { meta: { engine: "influxdb" } }, () => {
  const TEXTS = [
    "1680-06-15T00:00:00Z",
    "1685-01-01",
    "1687-12-31T23:59:59.999",
    "1690-01-01T00:00:00+05:00",
    "1697-07-04 12:00",
    "0001-01-01T00:00:00",
    "0001-01-01T00:30:00+01:00",
    "0001-01-01T00:00:00-14:00",
    "9999-12-31T23:59:59.999",
    "9999-12-31T23:00:00-05:00",
    "9999-12-31T13:00:00+14:00",
    "2099-12-31T18:59:59.999",
    "2099-12-31T19:00:00",
    "not a time",
  ];
  const TEXT_TABLE: RelationInfo = {
    schema: null,
    name: "texts",
    displayName: "Texts",
    columns: [
      column("id", "integer", "Int64"),
      { ...column("at", "datetime", "Utf8"), temporalStorage: "iso-text" },
    ],
  };
  let engine: Engine | null = null;
  let lacking = "No InfluxDB server.";
  beforeAll(async () => {
    const opened = await openInfluxdb();
    if (isLacking(opened)) lacking = opened.lacking;
    else engine = opened;
    await engine?.create(
      "texts",
      [
        ["id", "Int64"],
        ["at", "Utf8"],
        ["time", "Timestamp(ns)"],
      ],
      // A time each: InfluxDB keeps one row for each series and time.
      TEXTS.map((text, index) => [index + 1, text, String(index + 1)]),
    );
  });
  afterAll(async () => {
    await engine?.close();
  });

  it("reads each text at core's instant, in UTC and on a zone's clock", async (context) => {
    const server = engine;
    if (server === null) return context.skip(lacking);
    for (const zone of ["UTC", NY]) {
      const resolved = resolve(
        {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: null, table: "texts" },
          stages: [
            {
              fields: [col("id"), col("at")],
              orderBy: [{ by: col("id"), direction: "asc" }],
            },
          ],
        },
        metadataFrom([TEXT_TABLE]),
      );
      const { request, decoding } = compile(resolved, server.dialect, {
        reportTimeZone: "UTC",
        sourceTimeZone: zone,
        weekStart: 0,
      });
      const rows = await run(server, request, decoding, {
        reportTimeZone: "UTC",
        sourceTimeZone: zone,
      });
      // A reading without an offset on New York's clock is read only before 2100.
      const expected = TEXTS.map((text, index) => {
        const at = parseIsoText(text, zone);
        const zoned = /([Zz]|[+-]\d\d:?\d\d)$/.test(text);
        const read = at !== null && (zone === "UTC" || zoned || at < Date.UTC(2100, 0, 1));
        return [index + 1, read ? at : null];
      });
      expect({
        zone,
        rows: rows.map((row) => row.map((v) => (v === null ? null : Number(v)))),
      }).toEqual({
        zone,
        rows: expected,
      });
    }
  });
});

/**
 * Case on InfluxDB, against the shared tables (`case.ts`) the other engines
 * are held to (R6): one character to one, whatever follows it, and nothing
 * a stored text holds standing in for anything. Letters whose case arrived
 * after the Unicode version of InfluxDB's tables are left out, as for the
 * other engines (`text.test.ts`).
 */
describe("InfluxDB case and matching that ignores case", { meta: { engine: "influxdb" } }, () => {
  const RECENT = /[ᲉᲊⰯⱟꟀ-ꟿ\u{16ea0}-\u{16edf}]/u;
  const tableMap = (table: { from: string; to: string }) => {
    const to = [...table.to];
    return new Map([...table.from].map((char, index) => [char, to[index] as string]));
  };
  const UPPER = tableMap(upperTable());
  const LOWER = tableMap(lowerTable());
  const FOLD = tableMap(foldTable());
  const mapped = (text: string, map: Map<string, string>) =>
    [...text].map((char) => map.get(char) ?? char).join("");
  const LETTERS = [
    ...new Set([UPPER, LOWER, FOLD].flatMap((map) => [...map.keys(), ...map.values()])),
  ].filter((char) => !RECENT.test(char));
  /** Letters whose full uppercase is several: `ß`, Greek with a subscript iota, ligatures. */
  const HELD = LETTERS.filter((char) => [...char.toUpperCase()].length > 1);
  const MARKS = [
    ...Array.from({ length: 0x70 }, (_, index) => String.fromCodePoint(0x300 + index)),
    "҃",
    "⃐",
  ];
  /** Characters the writers use or a pattern gives a meaning to, and noncharacters. */
  const OTHERS = [
    "﷐",
    "﷐0",
    "﷐1",
    "﷐̀",
    "﷑",
    "﷯",
    "￿",
    "0",
    "1",
    ..."[]\\^$.*+?(){}|-&~# %_'\"",
    "\u{10400}",
    "\u{10428}",
    "\u{1e900}",
    "\u{1e922}",
    "Σ",
    "σ",
    "ς",
    "ß",
    "ẞ",
    "İ",
    "ı",
    "K",
  ];
  const WORDS: RelationInfo = {
    schema: null,
    name: "words",
    displayName: "Words",
    columns: [
      column("id", "integer", "Int64"),
      column("t", "string", "Utf8"),
      column("n", "string", "Utf8"),
    ],
  };
  const ROWS = (() => {
    const random = mulberry32(0x5eed);
    const token = () =>
      (random() < 0.7 ? pick(random, random() < 0.3 ? HELD : LETTERS) : pick(random, OTHERS)) +
      (random() < 0.5 ? pick(random, MARKS) : "") +
      (random() < 0.2 ? pick(random, MARKS) : "");
    /** `text` with each character's case changed one way or another, or left. */
    const recased = (text: string) =>
      [...text]
        .map(
          (char) => pick(random, [char, UPPER.get(char), LOWER.get(char), FOLD.get(char)]) ?? char,
        )
        .join("");
    // The review's cases: `ß́` uppercased, `σ́` found in `ς́`, and the
    // stand-in `upper` uses, stored, staying as it is.
    const rows: [string, string][] = [
      ["ß\u0301", "ẞ\u0301"],
      ["ς\u0301", "σ\u0301"],
      ["\ufdd0\u0300", "\ufdd0\u0300"],
      ["ﬀ\u0301", "ﬀ"],
    ];
    // Each letter followed by a mark, against its own text in another case.
    for (const letter of LETTERS) {
      const text = letter + pick(random, MARKS);
      rows.push([text, recased(text)]);
    }
    for (let index = 0; index < 3000; index++) {
      const text = Array.from({ length: between(random, 1, 6) }, token).join("");
      const chars = [...text];
      const from = between(random, 0, chars.length);
      const part = chars.slice(from, between(random, from, chars.length)).join("");
      rows.push([text, random() < 0.8 ? recased(part) : token()]);
    }
    return rows;
  })();

  let engine: Engine | null = null;
  let lacking = "No InfluxDB server.";
  beforeAll(async () => {
    const opened = await openInfluxdb();
    if (isLacking(opened)) lacking = opened.lacking;
    else engine = opened;
    await engine?.create(
      "words",
      [
        ["id", "Int64"],
        ["t", "Utf8"],
        ["n", "Utf8"],
      ],
      ROWS.map(([text, needle], index) => [index + 1, text, needle]),
    );
  });
  afterAll(async () => {
    await engine?.close();
  });

  it("maps case one character to one and matches without case by simple folding, whatever follows a letter", async (context) => {
    const server = engine;
    if (server === null) return context.skip(lacking);
    const exprs: [string, Expr][] = [
      ["upper", call("upper", [col("t")])],
      ["lower", call("lower", [col("t")])],
      ["contains", call("contains", [col("t"), col("n")])],
      ["starts", call("starts-with", [col("t"), col("n")])],
      ["ends", call("ends-with", [col("t"), col("n")])],
    ];
    const resolved = resolve(
      {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema: null, table: "words" },
        stages: [
          {
            custom: exprs.map(([name, expr]) => ({ name, expr })),
            fields: [col("id"), ...exprs.map(([name]) => ({ type: "custom" as const, name }))],
            orderBy: [{ by: col("id"), direction: "asc" }],
          },
        ],
      },
      metadataFrom([WORDS]),
    );
    expect(resolved.diagnostics).toEqual([]);
    const settings = { reportTimeZone: "UTC", weekStart: 0 as const };
    const { request, decoding } = compile(resolved, server.dialect, settings);
    const rows = await run(server, request, decoding, { ...settings, sourceTimeZone: "UTC" });
    const differ = rows.flatMap((row, index) => {
      const [text, needle] = ROWS[index] as [string, string];
      const folded = [mapped(text, FOLD), mapped(needle, FOLD)] as const;
      const want = [
        Number(row[0]),
        mapped(text, UPPER),
        mapped(text, LOWER),
        folded[0].includes(folded[1]),
        folded[0].startsWith(folded[1]),
        folded[0].endsWith(folded[1]),
      ];
      return JSON.stringify(row) === JSON.stringify(want)
        ? []
        : [{ text, needle, got: row.slice(1), want: want.slice(1) }];
    });
    expect({ rows: rows.length, differ: differ.slice(0, 10) }).toEqual({
      rows: ROWS.length,
      differ: [],
    });
  });
});

/**
 * InfluxQL's regular expressions on a server, at every position its
 * grammar lets one begin (an operand, a measurement's name): with `{{`
 * inside the expression, which is the language's own text, and a tag
 * outside it, the statement Novi sends answers as the same statement
 * written by hand with the value in place. Positions the server itself
 * refuses are refused alike.
 */
describe("InfluxQL's regular expressions on a server", { meta: { engine: "influxdb" } }, () => {
  let engine: Engine | null = null;
  let lacking = "No InfluxDB server.";
  let cpu = "";
  beforeAll(async () => {
    const opened = await openInfluxdb();
    if (isLacking(opened)) lacking = opened.lacking;
    else engine = opened;
    await engine?.create(
      "cpu",
      [
        ["host", "Dictionary(Int32, Utf8)"],
        ["usage", "Float64"],
        ["time", "Timestamp(ns)"],
      ],
      [
        ["a", 1.5, "1772323200000000000"],
        ["b", 2.5, "1772326800000000000"],
        ["a", 4, "1772330400000000000"],
      ],
    );
    cpu = engine?.dialect.quoteIdentifier("cpu") ?? "";
  });
  afterAll(async () => {
    await engine?.close();
  });

  /** `$CPU` is the table's name as stored; `{{v}}` is inside every pattern and `{{h}}` outside. */
  const POSITIONS = [
    "SELECT /^[{{v}}u]sage$/ FROM $CPU WHERE host = {{h}}",
    "SELECT usage, /^[{{v}}u]sage$/ FROM $CPU WHERE host = {{h}}",
    "SELECT count(/^[{{v}}u]sage$/) FROM $CPU WHERE host = {{h}}",
    "SELECT max( /^[{{v}}u]sage$/ ) FROM $CPU WHERE host = {{h}}",
    "SELECT usage FROM /[{{v}}c]pu$/ WHERE host = {{h}}",
    "SELECT usage FROM $CPU, /[{{v}}c]pu$/ WHERE host = {{h}}",
    'SELECT usage FROM "novi_test"."autogen"./[{{v}}c]pu$/ WHERE host = {{h}}',
    "SELECT count(usage) FROM $CPU WHERE host = {{h}} GROUP BY /^[{{v}}h]ost$/",
    "SELECT count(usage) FROM $CPU WHERE host = {{h}} AND time > 0 GROUP BY time(1h), /^[{{v}}h]ost$/",
    "SELECT usage FROM $CPU WHERE host =~ /^[{{v}}a]$/ AND host = {{h}}",
    "SELECT usage FROM $CPU WHERE host !~/^[{{v}}z]$/ AND host = {{h}}",
    "SELECT usage FROM $CPU WHERE (host =~ /[{{v}}a]/) AND host = {{h}}",
    "SELECT usage FROM $CPU WHERE host = {{h}} OR host =~ /^[{{v}}b]$/",
    "SELECT usage FROM $CPU WHERE host = {{h}} AND /[{{v}}a]/",
    "SELECT usage FROM $CPU WHERE host = {{h}} AND host = /[{{v}}a]/",
    "SELECT usage FROM $CPU WHERE host = {{h}} AND host <> /[{{v}}a]/",
    "SELECT usage + /[{{v}}a]/ FROM $CPU WHERE host = {{h}}",
    "SHOW MEASUREMENTS WITH MEASUREMENT =~ /[{{v}}c]pu$/ WHERE host = {{h}}",
    "SHOW TAG VALUES FROM $CPU WITH KEY =~ /^[{{v}}h]ost$/ WHERE host = {{h}}",
    "SHOW TAG KEYS FROM /[{{v}}c]pu$/ WHERE host = {{h}}",
    "SHOW SERIES FROM /[{{v}}c]pu$/ WHERE host = {{h}}",
    "SHOW FIELD KEYS FROM /[{{v}}c]pu$/",
    // Division, after an operand: the tags after it are tags.
    "SELECT usage / {{d}} FROM $CPU WHERE host = {{h}}",
    "SELECT count(usage) / {{d}} FROM $CPU WHERE host = {{h}}",
  ];
  const TAGS: TemplateTag[] = [
    { name: "h", kind: "value", type: "text" },
    { name: "d", kind: "value", type: "number" },
  ];
  // Not a whole number: InfluxQL reads a whole number sent as a value as unsigned.
  const VALUES = { h: "a", d: 2.5 };

  it("reads each as the language's text, and runs as written by hand", async (context) => {
    const server = engine;
    const native = server?.native;
    if (native === undefined) return context.skip(lacking);
    const answer = (text: string, params: readonly SqlParam[]) =>
      native("influxql", text, params).then(
        (body) => body,
        // The server's refusal, but where in the text it stopped, which a parameter moves.
        (error: unknown) =>
          `refused: ${String(error)
            .replace(/ at pos \d+/g, "")
            .slice(0, 300)}`,
      );
    const results = [];
    for (const position of POSITIONS) {
      const text = position.replaceAll("$CPU", cpu);
      const names = templateTags(text, influxql.syntax).names;
      const tags = TAGS.filter((tag) => names.includes(tag.name));
      const rendered = renderNative(
        {
          type: "native",
          version: 1,
          datasourceId: DATASOURCE,
          language: "influxql",
          text,
          tags,
        },
        VALUES,
        influxql,
        { reportTimeZone: "UTC", weekStart: 1, now: Date.parse("2026-03-10T15:00:00Z") },
      );
      const byHand = text.replaceAll("{{h}}", "'a'").replaceAll("{{d}}", "2.5");
      results.push({
        position,
        names,
        sent: await answer(rendered.text, rendered.params),
        byHand: await answer(byHand, []),
      });
    }
    for (const { position, names, sent, byHand } of results) {
      expect({ position, names, sent }).toEqual({
        position,
        // The tags outside the patterns, in the order they stand.
        names: ["h", "d"]
          .filter((name) => position.includes(`{{${name}}}`))
          .sort((a, b) => position.indexOf(`{{${a}}}`) - position.indexOf(`{{${b}}}`)),
        sent: byHand,
      });
    }
    // Most positions answer; InfluxDB 3 itself refuses a pattern as a
    // condition or beside `=`, `<>`, or `+`, and `SHOW SERIES`.
    expect(results.filter((each) => !each.sent.startsWith("refused")).length).toBe(19);
  });
});

/**
 * A filter on one hour where a clock change sends readings back across
 * its edge, on a server that reads at most two of a table's files in one
 * query (`influxdbFiles`), as InfluxDB 3 Core does by default for about
 * three days of a table: the hour is read from its own file, so the advice
 * a person reads when a question reaches too many files (filter it to a
 * shorter time) works for it.
 */
describe("InfluxDB's files and a filter on a bucket at a clock change", {
  meta: { engine: "influxdb" },
}, () => {
  let engine: Engine | null = null;
  let lacking = "No InfluxDB server.";
  const CHATHAM = "Pacific/Chatham";
  /** One row in the hour that starts 2026-04-05T02:00 in Chatham (12:15 UTC on the 4th), and one on each of five other days. */
  const TIMES = [
    "2026-04-04T12:30:00Z",
    "2026-03-01T00:00:00Z",
    "2026-03-05T00:00:00Z",
    "2026-03-10T00:00:00Z",
    "2026-03-15T00:00:00Z",
    "2026-03-20T00:00:00Z",
  ];
  const CPU_ROWS: RelationInfo = {
    schema: null,
    name: "cpu",
    displayName: "Cpu",
    columns: [column("time", "datetime", "Timestamp(ns)"), column("usage", "float", "Float64")],
  };

  beforeAll(async () => {
    const files = inject("influxdbFiles");
    const { url, token } = files;
    if (url === null || token === null) {
      lacking = files.reason ?? lacking;
      return;
    }
    const opened = await openInfluxdb({ url, token });
    if (isLacking(opened)) lacking = opened.lacking;
    else engine = opened;
    await engine?.create(
      "cpu",
      [
        ["time", "Timestamp(ns)"],
        ["usage", "Float64"],
      ],
      TIMES.map((at, index) => [String(BigInt(Date.parse(at)) * 1_000_000n), index]),
    );
    // Until every row is in a file of its own, which a query then reads.
    for (let waited = 0; waited < 30_000; waited += 200) {
      const rows = await engine?.raw("SELECT count(*) AS n FROM system.parquet_files", []);
      if (Number(rows?.[0]?.[0]) >= TIMES.length) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }, 120_000);
  afterAll(async () => {
    await engine?.close();
  });

  const count = async (filters: Expr[]) => {
    const current = engine as Engine;
    const resolved = resolve(
      {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema: null, table: "cpu" },
        stages: [{ filters, aggregations: [{ name: "n", expr: call("count", []) }] }],
      },
      metadataFrom([CPU_ROWS]),
    );
    const settings = { reportTimeZone: CHATHAM, weekStart: 0 as const };
    const { request, decoding } = compile(resolved, current.dialect, settings);
    return run(current, request, decoding, { ...settings, sourceTimeZone: "UTC" }).then(
      (rows) => rows[0]?.[0],
      (error: unknown) => (/exceeding the file limit/.test(String(error)) ? "file limit" : error),
    );
  };

  it("reads the hour from its own file, where all of the table is refused", async (context) => {
    if (engine === null) return context.skip(lacking);
    expect(await count([])).toBe("file limit");
    const hour = call("time-bucket", [col("time")], { unit: "hour" });
    expect(await count([call("=", [hour, lit("2026-04-04T12:15:00Z", "datetime")])])).toBe(1);
    const day = call("time-bucket", [col("time")], { unit: "day" });
    expect(await count([call("=", [day, lit("2026-04-04T10:15:00Z", "datetime")])])).toBe(1);
  });
});

forEachEngine(
  ({ engines, it }) => {
    describe("nested arrays", () => {
      it("answer as the engine answers the text as written, never read as an optional clause", async () => {
        for (const engine of engines) await expectNested(engine, ["literal", "brackets", "one"]);
      });
    });
  },
  { of: [INFLUXDB] },
);
