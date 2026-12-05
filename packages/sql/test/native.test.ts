import type { NativeQuery, ParameterValues, TemplateTag } from "@novi/core";
import { isNoviError } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lex, mysql, postgres, renderNative, sqlite, templateTags } from "../src/index.ts";
import { type Engine, openEngines } from "./engines.ts";
import { DATASOURCE, type EngineId, relations, SCHEMAS } from "./fixtures.ts";

/** Native queries: the lexer, template tags, optional clauses, and field filters. */

const native = (text: string, tags: TemplateTag[]): NativeQuery => ({
  type: "native",
  version: 1,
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
    expect(templateTags(text, postgres).names).toEqual(["e", "j"]);
    expect(
      templateTags("select '{{a}}' || \"{{b}}\" || {{c}} # {{d}}\n, `{{e}}`", mysql).names,
    ).toEqual(["c"]);
    // In MySQL `--` starts a comment only before a space; backslashes escape quotes.
    expect(templateTags("select 5--{{a}}\n, 'it\\'s {{b}}' -- {{c}}", mysql).names).toEqual(["a"]);
    expect(templateTags("select [{{a}}], {{b}} from t", sqlite).names).toEqual(["b"]);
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
    expect(templateTags("select ? from t", sqlite).diagnostics[0]?.message).toBe(
      "Write a tag such as {{value}} instead of the placeholder ?.",
    );
    expect(templateTags("select :name, x::int from t", sqlite).diagnostics).toHaveLength(1);
    expect(templateTags("select x::int, '?' from t", postgres).diagnostics).toEqual([]);
    expect(templateTags("select $1 from t", postgres).diagnostics).toHaveLength(1);
  });

  it("reports malformed tags and clauses", () => {
    const messages = (text: string) =>
      templateTags(text, postgres).diagnostics.map((d) => d.message);
    expect(messages("select {{ 1 }}")).toEqual(["`{{` must start a tag such as {{name}}."]);
    expect(messages("[[ a [[ b ]] ]]")).toEqual([
      "Optional clauses `[[ … ]]` cannot be nested.",
      "`]]` closes no optional clause.",
    ]);
    expect(messages("[[ a ")).toEqual(["An optional clause `[[` is not closed with `]]`."]);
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
  });

  it("keeps an optional clause only when its tags have values", () => {
    const query = native(
      "select * from orders o where 1 = 1 [[ and status = {{status}} ]] [[ and {{created}} ]]",
      tags,
    );
    expect(renderNative(query, {}, postgres, options)).toEqual({
      text: "select * from orders o where 1 = 1  ",
      params: [],
    });
    expect(renderNative(query, { status: "paid" }, postgres, options).text).toBe(
      "select * from orders o where 1 = 1  and status = CAST($1 AS text)  ",
    );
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

describe("native queries on the engines", () => {
  let engines: Engine[] = [];
  beforeAll(async () => {
    engines = await openEngines();
  });
  afterAll(async () => {
    for (const engine of engines) await engine.close();
  });

  const table = (engine: EngineId, name: string) =>
    SCHEMAS[engine] === null ? `"${name}"` : `"${SCHEMAS[engine]}"."${name}"`;

  it("run with every kind of tag, the same on every engine", async () => {
    const results = [];
    for (const engine of engines) {
      const query = native(
        `select id, '{{not a tag}}' as text from ${table(engine.id, "orders")} o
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
              schema: SCHEMAS[engine.id],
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
