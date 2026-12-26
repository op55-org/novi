import type { NativeQuery, ParameterValues, TemplateTag } from "@novi/core";
import { isNoviError, nativeQuerySchema } from "@novi/core";
import { lex, templateFromStatement, templateTags } from "@novi/query";
import { describe, expect, it } from "vitest";
import {
  mysql,
  type NativeLanguage,
  postgres,
  renderNative,
  sqlite,
  templatePlace,
} from "../src/index.ts";
import { DESCRIPTORS } from "./engines/index.ts";
import { type Engine, forEachEngine } from "./engines.ts";
import { DATASOURCE, nativeTable, relations, schemaOf } from "./fixtures.ts";
import { bindsOrRefuses } from "./harness.ts";

/** Native queries: the lexer, template tags, optional clauses, and field filters. */

const native = (text: string, tags: TemplateTag[]): NativeQuery => ({
  type: "native",
  version: 1,
  language: "sql",
  datasourceId: DATASOURCE,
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

describe("lexer", () => {
  it("finds tags outside strings, identifiers, and comments only", () => {
    const text = `select '{{a}}', "{{b}}", $x$ {{c}} $x$, E'\\' {{d}}', {{e}} -- {{f}}
      /* {{g}} /* nested {{h}} */ {{i}} */ from t [[ where x = {{j}} ]]`;
    expect(templateTags(text, postgres.syntax).names).toEqual(["e", "j"]);
    expect(
      templateTags("select '{{a}}' || \"{{b}}\" || {{c}} # {{d}}\n, `{{e}}`", mysql.syntax).names,
    ).toEqual(["c"]);
    // In MySQL `--` starts a comment only before a space; backslashes escape quotes.
    expect(templateTags("select 5--{{a}}\n, 'it\\'s {{b}}' -- {{c}}", mysql.syntax).names).toEqual([
      "a",
    ]);
    expect(templateTags("select [{{a}}], {{b}} from t", sqlite.syntax).names).toEqual(["b"]);
  });

  it("marks optional clauses and placeholders", () => {
    const { tokens } = lex("a [[ b {{x}} ]] c ? $1", postgres.syntax);
    expect(tokens.map((token) => token.kind)).toEqual([
      "text",
      "open",
      "text",
      "tag",
      "text",
      "close",
      "text",
      "placeholder",
    ]);
    expect(templateTags("select ? from t", sqlite.syntax).diagnostics[0]?.message).toBe(
      "Write a tag such as {{value}} instead of the placeholder ?.",
    );
    expect(templateTags("select :name, x::int from t", sqlite.syntax).diagnostics).toHaveLength(1);
    expect(templateTags("select x::int, '?' from t", postgres.syntax).diagnostics).toEqual([]);
    expect(templateTags("select $1 from t", postgres.syntax).diagnostics).toHaveLength(1);
  });

  // What stands before each `:name` ends a value. A language that binds one written so (`named`)
  // reads it here as anywhere, but where it says that it reads a path into the value there
  // (`paths`), and where the brackets around it are a name's quotes. The others bind none.
  const AFTER_A_VALUE = [
    { text: "(x):name" },
    { text: "'x':name" },
    { text: '"x":name' },
    { text: "[x]:name" },
    // An array's slice, a structure, and a choice, in the languages that have them.
    { text: "x[(1):name]", within: "[" },
    { text: "{'x':name}" },
    { text: "x > 1 ? 'a':name" },
  ] as const;
  it.each(
    DESCRIPTORS.flatMap(({ id, languages }) =>
      languages.map((language) => ({ id, syntax: language.syntax })),
    ),
  )("reads `:name` after a value as $id's language declares", ({ syntax }) => {
    const { named, paths } = syntax.placeholders;
    const binds = named.includes(":") && paths !== true;
    for (const { text, ...where } of AFTER_A_VALUE) {
      const quoted = "within" in where && syntax.identifiers.includes(where.within);
      const found = lex(`SELECT ${text} FROM t`, syntax).tokens.flatMap((token) =>
        token.kind === "placeholder" && token.text.startsWith(":") ? [token.text] : [],
      );
      expect(found, text).toEqual(binds && !quoted ? [":name"] : []);
    }
  });

  it("reads a variable that ends in digits as a variable, not as the number of a value", () => {
    expect(
      templateFromStatement({ text: "SELECT :year2024", params: [7] }, sqlite.syntax),
    ).toMatchObject({ text: "SELECT {{value1}}", tags: [{ type: "number", default: 7 }] });
  });

  it("reports malformed tags and clauses", () => {
    const messages = (text: string) =>
      templateTags(text, postgres.syntax).diagnostics.map((d) => d.message);
    expect(messages("select {{ 1 }}")).toEqual(["`{{` must start a tag such as {{name}}."]);
    expect(messages("[[ {{a}} [[ {{b}} ]] ]]")).toEqual([
      "Optional clauses `[[ … ]]` cannot be nested.",
      "`]]` closes no optional clause.",
    ]);
    expect(messages("[[ a {{a}} ")).toEqual(["An optional clause `[[` is not closed with `]]`."]);
    // Without a tag, brackets are the language's own text, however they stand.
    expect(messages("[[ a [[ b ]] ]]")).toEqual([]);
    expect(messages("[[ a ")).toEqual([]);
  });
});

describe("renderNative", () => {
  const tags: TemplateTag[] = [
    { name: "status", kind: "value", type: "text" },
    { name: "ids", kind: "value", type: "number", multiple: true },
    { name: "since", kind: "value", type: "date", default: "2026-01-01" },
    {
      name: "created",
      kind: "field-filter",
      type: "date-range",
      field: { schema: "public", table: "orders", column: "created_at", alias: "o" },
    },
    {
      name: "who",
      kind: "field-filter",
      type: "text",
      multiple: true,
      field: { schema: "public", table: "people", column: "name" },
    },
  ];

  it("binds values, lists, and defaults as parameters", () => {
    const query = native(
      "select * from orders o where status = {{status}} and id in ({{ids}}) and created_at >= {{since}}",
      tags,
    );
    const rendered = renderNative(query, { status: "paid", ids: [1, "2"] }, postgres, options);
    expect(rendered.text).toBe(
      "select * from orders o where status = CAST($1 AS text) and id in (CAST($2 AS bigint), CAST($3 AS bigint)) and created_at >= CAST($4 AS date)",
    );
    expect(rendered.params).toEqual(["paid", 1, 2, "2026-01-01"]);
    // What each value is travels with it, for engines whose parameters are typed.
    expect(rendered.kinds).toEqual(["text", "integer", "integer", "date"]);
  });

  it("keeps an optional clause only when its tags have values", () => {
    const query = native(
      "select * from orders o where 1 = 1 [[ and status = {{status}} ]] [[ and {{created}} ]]",
      tags,
    );
    expect(renderNative(query, {}, postgres, options)).toMatchObject({
      text: "select * from orders o where 1 = 1  ",
      params: [],
      kinds: [],
    });
    expect(renderNative(query, { status: "paid" }, postgres, options).text).toBe(
      "select * from orders o where 1 = 1  and status = CAST($1 AS text)  ",
    );
  });

  it("refuses a variable no value fits as a save does, once it has a value", () => {
    const field = { schema: "public", table: "orders", column: "created_at" };
    const when = { name: "when", type: "date-range" as const };
    const period = "2025-01-01~2025-01-31";
    const refused = (tag: TemplateTag, values: ParameterValues) =>
      errorOf(() =>
        renderNative(native("select 1 where {{when}}", [tag]), values, postgres, options),
      );
    const compared: TemplateTag = { ...when, kind: "field-filter", field, operator: "less-than" };
    expect(refused(compared, { when: period })).toBe(
      "invalid-query: When cannot compare values this way. Choose another condition.",
    );
    expect(refused({ ...compared, default: period }, {})).toMatch(/When cannot compare values/);
    // Without one it compares nothing.
    expect(renderNative(native("{{when}}", [compared]), {}, postgres, options).text).toBe("1 = 1");
    const asked: ParameterValues[] = [{}, { when: period }];
    for (const values of asked) {
      expect(refused({ ...when, kind: "value" }, values)).toBe(
        "invalid-query: When cannot take a range of dates as a value. Make it a field filter, or choose another type.",
      );
    }
  });

  it("reads a template as its language declares: no optional clauses, values only, or no tags", () => {
    const declared = (syntax: Partial<NativeLanguage["syntax"]>): NativeLanguage => ({
      id: "declared",
      displayName: "Declared",
      syntax: { ...sqlite.syntax, ...syntax },
      target: sqlite,
    });
    const query = (text: string, tags: TemplateTag[]): NativeQuery => ({
      type: "native",
      version: 1,
      datasourceId: DATASOURCE,
      language: "declared",
      text,
      tags,
    });
    const x: TemplateTag = { name: "x", kind: "value", type: "number" };
    // Without optional clauses, `[[` around a tag is the language's text, and the tag a value.
    const noClauses = declared({ optionalClauses: false, tagKinds: ["value"], identifiers: ['"'] });
    expect(renderNative(query("SELECT [[{{x}}]] AS a", [x]), { x: 2 }, noClauses, options)).toEqual(
      { text: "SELECT [[?1]] AS a", params: [2], kinds: ["integer"], marks: expect.any(Array) },
    );
    // A kind it does not take, and any tag at all where it takes none, are refused in words.
    const filter: TemplateTag = {
      name: "f",
      kind: "field-filter",
      type: "text",
      field: { schema: null, table: "orders", column: "status" },
    };
    // Refused by what it declares, though a dialect could write the condition.
    const valuesOnly = { ...declared({ tagKinds: ["value"] }), dialect: sqlite };
    expect(
      errorOf(() => renderNative(query("SELECT 1 WHERE {{f}}", [filter]), {}, valuesOnly, options)),
    ).toBe("invalid-query: f is a field filter, which Declared does not take. Make it a value.");
    const none = declared({ tagKinds: [] });
    expect(
      errorOf(() => renderNative(query("SELECT {{x}}", [x]), { x: 2 }, none, options)),
    ).toMatch(/^invalid-query: This language takes no variables/);
  });

  it("renders the engine's SQL, named or not, and refuses another language", () => {
    const text = "SELECT id FROM orders";
    // As stored before languages, naming none: read as SQL.
    const { language: _language, ...unnamed } = native(text, []);
    expect(renderNative(nativeQuerySchema.parse(unnamed), {}, sqlite, options).text).toBe(text);
    expect(renderNative({ ...native(text, []), language: "sql" }, {}, sqlite, options).text).toBe(
      text,
    );
    expect(
      errorOf(() =>
        renderNative({ ...native(text, []), language: "influxql" }, {}, sqlite, options),
      ),
    ).toBe(
      "invalid-query: This data source does not take questions written in “influxql”. Write it in one its engine takes.",
    );
  });

  it("finds a place in the statement in the text it was rendered from", () => {
    const text =
      "select * from orders o where status = {{status}} [[ and {{created}} ]] and totl > 1";
    const rendered = renderNative(native(text, tags), { status: "paid" }, postgres, options);
    const at = (needle: string) => templatePlace(rendered.marks, rendered.text.indexOf(needle));
    // Text kept as written is found character by character, past what the tags became.
    expect(at("totl")).toBe(text.indexOf("totl"));
    expect(at("select")).toBe(0);
    // A place in what a tag became is the tag.
    expect(at("$1")).toBe(text.indexOf("{{status}}"));
    expect(at("AS text")).toBe(text.indexOf("{{status}}"));
    // A clause left out is skipped over.
    expect(at("and totl")).toBe(text.indexOf("and totl"));
  });

  it("writes a field filter's whole condition, or one always true without a value", () => {
    const query = native("select * from orders o where {{created}} and {{who}}", tags);
    expect(renderNative(query, {}, postgres, options).text).toBe(
      "select * from orders o where 1 = 1 and 1 = 1",
    );
    const values: ParameterValues = {
      created: {
        type: "relative",
        direction: "last",
        amount: 7,
        unit: "day",
        includeCurrent: false,
      },
      who: ["Ana", "Bo"],
    };
    const rendered = renderNative(query, values, postgres, options);
    expect(rendered.text).toBe(
      'select * from orders o where (("o"."created_at" >= CAST($1 AS timestamptz)) AND ("o"."created_at" < CAST($2 AS timestamptz))) and ("people"."name" IN (CAST($3 AS text), CAST($4 AS text)))',
    );
    expect(rendered.params).toEqual([
      "2026-03-03T00:00:00.000Z",
      "2026-03-10T00:00:00.000Z",
      "Ana",
      "Bo",
    ]);
  });

  it("refuses what it cannot render", () => {
    expect(
      errorOf(() => renderNative(native("select {{status}}", tags), {}, postgres, options)),
    ).toBe("invalid-query: status needs a value.");
    expect(
      errorOf(() => renderNative(native("select {{nope}}", tags), {}, postgres, options)),
    ).toBe("invalid-query: The query uses {{nope}}, which is not one of its tags.");
    expect(
      errorOf(() =>
        renderNative(native("select {{ids}}", tags), { ids: ["x"] }, postgres, options),
      ),
    ).toBe('invalid-query: ids does not accept "x".');
    expect(
      errorOf(() =>
        renderNative(native("select {{status}}", tags), { status: ["a", "b"] }, postgres, options),
      ),
    ).toBe("invalid-query: status takes one value.");
    expect(errorOf(() => renderNative(native("select $1", tags), {}, postgres, options))).toBe(
      "invalid-query: Write a tag such as {{value}} instead of the placeholder $1.",
    );
  });
});

forEachEngine(({ engines, it }) => {
  describe("native queries on the engines", () => {
    it("run with every kind of tag, the same on every engine", async () => {
      const results = [];
      for (const engine of engines) {
        const query = native(
          `select id, '{{not a tag}}' as text from ${nativeTable(engine, "orders")} o
         where {{created}} [[ and status = {{status}} ]] and quantity in ({{quantities}}) -- {{ignored}}
         order by id`,
          [
            { name: "status", kind: "value", type: "text" },
            { name: "quantities", kind: "value", type: "number", multiple: true },
            {
              name: "created",
              kind: "field-filter",
              type: "date-range",
              field: {
                schema: schemaOf(engine.id),
                table: "orders",
                column: "created_at",
                alias: "o",
              },
            },
          ],
        );
        const info = relations(engine.id)
          .find((relation) => relation.name === "orders")
          ?.columns.find((column) => column.name === "created_at");
        const rendered = renderNative(
          query,
          {
            created: { type: "absolute", from: "2026-02-01", to: "2026-03-08" },
            quantities: [1, 2, 3],
          },
          engine.dialect,
          { ...options, reportTimeZone: "America/New_York", field: () => info },
        );
        results.push(await engine.raw(rendered.text, rendered.params));
      }
      // Feb 1st to March 8th inclusive, in New York: orders 3 and 4 (order 2 is January 31st there).
      for (const rows of results) {
        expect(rows.map((row) => [Number(row[0]), row[1]])).toEqual([
          [3, "{{not a tag}}"],
          [4, "{{not a tag}}"],
        ]);
      }
    });
  });

  describe("a number with an exponent on the engines", () => {
    /** The number times a power of two, which a decimal of all its digits has no room for everywhere. */
    const scaled = (by: number, value?: number | string) =>
      native(`select {{x}} * ${by} as scaled`, [
        {
          name: "x",
          kind: "value",
          type: "number",
          ...(value === undefined ? {} : { default: value }),
        },
      ]);
    const small = "3.63797880709171295166015625e-12";

    it("is the same written as text and given as a number", async () => {
      for (const engine of engines) {
        const run = async (query: NativeQuery, values: ParameterValues) => {
          const rendered = renderNative(query, values, engine.dialect, options);
          return Number((await engine.raw(rendered.text, rendered.params))[0]?.[0]);
        };
        for (const [text, number, by, is] of [
          // Past 38 digits, and within them.
          [small, 2 ** -38, 2 ** 38, 1],
          [`-${small}`, -(2 ** -38), 2 ** 38, -1],
          ["7.2759576141834259033203125e-12", 2 ** -37, 2 ** 41, 16],
        ] as const) {
          const found = [
            await run(scaled(by, text), {}),
            await run(scaled(by, number), {}),
            await run(scaled(by), { x: text }),
            await run(scaled(by), { x: number }),
          ];
          expect({ engine: engine.name, text, found }).toEqual({
            engine: engine.name,
            text,
            found: [is, is, is, is],
          });
        }
      }
    });

    it("is refused, not rounded, where neither digits nor a double hold it", async () => {
      const query = scaled(1, "1.23456789012345678901e-30");
      for (const { dialect } of engines) {
        expect(errorOf(() => renderNative(query, {}, dialect, options))).toBe(
          'invalid-query: x does not accept "1.23456789012345678901e-30".',
        );
      }
    });
  });

  describe("tag values on the engines", () => {
    const ids = async (engine: Engine, query: NativeQuery, values: ParameterValues) => {
      const rendered = renderNative(query, values, engine.dialect, options);
      const rows = await engine.raw(rendered.text, rendered.params);
      return rows.map((row) => Number(row[0]));
    };

    it("take the default when absent, filter nothing when cleared, and refuse a required one", async () => {
      for (const engine of engines) {
        const tags = (required: boolean): TemplateTag[] => [
          { name: "status", kind: "value", type: "text", default: "pending", required },
          {
            name: "qty",
            kind: "field-filter",
            type: "number",
            default: 1,
            field: { schema: schemaOf(engine.id), table: "orders", column: "quantity", alias: "o" },
          },
        ];
        const query = native(
          `select id from ${nativeTable(engine, "orders")} o where 1 = 1 [[ and status = {{status}} ]] and {{qty}} order by id`,
          tags(false),
        );
        const found = {
          absent: await ids(engine, query, {}),
          cleared: await ids(engine, query, { status: null }),
          bothCleared: await ids(engine, query, { status: null, qty: null }),
          emptyList: await ids(engine, query, { status: null, qty: [] }),
          given: await ids(engine, query, { status: "paid" }),
        };
        expect({ engine: engine.name, found }).toEqual({
          engine: engine.name,
          found: {
            absent: [3],
            cleared: [1, 3, 5],
            bothCleared: [1, 2, 3, 4, 5, 6, 7, 8],
            emptyList: [1, 2, 3, 4, 5, 6, 7, 8],
            given: [1],
          },
        });
        const required = native(query.text, tags(true));
        expect(await ids(engine, required, {})).toEqual([3]);
        expect(
          errorOf(() => renderNative(required, { status: null }, engine.dialect, options)),
        ).toBe("invalid-query: status needs a value.");
      }
    });

    it("keep numbers a double would change exact", async () => {
      for (const engine of engines) {
        const query = native("select 1 from (select 9007199254740993 as id) big where id = {{n}}", [
          { name: "n", kind: "value", type: "number" },
        ]);
        const found = {
          exact: (await ids(engine, query, { n: "9007199254740993" })).length,
          neighbour: (await ids(engine, query, { n: "9007199254740992" })).length,
        };
        expect({ engine: engine.name, found }).toEqual({
          engine: engine.name,
          found: { exact: 1, neighbour: 0 },
        });
        const decimal = native("select 1 from (select 1 as one) t where {{a}} > {{b}}", [
          { name: "a", kind: "value", type: "number" },
          { name: "b", kind: "value", type: "number" },
        ]);
        const values = { a: "0.1234567890123456789", b: "0.1234567890123456788" };
        // Where the dialect cannot bind them exactly (SQLite's would both be one double), it refuses them.
        if (bindsOrRefuses(engine.dialect, values.a) !== "bound") {
          await expect(ids(engine, decimal, values)).rejects.toThrow(/cannot hold the number/);
          continue;
        }
        expect({ engine: engine.name, rows: await ids(engine, decimal, values) }).toEqual({
          engine: engine.name,
          rows: [1],
        });
      }
    });
  });
});
