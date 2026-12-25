import {
  col,
  metadataFrom,
  type QueryColumn,
  type RelationInfo,
  type ViewPivot,
  type ViewWindow,
} from "@novi/core";
import {
  isViewRefusal,
  outputColumns,
  type Place,
  placeAfter,
  resolve,
  VIEW_SOURCE,
  windowQuery,
  windowResolveOptions,
} from "@novi/query";
import { expect, it } from "vitest";
import { compile, type SqlParam, viewEngine } from "../src/index.ts";
import type { EngineDescriptor } from "./engines/descriptor.ts";
import { INFLUXDB } from "./engines/influxdb.ts";
import { decode, type Engine, forEachDialect, forEachEngine, type Value } from "./engines.ts";
import { DATASOURCE, schemaOf } from "./fixtures.ts";

const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
const page = { part: "pivot" as const, limit: 1, skip: 0, after: null };
const column = (name: string, baseType: QueryColumn["baseType"], databaseType: string) => ({
  name,
  displayName: name,
  baseType,
  databaseType,
  primaryKey: false,
  foreignKey: null,
  semanticType: null,
  visibility: "visible" as const,
  temporalStorage: null,
  display: null,
  fingerprint: null,
});
function example(
  d: EngineDescriptor,
  wide: boolean | "flags" = false,
  table?: string,
  words = false,
) {
  const measures = words
    ? [column("v0", "string", d.types.text), column("v1", "boolean", d.types.boolean)]
    : Array.from({ length: wide ? 6 : 1 }, (_, i) =>
        wide === "flags"
          ? column(`v${i}`, "boolean", d.types.boolean)
          : column(`v${i}`, "float", d.types.double),
      );
  const relation: RelationInfo = {
    schema: schemaOf(d.id),
    name: table ?? (wide ? "wide_pivot" : "pivot_states"),
    displayName: "Values",
    columns: [
      column("d", wide ? "boolean" : "string", wide ? d.types.boolean : d.types.text),
      column("a", "string", d.types.text),
      ...measures,
    ],
  };
  const question = resolve(
    {
      version: 1,
      type: "structured",
      datasourceId: DATASOURCE,
      source: { type: "table", schema: relation.schema, table: relation.name },
      stages: [{ fields: relation.columns.map((c) => col(c.name)) }],
    },
    metadataFrom([relation]),
  );
  const columns = outputColumns(question);
  const keys = wide
    ? ["O'Neil", ...Array.from({ length: 62 }, (_, i) => `key${i}`), null]
    : ["East", "West"];
  const pivot: ViewPivot = {
    by: [{ kind: "value", column: "d" }],
    across: { kind: "value", column: "a" },
    maxKeys: 64,
    acrossOrder: "asc",
    totals: { row: false, columns: false },
    sort: [{ by: { kind: "cell", name: "m0", across: keys[0] ?? null }, direction: "asc" }],
    aggregates: measures.map(({ name }, i) => ({
      name: `m${i}`,
      of: { kind: "column", column: name, function: "only" },
    })),
  };
  function statement(window: ViewWindow, place: Place | null = null, dialect = d.dialect) {
    const built = windowQuery({
      datasourceId: DATASOURCE,
      columns,
      view: { version: 1, sort: [], pivot },
      window,
      order: { keys: [], unique: true },
      place,
      engine: viewEngine(dialect),
    });
    if (!built || isViewRefusal(built)) throw new Error("No pivot");
    const resolved = resolve(
      built.query,
      metadataFrom([], { [VIEW_SOURCE]: { name: "Question", columns } }),
      windowResolveOptions(),
    );
    const compiled = compile(resolved, dialect, {
      ...zones,
      weekStart: 1,
      offset: built.offset,
      maxRows: 2,
      reads: "pivot",
      questions: { [VIEW_SOURCE]: { type: "structured", resolved: question } },
    });
    return { built, ...compiled };
  }
  async function create(engine: Engine, rows?: SqlParam[][]) {
    await engine.create(
      relation.name,
      relation.columns.map((c) => [c.name, c.databaseType ?? ""]),
      rows ??
        (wide
          ? keys.map((key, i) => [i % 2 === 0, key, ...measures.map((_, j) => i + j + 0.5)])
          : [
              ["A", "East", null],
              ["B", "West", 1],
              ["C", "East", 6],
              ["C", "East", 7],
              ["D", "East", 8],
              ["E", "East", 2],
            ]),
    );
  }
  return { statement, pivot, create, keys };
}

