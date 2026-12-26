import type { NativeSyntax } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  extraStatement,
  lex,
  quotedName,
  schemaPath,
  sqlName,
  sqlTableName,
  sqlTableUse,
  templateFromStatement,
  templateTags,
  textPlace,
} from "../src/index.ts";

/**
 * Reading native text: each lexical rule a syntax may declare, alone, and
 * what the editor and the renderer read from it. The engines' own
 * declarations are checked with the same lexer in `@novi/sql`'s tests.
 */

/** Single-quoted strings, double-quoted names, `--` and block comments, `?` placeholders. */
const plain: NativeSyntax = {
  optionalClauses: true,
  tagKinds: ["value", "field-filter"],
  strings: [{ quote: "'", backslash: false }],
  escapeStrings: false,
  dollarQuotes: false,
  identifiers: ['"'],
  dashCommentNeedsSpace: false,
  hashComments: false,
  nestedBlockComments: false,
  executableComments: false,
  placeholders: { question: true, dollarNumber: false, named: [] },
};

it("distinguishes an explicit field from an identifier or a computed table", () => {
  const named = sqlTableUse(
    { text: 'select 4 as Routes, "CITY" as place', tags: [] },
    plain,
    "Routes",
  );
  expect(named.kind).toBe("identifier");
  expect(named.names("city")).toBe(true);
  expect(named.names("cities")).toBe(false);
  expect(
    sqlTableUse({ text: "select 'Routes', {{Routes}} -- Routes", tags: [] }, plain, "Routes").kind,
  ).toBe("possible");
  expect(
    sqlTableUse({ text: "select * from query_table('Ro'||'utes')", tags: [] }, plain, "Routes")
      .kind,
  ).toBe("possible");
  expect(
    sqlTableUse(
      {
        text: "select * from data where {{city}}",
        tags: [
          {
            kind: "field-filter",
            name: "city",
            type: "text",
            field: { schema: null, table: "Routes", column: "city" },
          },
        ],
      },
      plain,
      "Routes",
    ).kind,
  ).toBe("field");
});

const names = (text: string, syntax: NativeSyntax = plain) => templateTags(text, syntax).names;

