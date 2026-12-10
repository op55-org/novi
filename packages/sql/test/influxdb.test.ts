import {
  type ColumnInfo,
  call,
  col,
  type Expr,
  isNoviError,
  lit,
  metadataFrom,
  type NativeQuery,
  type RelationInfo,
  type StructuredQuery,
  type TemplateTag,
} from "@novi/core";
import { drills, lex, resolve, templateTags } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  compile,
  influxdb,
  influxql,
  param,
  render,
  renderNative,
  sql,
  sqlLanguage,
} from "../src/index.ts";
import { type Engine, openInfluxdb, run } from "./engines.ts";
import { DATASOURCE } from "./fixtures.ts";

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
/** The `n`th parameter, as the dialect binds a time. */
const time = (n: number) => `CAST($${n} AS TIMESTAMP)`;
/** A range on `time` as stored, from the first parameter to before the second. */
const RANGE = `((t0."time" >= ${time(1)}) AND (t0."time" < ${time(2)}))`;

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

describe("InfluxDB statements", () => {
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
    expect(request.params).toEqual(["a'); DROP TABLE cpu; --", "10.5", "2026-01-15T10:00:00.000"]);
    expect(request.text).toContain(time(3));
  });

  it("give a missing value a type, and refuse an exact number past 38 digits", () => {
    const missing = render(sql`${param(null, "instant")}`, influxdb);
    expect(missing.text).toBe(time(1));
    expect(missing.params).toEqual([null]);
    expect(() => render(sql`${param("1".repeat(39), "exact")}`, influxdb)).toThrow(/38 digits/);
  });

  it("refuse an instant InfluxDB cannot hold", () => {
    expect(() =>
      compiled(rowsWhere([call(">=", [col("time"), lit("2300-01-01T00:00:00Z", "datetime")])])),
    ).toThrow(/1677-09-21 to 2262-04-11/);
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
    expect(request.params).toEqual(["2026-03-01T05:00:00.000", "2026-04-01T04:00:00.000"]);
  });

  it("filter a day as a range on `time` as stored, the clock change included", () => {
    const { request } = compiled(rowsWhere([call("=", [col("time"), lit("2026-03-08", "date")])]));
    expect(where(request.text)).toBe(RANGE);
    // New York's March 8th has 23 hours.
    expect(request.params).toEqual(["2026-03-08T05:00:00.000", "2026-03-09T04:00:00.000"]);
  });

  it("filter the rows behind a clicked month bar as a range on `time` as stored", () => {
    const { request } = compiled(clickedMonth(Date.parse("2026-03-01T05:00:00Z")));
    expect(where(request.text)).toBe(RANGE);
    expect(request.params).toEqual(["2026-03-01T05:00:00.000", "2026-04-01T04:00:00.000"]);
  });

  it("compare a shown time with the millisecond it stands for", () => {
    const shown = lit("2026-03-01T04:59:59.999Z", "datetime");
    const at = (operator: string) =>
      compiled(rowsWhere([call(operator, [col("time"), shown])])).request;
    expect(where(at("=").text)).toBe(`(t0."time" >= ${time(1)} AND t0."time" < ${time(2)})`);
    expect(at("=").params).toEqual(["2026-03-01T04:59:59.999", "2026-03-01T05:00:00.000"]);
    expect(where(at("<=").text)).toBe(`(t0."time" < ${time(1)})`);
    expect(at("<=").params).toEqual(["2026-03-01T05:00:00.000"]);
    expect(where(at(">").text)).toBe(`(t0."time" >= ${time(1)})`);
    expect(at(">").params).toEqual(["2026-03-01T05:00:00.000"]);
    expect(where(at(">=").text)).toBe(`(t0."time" >= ${time(1)})`);
    expect(at(">=").params).toEqual(["2026-03-01T04:59:59.999"]);
  });

  it("read and group `time` at the millisecond it is shown at", () => {
    const { request } = compiled(cpuQuery({ fields: [col("time")] }));
    expect(request.text).toContain(`date_trunc('millisecond', t0."time")`);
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
describe("InfluxQL", () => {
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
    expect(
      errorOf(() =>
        renderNative(
          native("SELECT v FROM m WHERE n = {{n}}", number),
          { n: "9223372036854775808" },
          influxql,
          options,
        ),
      ),
    ).toMatch(/InfluxQL cannot hold the number 9223372036854775808 exactly/);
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
    ).toBe("invalid-query: f is a field filter, which InfluxQL cannot take. Make it a value tag.");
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
describe("InfluxDB `time` on a server", () => {
  let engine: Engine | null = null;
  beforeAll(async () => {
    engine = await openInfluxdb();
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
    if (engine === null) context.skip();
    expect(await countWhere([call("=", [col("time"), lit("2026-02-28", "date")])])).toEqual([[2]]);
    expect(await countWhere([call("=", [col("time"), lit("2026-03-01", "date")])])).toEqual([[1]]);
    expect(
      await countWhere([
        call("time-range", [col("time"), lit("2026-03-01", "date"), lit("2026-03-03", "date")]),
      ]),
    ).toEqual([[2]]);
  });

  it("counts by month, and the rows behind a clicked month are the month's", async (context) => {
    if (engine === null) context.skip();
    expect(await count(byMonth)).toEqual([
      [Date.parse("2026-02-01T05:00:00Z"), 2],
      [Date.parse("2026-03-01T05:00:00Z"), 2],
    ]);
    const march = await count(clickedMonth(Date.parse("2026-03-01T05:00:00Z")));
    expect(march.map((row) => row[1])).toEqual(["a", "b"]);
  });

  it("selects every row a shown time stands for, and none it does not", async (context) => {
    if (engine === null) context.skip();
    const shown = lit("2026-03-01T04:59:59.999Z", "datetime");
    const at = (operator: string) => countWhere([call(operator, [col("time"), shown])]);
    expect(await at("=")).toEqual([[2]]);
    expect(await at("<=")).toEqual([[2]]);
    expect(await at("<")).toEqual([[0]]);
    expect(await at(">")).toEqual([[2]]);
    expect(await at(">=")).toEqual([[4]]);
    expect(await count(cpuQuery({ fields: [col("time")] }))).toEqual([
      [Date.parse("2026-03-01T04:59:59.999Z")],
      [Date.parse("2026-03-01T04:59:59.999Z")],
      [Date.parse("2026-03-01T05:00:00.000Z")],
      [Date.parse("2026-03-02T05:00:00.000Z")],
    ]);
  });
});