forEachDialect((d) => {
  it("bounds a pivot of six values by 64 headings and names what to reduce", () => {
    const { statement, keys, pivot } = example(d, true);
    const body = { ...page, keys };
    // Every part of the reading, the headings too, whose statement no pivot's function marks.
    for (const window of [
      { ...page, part: "across" as const, keys: [], limit: 64 },
      { part: "totals" as const, keys },
      body,
    ])
      for (const least of [{ maxStatementBytes: 64 }, { maxParams: -1 }])
        expect(() => statement(window, null, { ...d.dialect, ...least }), window.part).toThrow(
          expect.objectContaining({
            code: "invalid-query",
            message: expect.stringMatching(/^This pivot.*fewer values.*filter.*headings/i),
            // Its reader draws the rows it has instead of asking again.
            details: expect.objectContaining({ reading: "too-large" }),
          }),
        );
    for (const part of ["only", "sum"] as const) {
      if (part === "sum") {
        for (const measure of pivot.aggregates)
          if (measure.of.kind === "column") measure.of.function = part;
        pivot.totals = { row: true, columns: true };
      }
      for (const window of [body, { part: "totals" as const, keys }]) {
        const { request } = statement(window);
        if (window.part === "pivot" || pivot.totals.row) expect(request.params).toContain("O'Neil");
        expect(request.text).not.toContain("O'Neil");
        expect(Buffer.byteLength(request.text)).toBeLessThanOrEqual(
          d.dialect.maxStatementBytes ?? Infinity,
        );
      }
    }
  });
  it("fits six yes or no under 64 headings, in the order of one", () => {
    const { statement, keys } = example(d, "flags");
    expect(keys).toHaveLength(64);
    const { request } = statement({ ...page, keys });
    expect(Buffer.byteLength(request.text)).toBeLessThanOrEqual(
      d.dialect.maxStatementBytes ?? Infinity,
    );
  });
  it("orders by eight keys, the most a pivot takes, or names what to reduce", () => {
    const { statement, keys, pivot } = example(d, true);
    pivot.sort = eightSorts(keys);
    const body = { ...page, keys };
    for (const dialect of [d.dialect, { ...d.dialect, maxStatementBytes: null }]) {
      let made: ReturnType<typeof statement> | undefined;
      let refused = "";
      try {
        made = statement(body, null, dialect);
      } catch (error) {
        refused = error instanceof Error ? error.message : String(error);
      }
      if (made === undefined) {
        // Only an engine with a ceiling may refuse, in the pivot's words.
        expect(dialect.maxStatementBytes).not.toBeNull();
        expect(refused).toMatch(/^This pivot.*fewer values.*filter.*headings/i);
        continue;
      }
      // A rank and a value for each key, then the key down that settles ties.
      expect(made.built.keys).toHaveLength(17);
      expect(made.request.text).not.toContain("elsewhere");
    }
  });
});

/** Eight sort keys: cells under headings shown, one under a heading that is not, each measure in turn. */
function eightSorts(keys: readonly (string | null)[]): ViewPivot["sort"] {
  return [...keys.slice(0, 6), null, "elsewhere"].map((across, i) => ({
    by: { kind: "cell", name: `m${i % 6}`, across },
    direction: i % 2 ? "desc" : "asc",
  }));
}