describe("templateTags", () => {
  it("finds tags in the text, and none in strings, names, or comments", () => {
    expect(
      names("select {{a}}, '{{b}}', \"{{c}}\" -- {{d}}\n /* {{e}} */ from t where x = {{f}}"),
    ).toEqual(["a", "f"]);
  });

  it("follows each rule a syntax declares", () => {
    expect(names("select 'x\\', {{a}} --'\n, {{b}}", plain)).toEqual(["a", "b"]);
    expect(
      names("select 'x\\', {{a}} --'\n, {{b}}", {
        ...plain,
        strings: [{ quote: "'", backslash: true }],
      }),
    ).toEqual(["b"]);
    expect(names("select E'\\' {{a}}', {{b}}", { ...plain, escapeStrings: true })).toEqual(["b"]);
    // Three quotes open a string that one, or two, do not end.
    const triple = "select '''it's {{a}} '' {{b}}''', '', {{c}}, '''\\''' {{d}}''', {{e}}";
    expect(
      names(triple, { ...plain, strings: [{ quote: "'", backslash: true, triple: true }] }),
    ).toEqual(["c", "e"]);
    const escaping: NativeSyntax = {
      ...plain,
      strings: [
        { quote: "'", backslash: true },
        { quote: '"', backslash: true },
      ],
      identifiers: ["`"],
    };
    const raw: NativeSyntax = { ...escaping, rawStrings: true };
    // A raw string ends at its first quote; the string after it escapes as any other does.
    for (const text of ["select r'\\', {{a}} --'", 'select R"\\", {{a}} --"']) {
      expect(names(text, raw)).toEqual(["a"]);
      expect(names(text, escaping)).toEqual([]);
    }
    expect(names("select r'x''\\' {{a}}', {{b}}", raw)).toEqual(["b"]);
    expect(names("select ptr'\\' {{a}}', {{b}}", raw)).toEqual(["b"]);
    expect(names("select $q$ {{a}} $q$, {{b}}", { ...plain, dollarQuotes: true })).toEqual(["b"]);
    expect(names('select "{{a}}", {{b}}', { ...plain, identifiers: ["`"] })).toEqual(["a", "b"]);
    expect(
      names('select "{{a}}", {{b}}', {
        ...plain,
        strings: [{ quote: '"', backslash: false }],
        identifiers: ["`"],
      }),
    ).toEqual(["b"]);
    const bracketed: NativeSyntax = { ...plain, identifiers: ['"', "["] };
    expect(names("select [{{a}}], {{b}}", bracketed)).toEqual(["b"]);
    // Where `]]` stands for one bracket, the name goes on after it.
    const doubled: NativeSyntax = { ...bracketed, identifierBracketDoubled: true };
    expect(names("select [a]]{{a}}], {{b}}", bracketed)).toEqual(["a", "b"]);
    expect(names("select [a]]{{a}}], {{b}}", doubled)).toEqual(["b"]);
    expect(names("select [a]]]]{{a}}]]], {{b}}", doubled)).toEqual(["b"]);
    expect(
      names("select 5--{{a}}\n, {{b}} -- {{c}}", { ...plain, dashCommentNeedsSpace: true }),
    ).toEqual(["a", "b"]);
    expect(names("select {{a}} # {{b}}", { ...plain, hashComments: true })).toEqual(["a"]);
    expect(
      names("/* a /* {{a}} */ {{b}} */ {{c}}", { ...plain, nestedBlockComments: true }),
    ).toEqual(["c"]);
    expect(names("/* a /* {{a}} */ {{b}} */ {{c}}", plain)).toEqual(["b", "c"]);
  });

  it("says which uses are in an optional clause, and where each is", () => {
    const { uses } = templateTags("select * from t where 1 = 1 [[and x = {{x}}]] and {{y}}", plain);
    expect(uses).toEqual([
      { name: "x", optional: true, start: 38, end: 43 },
      { name: "y", optional: false, start: 50, end: 55 },
    ]);
  });

  it("names a tag once, in the order tags first appear", () => {
    expect(names("{{b}} {{a}} {{ b }}")).toEqual(["b", "a"]);
  });

  it("refuses the engine's own placeholders, malformed tags, and clauses, at their place", () => {
    const text = "select ? from t where {{ 1 }} [[ [[ {{a}} ]]";
    const { diagnostics } = templateTags(text, plain);
    expect(diagnostics.map((each) => [textPlace(each.path), each.message])).toEqual([
      [22, "`{{` must start a tag such as {{name}}."],
      [7, "Write a tag such as {{value}} instead of the placeholder ?."],
      [text.lastIndexOf("[["), "Optional clauses `[[ … ]]` cannot be nested."],
    ]);
    expect(
      templateTags("select :name, x::int, $1, @v", {
        ...plain,
        placeholders: { question: false, dollarNumber: true, named: [":", "@"] },
      }).diagnostics,
    ).toHaveLength(3);
    // `@@name` is a value the server keeps only where the engine says it has such values.
    const at = { question: false, dollarNumber: false, named: ["@" as const] };
    const version = (placeholders: NativeSyntax["placeholders"]) =>
      templateTags("select @@version", { ...plain, placeholders }).diagnostics;
    expect(version({ ...at, serverValues: true })).toEqual([]);
    expect(version(at)).toHaveLength(1);
  });

  it("reads `:` straight after a value as a path into it where the language does", () => {
    const placeholders = { question: false, dollarNumber: false, named: [":" as const] };
    const text = `select doc:owner, "doc":owner, f(doc):owner, docs[0]:owner, {{a}} from t`;
    const paths: NativeSyntax = { ...plain, placeholders: { ...placeholders, paths: true } };
    expect(templateTags(text, paths)).toMatchObject({ names: ["a"], diagnostics: [] });
    expect(templateTags("select (:owner)", paths).diagnostics).toHaveLength(1);
    // Elsewhere each `:owner` but the one after a bare name is a placeholder.
    expect(templateTags(text, { ...plain, placeholders }).diagnostics).toHaveLength(3);
  });
});

