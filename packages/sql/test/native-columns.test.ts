import { call, col, metadataFrom, type QueryColumn, type Stage } from "@novi/core";
import { resolve } from "@novi/query";
import { expect, it } from "vitest";
import {
  changedColumn,
  compile,
  type Dialect,
  describeNative,
  type NativeRead,
  raw,
  render,
} from "../src/index.ts";
import { derivedTable } from "../src/native/derived.ts";
import { type Engine, forEachDialect, forEachEngine, skippingFor } from "./engines.ts";
import { DATASOURCE } from "./fixtures.ts";
import { selectLimited } from "./row-limit.ts";

/** Give every result an independent builder name to make it impossible to pass by quoting that name. */
function built(
  dialect: Dialect,
  text: string,
  names: string[],
  stage: Stage = { fields: [col("field0")] },
  legacy = false,
) {
  const columns = names.map(
    (name, index): QueryColumn => ({
      name: `field${index}`,
      displayName: name,
      ...(legacy ? {} : { reportedName: name }),
      baseType: "integer",
      kind: "raw",
      role: "measure",
    }),
  );
  const resolved = resolve(
    {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "question", questionId: "activity" },
      stages: [stage],
    },
    metadataFrom([], { activity: { name: "Activity", columns } }),
  );
  return compile(resolved, dialect, {
    reportTimeZone: "UTC",
    weekStart: 1,
    questions: {
      activity: {
        type: "native",
        query: {
          version: 1,
          type: "native",
          language: "sql",
          datasourceId: DATASOURCE,
          text,
          tags: [],
        },
        values: {},
      },
    },
  });
}

/** What a statement writes of the question's own text: the whole, or the parts a subquery takes (`plainSubqueries`). */
function ownParts(dialect: Dialect, text: string): string[] {
  if (!dialect.nativeColumns.plainSubqueries) return [text];
  const { parts, query } = derivedTable(raw(text), dialect);
  return [...parts.map((part) => part.sql), query].map((part) => render(part, dialect).text);
}

function reading(native: NativeRead[] | undefined): NativeRead {
  const read = native?.[0];
  if (!read) throw new Error("Expected a native read");
  return read;
}

async function check(engine: Engine, read: NativeRead) {
  const request = describeNative(read, engine.dialect);
  const names = await engine.names(request.text, request.params);
  if (!request.describeOnly)
    expect(await engine.raw(request.text, request.params, request.kinds)).toEqual([]);
  return changedColumn(
    read,
    names.map((name) => ({ name })),
    engine.dialect,
  );
}

const original = ["orders", "returns"];
const variants = [
  ["reordered", "20 AS returns, 300 AS orders"],
  ["added first", "90 AS other, 300 AS orders, 20 AS returns"],
  ["added in the middle", "300 AS orders, 90 AS other, 20 AS returns"],
  ["added last", "300 AS orders, 20 AS returns, 90 AS other"],
  ["an unused column removed", "300 AS orders"],
  ["an unused column renamed", "300 AS orders, 20 AS other"],
] as const;
const hostile = [
  'a" FROM d0 --',
  "a' OR 1=1 --",
  "a` AS c0 --",
  "a\\b",
  "a\nb",
  "   ",
  "select",
  "a".repeat(200),
  "東京 café",
  "c0",
  "c1",
  "d0",
  "n1",
  "t0",
  "a.b",
  "? $1 :tag @x {{name}}",
];

function reference(dialect: Dialect, name: string, index?: number, prefix = "") {
  const quoted = dialect.quoteIdentifier(name);
  if (dialect.nativeColumns.reference === "unqualified") return quoted;
  return `${prefix}d0.${quoted}${index === undefined ? "" : ` AS ${prefix}c${index}`}`;
}

/** What a statement holds where `text`'s outputs are renamed by place to `names`. */
function renamed(dialect: Dialect, text: string, names: readonly string[]): string {
  const { byPlace } = dialect.nativeColumns;
  if (byPlace === undefined) return `(${names.join(", ")}) AS`;
  return render(byPlace(raw(text), names.map(raw)), dialect).text;
}