forEachEngine(({ engines, it: test }) => {
  test("reads a pivot of a few headings in the order of eight keys", async () => {
    for (const engine of engines) {
      const { statement, pivot, keys, create } = example(
        { ...engine.descriptor, dialect: engine.dialect },
        true,
        "eight_sorts",
      );
      await create(engine);
      const shown = [...keys.slice(0, 6), null];
      pivot.sort = eightSorts(shown);
      const { request, columns } = statement({ ...page, keys: shown });
      const rows = await engine.raw(request.text, request.params, request.kinds);
      // "d" is yes for the headings at even places, the first among them.
      const at = columns.findIndex((c) => c.name === "__c0_0");
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => (row[at] === null ? null : Number(row[at])))).toEqual([0.5, null]);
    }
  }, 120000);
  test("orders the four pivot states in both directions through single-row places", async () => {
    for (const engine of engines) {
      const { statement, pivot, keys, create } = example({
        ...engine.descriptor,
        dialect: engine.dialect,
      });
      await create(engine);
      for (const direction of ["asc", "desc"] as const) {
        pivot.sort = [{ by: { kind: "cell", name: "m0", across: "East" }, direction }];
        let place: Place | null = null;
        const seen: Value[][] = [];
        for (let i = 0; i < 5; i++) {
          const { request, columns, decoding, built } = statement({ ...page, keys }, place);
          expect(request.text).toMatch(/GROUP BY/);
          const rows = await engine.raw(request.text, request.params, request.kinds);
          const values =
            rows[0]?.map((v, j) => decode(v, decoding[j] ?? { baseType: "unknown" }, zones)) ?? [];
          const index = (name: string) => columns.findIndex((c) => c.name === name);
          const at = (name: string) => values[index(name)] ?? null;
          seen.push([at("__key"), at("__c0_0"), at("__n0"), Number(at("__s0_0"))]);
          place = placeAfter(
            [built.placeColumns.map(at)],
            built.keys.map((k) => columns[index(k.column)]?.baseType ?? "unknown"),
            place,
            0,
            built.exact,
          );
          expect(place?.values).toHaveLength(3);
          expect(at("__rows")).toBe(5);
          expect(at("__records")).toBe(6);
        }
        const numbers: Value[][] = [
          ["E", 2, 1, 0],
          ["D", 8, 1, 0],
        ];
        expect(seen).toEqual([
          ...(direction === "asc" ? numbers : numbers.reverse()),
          ["C", null, 2, 1],
          ["A", null, 1, 0],
          ["B", null, 0, 0],
        ]);
      }
    }
  }, 120000);
  test("tells one text and one yes or no from several, by the text's bytes", async () => {
    for (const engine of engines) {
      const { statement, pivot, keys, create } = example(
        { ...engine.descriptor, dialect: engine.dialect },
        false,
        "pivot_words",
        true,
      );
      await create(engine, [
        // Alike but for an accent, a blank at the end, or case.
        ["accent", "East", "e", true],
        ["accent", "East", "é", true],
        ["blank", "East", "red", false],
        ["blank", "East", "red ", false],
        ["case", "East", "Red", true],
        ["case", "East", "red", false],
        ["late", "East", "é", false],
        ["none", "East", null, null],
        ["one", "East", "red", true],
        ["one", "East", "red", true],
        ["one", "East", null, null],
        ["upper", "East", "Zed", true],
        ["west", "West", "red", true],
      ]);
      // Each row down: its text, whether several, its yes or no, whether several.
      const cells: Record<string, Value[]> = {
        accent: [null, 1, true, 0],
        blank: [null, 1, false, 0],
        case: [null, 1, null, 1],
        late: ["é", 0, false, 0],
        none: [null, 0, null, 0],
        one: ["red", 0, true, 0],
        upper: ["Zed", 0, true, 0],
        west: [null, 0, null, 0],
      };
      const orders = [
        ["m0", "asc", ["upper", "one", "late", "accent", "blank", "case", "none", "west"]],
        ["m0", "desc", ["late", "one", "upper", "accent", "blank", "case", "none", "west"]],
        ["m1", "asc", ["blank", "late", "accent", "one", "upper", "case", "none", "west"]],
        ["m1", "desc", ["accent", "one", "upper", "blank", "late", "case", "none", "west"]],
      ] as const;
      for (const [name, direction, order] of orders) {
        pivot.sort = [{ by: { kind: "cell", name, across: "East" }, direction }];
        let place: Place | null = null;
        const seen: Value[][] = [];
        for (let i = 0; i < order.length; i++) {
          const { request, columns, decoding, built } = statement({ ...page, keys }, place);
          const rows = await engine.raw(request.text, request.params, request.kinds);
          const values =
            rows[0]?.map((v, j) => decode(v, decoding[j] ?? { baseType: "unknown" }, zones)) ?? [];
          const at = (name: string) => values[columns.findIndex((c) => c.name === name)] ?? null;
          const type = (name: string) =>
            columns.find((c) => c.name === name)?.baseType ?? "unknown";
          seen.push([
            at("__key"),
            at("__c0_0"),
            Number(at("__s0_0")),
            at("__c0_1"),
            Number(at("__s0_1")),
          ]);
          place = placeAfter(
            [built.placeColumns.map(at)],
            built.keys.map((k) => type(k.column)),
            place,
            0,
            built.exact,
          );
        }
        expect(seen, `${engine.name}, ${name} ${direction}`).toEqual(
          order.map((key) => [key, ...(cells[key] ?? [])]),
        );
      }
    }
  }, 120000);
  test("reads six pivot values by 64 headings and totals the additive measures", async () => {
    for (const engine of engines) {
      const { statement, pivot, keys, create } = example(
        { ...engine.descriptor, dialect: engine.dialect },
        true,
      );
      await create(engine);
      for (const part of ["only", "sum"] as const) {
        if (part === "sum") {
          for (const measure of pivot.aggregates)
            if (measure.of.kind === "column") measure.of.function = part;
          pivot.totals = { row: true, columns: true };
        }
        for (const window of [
          { ...page, keys },
          { part: "totals" as const, keys },
        ]) {
          const { request, columns } = statement(window);
          const rows = await engine.raw(request.text, request.params, request.kinds);
          expect(rows).toHaveLength(window.part === "pivot" ? 2 : 1);
          expect(rows[0]).toHaveLength(columns.length);
          if (window.part === "pivot")
            expect(Number(rows[0]?.[columns.findIndex((c) => c.name === "__c0_0")])).toBe(0.5);
        }
      }
    }
  }, 120000);
});