describe("optional clauses", () => {
  const brackets = (text: string, syntax: NativeSyntax = plain) =>
    lex(text, syntax)
      .tokens.filter((token) => token.kind === "open" || token.kind === "close")
      .map((token) => [token.kind, token.start]);
  const problems = (text: string, syntax: NativeSyntax = plain) =>
    templateTags(text, syntax).diagnostics.map((each) => [textPlace(each.path), each.message]);

  it("are `[[ … ]]` only around a tag: with none between, the brackets are the language's text", () => {
    const text = "select ARRAY[[1,2],[3,4]], a[[1]], [[5]] from t where 1 = 1 [[and x = {{x}}]]";
    expect(brackets(text)).toEqual([
      ["open", text.lastIndexOf("[[")],
      ["close", text.lastIndexOf("]]")],
    ]);
    expect(templateTags(text, plain).uses).toEqual([
      { name: "x", optional: true, start: text.indexOf("{{"), end: text.indexOf("}}") + 2 },
    ]);
    expect(problems(text)).toEqual([]);
    // An array inside a clause is the clause's text.
    const inside = "select 1 [[and y = any(ARRAY[[1,2]]) and x = {{x}}]]";
    expect(brackets(inside)).toEqual([
      ["open", inside.indexOf("[[")],
      ["close", inside.lastIndexOf("]]")],
    ]);
  });

  it("are refused left open or closed twice only where a tag stands", () => {
    expect(problems("select 1 [[and x = {{x}}")).toEqual([
      [9, "An optional clause `[[` is not closed with `]]`."],
    ]);
    expect(problems("select {{x}}]] from t")).toEqual([[12, "`]]` closes no optional clause."]]);
    expect(problems("select a[1]] from t")).toEqual([]);
    expect(problems("select 1 [[and x = 2")).toEqual([]);
  });

  it("are none in a language that declares none: `[[` is always its text", () => {
    const json = { ...plain, optionalClauses: false };
    expect(brackets("select [[{{x}}]]", json)).toEqual([]);
    expect(templateTags("select [[{{x}}]]", json).uses).toEqual([
      { name: "x", optional: false, start: 9, end: 14 },
    ]);
  });
});

describe("what a language's text may hold", () => {
  it("refuses every tag in a language that takes none, at its place", () => {
    const text = "select {{a}}, '{{b}}', {{c}}";
    expect(
      templateTags(text, { ...plain, tagKinds: [] }).diagnostics.map((each) =>
        textPlace(each.path),
      ),
    ).toEqual([7, text.lastIndexOf("{{")]);
    expect(templateTags(text, plain).diagnostics).toEqual([]);
  });
});

describe("extraStatement", () => {
  const extra = (text: string) => extraStatement(lex(text, plain).tokens);

  it("allows one statement, with or without its separator and a comment after", () => {
    expect(extra("select 1")).toBeUndefined();
    expect(extra("select 1; -- done\n")).toBeUndefined();
    expect(extra("select ';'")).toBeUndefined();
  });

  it("finds a second statement", () => {
    expect(extra("select 1; select 2")).toBe(8);
    expect(extra("select 1;;")).toBe(9);
  });
});