forEachDialect(({ dialect, differences }) => {
  it("keeps generated names out of the embedded text and its description", () => {
    const text =
      "WITH n3 AS (SELECT 300 AS c0) SELECT t0.c0 AS orders FROM n3 AS t0 /* N1 d0 nv0_n1 nv1_n1 u0 */";
    const compiled = built(dialect, text, original);
    expect(built(dialect, text, original).request.text).toBe(compiled.request.text);
    const read = reading(compiled.native);
    for (const statement of [
      compiled.request,
      describeNative(read, dialect),
      compiled.aliases?.(new Map([["activity", ["unused", "orders"]]])),
    ]) {
      if (!statement) continue;
      const outer = [text, ...ownParts(dialect, text)].reduce(
        (rest, own) => rest.replace(own, ""),
        statement.text,
      );
      for (const [name] of outer.matchAll(/\b[a-z][a-z0-9_]*\d+\b/gi)) {
        expect(text.toLowerCase(), statement.text).not.toContain(name.toLowerCase());
      }
    }
  });

  it("reserves escaped spellings of short aliases and fallback prefixes", () => {
    const text = String.raw`SELECT * FROM U&"n\0031", U&"n!00760_n!0031" UESCAPE '!', U&"nvv1_nv0031" UESCAPE 'v'`;
    const { request } = built(dialect, text, original);
    expect(request.text.replace(text, "")).not.toMatch(/\b(?:nv[01]_)?n1\b/i);
  });

  it("quotes every reported name and refuses NUL", () => {
    const most = differences.longestName?.characters ?? Number.POSITIVE_INFINITY;
    for (const name of hostile.filter((name) => name.trim() && name.length <= most)) {
      const { request } = built(dialect, "SELECT 1", [name]);
      expect(request.text).toContain(reference(dialect, name, 0));
    }
    expect(() => built(dialect, "SELECT 1", ["a\0b"])).toThrow(/cannot be written/);
  });

  it("takes only the columns read by fields, filters, grouping, and ordering", () => {
    const names = ["a", "b", "c", "unused"];
    for (const stage of [
      {
        fields: [col("field0")],
        filters: [call(">", [col("field1"), col("field0")])],
        orderBy: [{ by: col("field2"), direction: "asc" as const }],
      },
      {
        breakouts: [{ name: "x", expr: col("field0") }],
        aggregations: [{ name: "y", expr: call("max", [col("field1")]) }],
        filters: [call(">", [col("field2"), col("field0")])],
      },
    ]) {
      const { request } = built(dialect, "SELECT * FROM activity", names, stage);
      for (const name of names.slice(0, 3))
        expect(request.text).toContain(reference(dialect, name));
      expect(request.text).not.toContain("unused");
    }
  });
  it("checks blanks, repeated names and legacy outputs without substituting a builder name", () => {
    for (const names of [
      ["", "other"],
      ["   ", "other"],
      ["x", "x"],
    ]) {
      const { request, native } = built(dialect, "SELECT * FROM activity", names);
      expect(request.text).toContain(renamed(dialect, "SELECT * FROM activity", ["c0", "c1"]));
      expect(request.text).not.toContain("field0");
      const read = reading(native);
      expect(read.positional).toBe(true);
      expect(changedColumn(read, [{ name: "other" }, { name: "moved" }], dialect)).not.toBeNull();
    }
    for (const [, select] of variants) {
      const { request, native } = built(dialect, `SELECT ${select}`, original);
      expect(request.text).toContain(reference(dialect, "orders", 0));
      expect(reading(native).positional).toBe(false);
    }
    for (const legacy of [true, false]) {
      const read = reading(
        built(dialect, "SELECT * FROM activity", original, undefined, legacy).native,
      );
      expect(read.positional).toBe(false);
      expect(changedColumn(read, [{ name: "returns" }], dialect)).toMatchObject({
        displayName: "orders",
      });
    }
  });

  it("leaves a decimal no longer declared to a dialect that checks each value it reads", () => {
    const read = reading(built(dialect, "SELECT * FROM activity", original).native);
    const undeclared = (baseType: QueryColumn["baseType"], databaseType: string) =>
      changedColumn(
        { ...read, columns: read.columns.map((c) => ({ ...c, baseType, databaseType })) },
        original.map((name) => ({ name, baseType: "unknown", databaseType: "" })),
        dialect,
      );
    if (dialect.nativeColumns.checkValue) expect(undeclared("decimal", "EURO")).toBeNull();
    else expect(undeclared("decimal", "EURO")).toMatchObject({ now: "unknown" });
    expect(undeclared("integer", "INTEGER")).toMatchObject({ now: "unknown" });
    expect(undeclared("string", "TEXT")).toMatchObject({ now: "unknown" });
  });
});