// The SQL fixture writes InfluxDB strings in line protocol. Read both
// groupings and use the exact strings returned as the cell parameters.
forEachEngine(
  ({ engines, it: test }) => {
    test("carries a NUL on both axes with and without its prefix", async () => {
      for (const engine of engines) {
        for (const other of ["a", "x"]) {
          const table = `pivot_nul_${other}`;
          const { statement, pivot } = example(
            { ...engine.descriptor, dialect: engine.dialect },
            false,
            table,
          );
          const { types } = engine.descriptor;
          const value = "a\0b";
          await engine.create(
            table,
            [
              ["d", types.text],
              ["a", types.text],
              ["v0", types.double],
            ],
            [
              [other, other, 1],
              [value, value, 2],
            ],
          );
          pivot.sort = [];
          const read = async (window: ViewWindow) => {
            const { request, columns } = statement(window);
            const rows = await engine.raw(request.text, request.params, request.kinds);
            return rows.map((row) =>
              Object.fromEntries(columns.map((column, i) => [column.name, row[i]])),
            );
          };
          const axis = await read({ ...page, part: "across", keys: [], limit: 64 });
          const keys = axis.map((row) => String(row.__key));
          expect(keys).toEqual([value, other].sort());
          const body = await read({ ...page, keys, limit: 2 });
          expect(body.map((row) => row.__key)).toEqual(keys);
          const i = keys.indexOf(value);
          expect(Number(body[i]?.[`__c${i}_0`])).toBe(2);
        }
      }
    });
  },
  { of: [INFLUXDB] },
);