describe("sqlName", () => {
  it("writes a plain lower-case name bare", () => {
    expect(sqlName("created_at", plain)).toBe("created_at");
  });

  it("quotes names with capitals, spaces, or a reserved word, in the syntax's first quote", () => {
    expect(sqlName("Created At", plain)).toBe('"Created At"');
    expect(sqlName("order", plain)).toBe('"order"');
    expect(sqlName("Total", { ...plain, identifiers: ["`", '"'] })).toBe("`Total`");
    expect(sqlName("Total", { ...plain, identifiers: ["["] })).toBe("[Total]");
  });

  it("writes only a plain upper-case name bare where bare names fold to upper case", () => {
    const upper = { ...plain, identifierCase: "upper" as const };
    expect(sqlName("CREATED_AT", upper)).toBe("CREATED_AT");
    expect(sqlName("created_at", upper)).toBe('"created_at"');
    expect(sqlName("ORDER", upper)).toBe('"ORDER"');
    expect(sqlTableName({ schema: "PUBLIC", name: "Orders" }, upper)).toBe('PUBLIC."Orders"');
  });

  it("escapes the quote inside a name as the syntax does", () => {
    expect(sqlName('say "hi"', plain)).toBe('"say ""hi"""');
    expect(sqlName("a`b\\c", { ...plain, identifiers: ["`"], identifierBackslash: true })).toBe(
      "`a\\`b\\\\c`",
    );
    expect(sqlName("a]b", { ...plain, identifiers: ["["] })).toBe("[a]]b]");
  });

  it("quotes a path part by part where the syntax says a dot parts a name", () => {
    const paths: NativeSyntax = {
      ...plain,
      identifiers: ["`"],
      identifierBackslash: true,
      identifierPaths: { first: "[a-z]+\\.com:[a-z]+(?=\\.)" },
    };
    expect(sqlName("device.category", paths)).toBe("device.category");
    expect(sqlName("Device.my category", paths)).toBe("`Device`.`my category`");
    expect(sqlName("order.at", paths)).toBe("`order`.`at`");
    expect(sqlName("example.com:shop.sales", paths)).toBe("`example.com:shop`.sales");
    expect(quotedName("device.category", paths)).toBe("`device`.`category`");
    expect(quotedName("a`b.c", paths)).toBe("`a\\`b`.`c`");
    // A part of nothing is no path.
    expect(sqlName("a..b", paths)).toBe("`a..b`");
    expect(sqlTableName({ schema: "other.Sales", name: "orders" }, paths)).toBe(
      "other.`Sales`.orders",
    );
    expect(sqlName("device.category", plain)).toBe('"device.category"');
  });

  it("names a table in its schema", () => {
    expect(sqlTableName({ schema: "Sales", name: "orders" }, plain)).toBe('"Sales".orders');
    expect(sqlTableName({ schema: null, name: "orders" }, plain)).toBe("orders");
  });

  it("names a schema by its catalog too, each apart, where schemas are kept in catalogs", () => {
    const table = { schema: "Main.sales", name: "orders" };
    expect(sqlTableName(table, { ...plain, catalogs: true })).toBe('"Main".sales.orders');
    expect(sqlTableName(table, plain)).toBe('"Main.sales".orders');
    expect(schemaPath("sales", { catalogs: true })).toEqual(["sales"]);
  });
});

describe("templateFromStatement", () => {
  it("binds each placeholder's value through a tag of its type, with the value as its default", () => {
    expect(
      templateFromStatement(
        {
          text: "select * from t where a = ? and b > ? and c = ? and d is ? and e = 'x?'",
          params: ["Paid", 10, true, null],
        },
        plain,
      ),
    ).toEqual({
      text: "select * from t where a = {{value1}} and b > {{value2}} and c = {{value3}} and d is NULL and e = 'x?'",
      tags: [
        { name: "value1", kind: "value", type: "text", default: "Paid" },
        { name: "value2", kind: "value", type: "number", default: 10 },
        { name: "value3", kind: "value", type: "boolean", default: true },
      ],
    });
  });

  it("reads numbered placeholders by their number, one tag for each", () => {
    const syntax: NativeSyntax = {
      ...plain,
      placeholders: { question: false, dollarNumber: true, named: [] },
    };
    expect(
      templateFromStatement({ text: "select $2, $1, $2", params: ["a", "b"] }, syntax),
    ).toEqual({
      text: "select {{value1}}, {{value2}}, {{value1}}",
      tags: [
        { name: "value1", kind: "value", type: "text", default: "b" },
        { name: "value2", kind: "value", type: "text", default: "a" },
      ],
    });
    const braces: NativeSyntax = {
      ...plain,
      placeholders: { question: false, dollarNumber: false, named: [], braces: true },
    };
    expect(
      templateFromStatement({ text: "select {p1:Int64} + {p1:Int64}", params: [5] }, braces).text,
    ).toBe("select {{value1}} + {{value1}}");
    const numbered: NativeSyntax = {
      ...plain,
      placeholders: { question: false, dollarNumber: false, named: [":"], numbered: ":p" },
    };
    expect(
      templateFromStatement({ text: "select :p2, :p1, :p2", params: ["a", "b"] }, numbered),
    ).toMatchObject({
      text: "select {{value1}}, {{value2}}, {{value1}}",
      tags: [{ default: "b" }, { default: "a" }],
    });
  });

  it("takes the digits of a `:name` for a number only in the form the engine declares", () => {
    const named = { question: false, dollarNumber: false, named: [":" as const] };
    const read = (text: string, numbered?: string) =>
      templateFromStatement(
        { text, params: ["a", "b"] },
        { ...plain, placeholders: { ...named, ...(numbered === undefined ? {} : { numbered }) } },
      ).tags.map((tag) => ("default" in tag ? tag.default : undefined));
    // A variable, which stands for the next value.
    expect(read("select :year2024, :p1")).toEqual(["a", "b"]);
    expect(read("select :year2, :part1, :p2x", ":p")).toEqual(["a", "b"]);
    expect(read("select :p2, :p1", ":p")).toEqual(["b", "a"]);
  });
});