forEachEngine(({ engines, descriptor, it }) => {
  const { dialect } = descriptor;
  const hostileIt = skippingFor(it, descriptor.differences.plainNames);
  const q = dialect.quoteIdentifier;
  for (const [change, select] of variants) {
    it(`reads orders by name with ${change}`, async () => {
      for (const engine of engines) {
        const { request, native } = built(dialect, `SELECT ${select}`, original);
        expect(native?.[0]?.positional).toBe(false);
        expect(request.text).toContain(reference(dialect, "orders", 0));
        expect(request.text).not.toContain(reference(dialect, "returns"));
        expect((await engine.raw(request.text, request.params))[0]?.map(Number)).toEqual([300]);
      }
    });
  }
  for (const [change, select] of [
    ["removed", "20 AS returns"],
    ["renamed", "300 AS other, 20 AS returns"],
    ["replaced by the generated alias", "20 AS c0"],
  ] as const) {
    it(`identifies the missing column with a used name ${change}`, async () => {
      for (const engine of engines) {
        const { request, native } = built(dialect, `SELECT ${select}`, original);
        expect(request.text).toContain(dialect.quoteIdentifier("orders"));
        await expect(engine.raw(request.text, request.params)).rejects.toThrow();
        const read = reading(native);
        expect(await check(engine, read)).toMatchObject({ displayName: "orders" });
      }
    });
  }
  hostileIt(
    "keeps a dotted qualifier and the projection's aliases distinct in both orders",
    async () => {
      for (const engine of engines) {
        for (const names of [
          ["d0.x", "x", "c0", "c1", "d0", "n1"],
          ["x", "d0.x", "c1", "c0", "n1", "d0"],
        ]) {
          const text = `SELECT ${names.map((name, i) => `${i + 10} AS ${q(name)}`).join(", ")}`;
          const { request, native } = built(dialect, text, names, {
            fields: names.map((_, i) => col(`field${i}`)),
          });
          expect(request.text).toContain(q("x"));
          expect(request.text).toContain(q("d0.x"));
          expect(await check(engine, reading(native))).toBeNull();
          expect((await engine.raw(request.text, request.params))[0]?.map(Number)).toEqual([
            10, 11, 12, 13, 14, 15,
          ]);
        }
      }
    },
  );
  it("keeps a question’s own WITH, table aliases and column aliases local", async () => {
    for (const engine of engines) {
      const text = "WITH n3 AS (SELECT 300 AS c0) SELECT t0.c0 AS orders FROM n3 AS t0";
      const { request, native } = built(dialect, text, ["orders"]);
      for (const own of ownParts(dialect, text)) expect(request.text).toContain(own);
      expect(await check(engine, reading(native))).toBeNull();
      expect((await engine.raw(request.text, request.params))[0]?.map(Number)).toEqual([300]);
    }
  });
  it("counts rows without naming a column", async () => {
    for (const engine of engines) {
      const { request, native } = built(dialect, "SELECT 20 AS other", original, {
        aggregations: [{ name: "count", expr: call("count", []) }],
      });
      if (dialect.nativeColumns.uniqueRequired) expect(reading(native).used.size).toBe(0);
      else expect(native).toBeUndefined();
      expect(request.text).not.toContain("orders");
      expect(
        (await engine.raw(request.text, request.params, request.kinds))[0]?.map(Number),
      ).toEqual([1]);
    }
  });
  it("checks the legacy layout but projects unique labels by name", async () => {
    for (const engine of engines) {
      for (const [name, select] of [["unchanged", "300 AS orders,20 AS returns"], ...variants]) {
        const { request, native } = built(dialect, `SELECT ${select}`, original, undefined, true);
        const read = reading(native);
        expect(read.positional).toBe(false);
        expect(request.text).toContain(reference(dialect, "orders", 0));
        const changed = await check(engine, read);
        if (name === "unchanged") {
          expect(changed).toBeNull();
          expect(
            (await engine.raw(request.text, request.params, request.kinds))[0]?.map(Number),
          ).toEqual([300]);
        } else expect(changed).not.toBeNull();
      }
    }
  });
  it("keeps the unique reference by name when a repeated output also needs its place", async () => {
    // One that renames the second reports no name twice.
    if (["refused", "renamed"].includes(descriptor.differences.duplicateNames ?? "")) return;
    const saved = ["orders", "returns", "category", "category"];
    for (const engine of engines) {
      const text = "SELECT 20 AS returns, 300 AS orders, 10 AS category, 10 AS category";
      const { request, native } = built(dialect, text, saved, {
        fields: [col("field2"), col("field0")],
      });
      const read = reading(native);
      // The two descriptions see the original order. The statement sees an exchange.
      const changed = changedColumn(
        read,
        saved.map((name) => ({ name })),
        dialect,
      );
      if (dialect.nativeColumns.uniqueRequired) {
        expect(changed).toBe("distinct");
        continue;
      }
      expect(changed).toBeNull();
      expect(request.text).toContain(reference(dialect, "orders"));
      expect(
        (await engine.raw(request.text, request.params, request.kinds))[0]?.map(Number),
      ).toEqual([10, 300]);
    }
  });

  it("never reads a duplicate under a suffix belonging to a real output", async () => {
    // One that renames the second reports no name twice.
    if (["refused", "renamed"].includes(descriptor.differences.duplicateNames ?? "")) return;
    for (const engine of engines) {
      for (const name of ["x:1", "x_1"]) {
        if (name === "x_1" && engine.renamesRepeated !== undefined) continue;
        const text = `SELECT 20 AS x, 20 AS x, 300 AS ${q(name)}`;
        const { request, native } = built(dialect, text, ["x", "x", name], {
          fields: [col("field2")],
        });
        const read = reading(native);
        const changed = await check(engine, read);
        const collision =
          (name === "x:1" && descriptor.id === "sqlite") ||
          (name === "x_1" && descriptor.id === "duckdb");
        if (dialect.nativeColumns.uniqueRequired || collision) {
          expect(changed).toBe("distinct");
          // With the real name first it still cannot be relied on. The
          // order can differ in just the data statement.
          expect(changedColumn(read, [{ name }, { name: "x" }, { name: "x" }], dialect)).toBe(
            "distinct",
          );
          continue;
        }
        expect(changed).toBeNull();
        expect(request.text).toContain(reference(dialect, name));
        expect(
          (await engine.raw(request.text, request.params, request.kinds))[0]?.map(Number),
        ).toEqual([300]);
      }
    }
  });

  it("tells repeated names apart only after checking the exact names in order", async () => {
    for (const engine of engines) {
      const repeats = descriptor.differences.duplicateNames;
      const columns = `10 AS x, ${repeats === "same" ? 10 : 20} AS x, 50 AS y`;
      const text = `SELECT ${columns}`;
      if (repeats === "refused") {
        await expect(engine.names(text)).rejects.toThrow();
        return;
      }
      const names = await engine.names(text);
      expect(names).toEqual(["x", repeats === "renamed" ? "x_1" : "x", "y"]);
      const stage = { fields: [col("field1")] };
      const { request, native } = built(dialect, text, names, stage);
      const read = reading(native);
      expect(read.positional).toBe(true);
      expect(request.text).toContain(renamed(dialect, text, ["c0", "c1", "c2"]));
      expect(await check(engine, read)).toBeNull();
      expect(
        (await engine.raw(request.text, request.params, request.kinds))[0]?.map(Number),
      ).toEqual([repeats === "same" ? 10 : 20]);
      const limited = reading(
        built(dialect, selectLimited(dialect, columns, 1), names, stage).native,
      );
      expect(await check(engine, limited)).toBeNull();
      const moved = reading(
        built(dialect, "SELECT 10 AS x, 50 AS y, 10 AS x", names, stage).native,
      );
      expect(await check(engine, moved)).not.toBeNull();
    }
  });
  it("distinguishes names differing only by case", async (context) => {
    for (const engine of engines) {
      if (engine.oneCase !== undefined) {
        context.skip(engine.oneCase);
        return;
      }
      const text = `SELECT 10 AS ${q("x")}, 20 AS ${q("X")}`;
      const names = await engine.names(text);
      const { request, native } = built(dialect, text, names, {
        fields: [col("field1"), col("field0")],
      });
      const read = reading(native);
      if (read.positional) expect(await check(engine, read)).toBeNull();
      else expect(request.text).toContain(reference(dialect, "X", 1));
      expect(
        (await engine.raw(request.text, request.params, request.kinds))[0]?.map(Number),
      ).toEqual([20, 10]);
      const legacy = built(dialect, text, names, { fields: [col("field1")] }, true);
      const guarded = reading(legacy.native);
      if ((await check(engine, guarded)) === null)
        expect(
          (
            await engine.raw(legacy.request.text, legacy.request.params, legacy.request.kinds)
          )[0]?.map(Number),
        ).toEqual([20]);
    }
  });
  it("uses the names the engine gives expressions without aliases", async () => {
    for (const engine of engines) {
      const text = "SELECT 1 + 1, count(*)";
      const names = await engine.names(text);
      const { request, native } = built(dialect, text, names, {
        fields: [col("field0"), col("field1")],
      });
      const read = reading(native);
      if (read.positional) expect(await check(engine, read)).toBeNull();
      else for (const name of names) expect(request.text).toContain(reference(dialect, name));
      expect(
        (await engine.raw(request.text, request.params, request.kinds))[0]?.map(Number),
      ).toEqual([2, 1]);
    }
  });
  for (const [index, name] of hostile.entries()) {
    hostileIt(
      `reads a hostile name exactly, case ${index + 1} (${JSON.stringify(name.slice(0, 20))})`,
      async () => {
        const { longestName } = descriptor.differences;
        if (longestName !== undefined && name.length > longestName.characters) {
          // No result has such a name: only a description saved wrong could ask for it.
          expect(() => built(dialect, "SELECT 300 AS other", [name])).toThrow(
            `no name of more than ${longestName.characters} characters`,
          );
          expect(q(name.slice(0, longestName.characters))).toContain("a");
          return;
        }
        for (const engine of engines) {
          const text = `SELECT 300 AS ${q(name)}, 20 AS other`;
          const names = await engine.names(text);
          const { request, native } = built(dialect, text, names);
          const read = reading(native);
          if (!name.trim()) expect(read.positional).toBe(true);
          if (read.positional) expect(await check(engine, read)).toBeNull();
          else expect(request.text).toContain(reference(dialect, names[0] ?? "", 0, read.prefix));
          expect(
            (await engine.raw(request.text, request.params, request.kinds))[0]?.map(Number),
          ).toEqual([300]);
        }
      },
    );
  }
});