/**
 * A language whose text holds regular expressions (InfluxQL): `/…/` hides
 * `{{` where a pattern may begin, and `/` after an operand divides.
 */
describe("text with regular expressions", () => {
  const influxql: NativeSyntax = {
    optionalClauses: true,
    tagKinds: ["value"],
    strings: [{ quote: "'", backslash: true }],
    escapeStrings: false,
    dollarQuotes: false,
    identifiers: ['"'],
    identifierBackslash: true,
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: false,
    executableComments: false,
    regexes: {
      afterWords: ["SELECT", "FROM", "WHERE", "BY", "AND", "OR"],
      afterSigns: [
        "(",
        ",",
        ".",
        "=",
        "<",
        ">",
        "=~",
        "!~",
        "+",
        "-",
        "*",
        "/",
        "%",
        "&",
        "|",
        "^",
      ],
    },
    placeholders: { question: false, dollarNumber: true, named: ["$"] },
  };
  const tagNames = (text: string) => templateTags(text, influxql).names;

  it("finds tags outside strings, names, comments, and regular expressions", () => {
    expect(
      tagNames(
        `SELECT "a\\"{{x}}" FROM m WHERE s = 'it\\'s {{y}}' AND host =~ /{{r}}'/ AND v = {{v}} -- {{c}}`,
      ),
    ).toEqual(["v"]);
    expect(tagNames("SELECT /{{f}}/ FROM /{{m}}/, /{{n}}/ GROUP BY /{{g}}/")).toEqual([]);
    expect(tagNames("SELECT v FROM m WHERE host !~/{{a}}/ /* {{b}} */")).toEqual([]);
  });

  it("reads a regular expression wherever the language's grammar lets an operand begin", () => {
    expect(
      tagNames(
        [
          'SELECT count(/^[{{a}}]$/), max( /{{b}}/ ), /{{c}}/ FROM /{{d}}/, "db"."rp"./{{e}}/',
          "WHERE host =~/{{f}}/ AND x !~ /{{g}}/ OR (y = /{{h}}/) AND z <> /{{i}}/ AND /{{j}}/",
          "GROUP BY time(1h), /{{k}}/ ORDER BY time",
        ].join(" "),
      ),
    ).toEqual([]);
    expect(tagNames("select /{{a}}/ from /{{b}}/ group by /{{c}}/")).toEqual([]);
    expect(tagNames("/{{a}}/")).toEqual([]);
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

  it("refuses the engine's own placeholders, but not a `$` inside a pattern", () => {
    expect(templateTags("SELECT v FROM m WHERE host = $host", influxql).diagnostics).toHaveLength(
      1,
    );
    expect(templateTags("SELECT v FROM m WHERE host = $1", influxql).diagnostics).toHaveLength(1);
    expect(templateTags("SELECT v FROM m WHERE host =~ /a$/", influxql).diagnostics).toEqual([]);
  });

  it("leaves `/` as division in a language without them", () => {
    expect(
      templateTags("SELECT a FROM m WHERE x =~ /{{r}}/", { ...influxql, regexes: undefined }).names,
    ).toEqual(["r"]);
  });
});
