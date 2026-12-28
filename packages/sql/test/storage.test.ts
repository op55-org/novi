import type { Expr, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, keyClassification, lit, metadataFrom, parseIsoText } from "@novi/core";
import { resolve, resolveRelativeTimes } from "@novi/query";
import { describe, expect, it } from "vitest";
import { compile, type Dialect, ident, raw, render, sql, storedPresence } from "../src/index.ts";
import { type EngineDescriptor, forEachDialect, forEachEngine, run } from "./engines.ts";
import { DATASOURCE, schemaOf } from "./fixtures.ts";
import { column, NOW, NY, STORAGES, timesQuery, timesRelation } from "./stored-times.ts";

/**
 * Filters on stored times stay ranges of the stored column, so an engine can
 * skip data with an index, a partition, or a zone map; and ISO text is read
 * value by value (R1), each value the instant it names.
 */

/**
 * The filters of the invariant, on a column: constants of every kind, a
 * range, a day (R4), a relative period, a bucket compared with a constant
 * (R3, the drill from a bar), and `time-range`. All in January, far from
 * any clock change.
 */
const filters = (name: string): [string, Expr][] => {
  const at = col(name);
  const instant = (text: string) => lit(text, "datetime");
  const month = call("time-bucket", [at], { unit: "month" });
  return [
    [">= instant", call(">=", [at, instant("2026-01-10T12:00:00Z")])],
    ["< instant", call("<", [at, instant("2026-01-10T12:00:00Z")])],
    ["= instant", call("=", [at, instant("2026-01-10T12:00:00Z")])],
    [
      "between",
      call("between", [at, instant("2026-01-05T00:00:00Z"), instant("2026-01-09T00:00:00Z")]),
    ],
    ["is on a day", call("=", [at, lit("2026-01-15", "date")])],
    ["after a day", call(">", [at, lit("2026-01-15", "date")])],
    [
      "previous 7 days",
      call("time-relative", [at], {
        direction: "last",
        amount: 7,
        unit: "day",
        includeCurrent: false,
      }),
    ],
    ["bucket = constant", call("=", [month, instant("2026-01-01T05:00:00Z")])],
    ["bucket < constant", call("<", [month, instant("2026-01-01T05:00:00Z")])],
    ["time-range", call("time-range", [at, lit("2026-01-01", "date"), lit("2026-01-31", "date")])],
  ];
};

const literally = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The WHERE clause of a compiled filter on `times`. */
function whereOf(descriptor: EngineDescriptor, name: string, filter: Expr): string {
  const where = textOf(descriptor, filter)
    .split("\n")
    .find((line) => line.startsWith("WHERE "));
  expect({ name, where }).not.toEqual({ name, where: undefined });
  return where ?? "";
}

/** The statement of a filter on `times`. */
function textOf(descriptor: EngineDescriptor, filter: Expr): string {
  const { dialect } = descriptor;
  const schema = descriptor.schema === null ? null : "shop";
  const metadata = metadataFrom([timesRelation(schema, descriptor.types)]);
  const query = resolveRelativeTimes(timesQuery(schema, filter), NOW, NY, 1);
  const resolved = resolve(query, metadata);
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, dialect, {
    reportTimeZone: NY,
    sourceTimeZone: NY,
    weekStart: 1,
  }).request.text;
}

forEachDialect((descriptor) => {
  const { dialect } = descriptor;
  describe("filters on stored times", () => {
    for (const spec of STORAGES) {
      it(`stay ranges of the stored column: ${spec.storage}`, (context) => {
        // A storage the dialect does not keep in the order of its times is converted first.
        if (!dialect.time.ordered.has(spec.storage)) {
          context.skip(
            `${dialect.displayName} does not keep ${spec.storage} in the order of its times (Dialect.time.ordered): its filters convert it.`,
          );
          return;
        }
        const stored = `t0.${dialect.quoteIdentifier(spec.name)}`;
        // The column, bare, on the left of a comparison (constants are bound values).
        const bare = new RegExp(`\\(${literally(stored)} (<|<=|=|>=|>) `, "g");
        // The dialect's check that a stored value is present, which a range of its type takes beside it.
        const present = dialect.storedRead?.(sql`${raw("t0")}.${ident(spec.name)}`, {
          baseType: spec.type,
          databaseType: descriptor.types[spec.kind],
        })?.present;
        // Only ignore the two declared presence tests, each bound at the same
        // position whatever comes before it. A presence test can itself be a
        // bound of the column, so each value is written beside its position:
        // a filter's own bound is no presence test.
        const shape: Dialect = {
          ...dialect,
          bind(_, value, ...rest) {
            const bound = dialect.bind(1, value, ...rest);
            return { ...bound, text: `${bound.text} /* ${String(value)} */` };
          },
        };
        const field = column(spec.name, spec.type, spec.storage, descriptor.types[spec.kind]);
        const visible = storedPresence(
          shape,
          { reportTimeZone: NY, sourceTimeZone: NY, weekStart: 1 },
          sql`${raw("t0")}.${ident(spec.name)}`,
          field,
          "reference",
        );
        const checks = [present, visible].flatMap((check) =>
          check ? [render(check, shape).text] : [],
        );
        // A count whose type promises no whole number is compared as it is read too, beside its range.
        const counted = keyClassification(
          { baseType: "integer", databaseType: descriptor.types[spec.kind] },
          dialect.keyTypes,
        );
        if (spec.storage.startsWith("epoch") && typeof counted?.keepsKeyOnTransfer === "string") {
          const reading = { type: "datetime", sourceZone: NY } as const;
          const read = shape.time.read(
            sql`${raw("t0")}.${ident(spec.name)}`,
            spec.storage,
            reading,
          );
          checks.push(render(read.sql, shape).text);
        }
        for (const [label, filter] of filters(spec.name)) {
          const written = whereOf({ ...descriptor, dialect: shape }, label, filter);
          const where = checks.reduce(
            (text, check) => text.replaceAll(check, "(present)"),
            written,
          );
          const uses = where.split(stored).length - 1;
          const ranges = where.match(bare) ?? [];
          expect({ label, uses, ranges: ranges.length, where }).toEqual({
            label,
            uses,
            ranges: uses,
            where,
          });
          // A comparison no row can meet ("= 07:00" on a column of days) reads nothing.
          if (where !== "WHERE (1 = 0)") expect(uses).toBeGreaterThan(0);
        }
      });
    }

    it("keep a coarse range on a local column beside the exact condition near a clock change", (context) => {
      {
        if (!dialect.time.ordered.has("local")) {
          context.skip(
            `${dialect.displayName} does not keep local readings in the order of their times (Dialect.time.ordered).`,
          );
          return;
        }
        const stored = `t0.${dialect.quoteIdentifier("local")}`;
        // 06:30 UTC on 1 November is 01:30 EST, a reading New York's clock shows twice.
        const where = whereOf(
          descriptor,
          "near",
          call(">=", [col("local"), lit("2026-11-01T06:30:00Z", "datetime")]),
        );
        expect({ dialect: dialect.id, where }).toEqual({
          dialect: dialect.id,
          where: expect.stringMatching(new RegExp(`\\(${literally(stored)} >= `)),
        });
      }
    });

    it("are converted where the stored text may not sort as its time does", () => {
      // ISO text on every engine (R1 first), and what else the dialect does not keep in order.
      expect(dialect.time.ordered.has("iso-text")).toBe(false);
      for (const spec of STORAGES) {
        if (dialect.time.ordered.has(spec.storage)) continue;
        const filter = filters(spec.name)[0]?.[1] as Expr;
        // Read in the condition, or beside the table by a name the condition reads.
        const read =
          dialect.applies === true
            ? textOf(descriptor, filter).split("CROSS APPLY").slice(1).join()
            : whereOf(descriptor, spec.storage, filter);
        expect(read).toContain(dialect.quoteIdentifier(spec.name));
      }
    });
  });
});

forEachEngine(({ engines, it }) => {
  it("read ISO text value by value, each the instant it names (R1)", async () => {
    const texts = [
      "2026-03-08T06:30:00Z",
      "2026-03-08T12:00:00+05:30",
      "2026-03-08T01:30:00-05:00",
      "2026-03-08T06:30:00+0000",
      "2026-03-08T07:30:00.250+00",
      "2026-03-08 01:30:00",
      "2026-03-08T02:30:00",
      "2026-03-08T01:30",
      "2026-03-08",
      "2024-02-29T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "2026-02-30",
      "2026-03-08T24:00:00Z",
      "2026-03-08T06:30:00+15:00",
      "2026-3-8",
      " 2026-03-08T06:30:00Z",
      "0000-01-01T00:00:00Z",
      "not a time",
      "",
      null,
      // Past milliseconds, cut: never rounded into the next day.
      "2026-01-01T23:59:59.999999999Z",
      "2026-01-01T23:59:59.9995Z",
      "2026-03-08T01:30:00.123456789",
      // A line's end after the text: not ISO text (a pattern's `$` may match before it).
      "2026-03-08T06:30:00Z\n",
      "2026-03-08\n",
    ];
    for (const engine of engines) {
      const schema = schemaOf(engine.id);
      await engine.create(
        "texts",
        [
          ["id", engine.descriptor.types.integer],
          ["text", engine.descriptor.types.text],
        ],
        texts.map((text, index) => [index + 1, text]),
      );
      const relation: RelationInfo = {
        schema,
        name: "texts",
        displayName: "Texts",
        columns: [
          column("id", "integer", null, engine.descriptor.types.integer),
          column("text", "datetime", "iso-text", engine.descriptor.types.text),
        ],
      };
      const metadata = metadataFrom([relation]);
      const read = async (filter?: Expr) => {
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema, table: "texts" },
          stages: [
            {
              ...(filter ? { filters: [filter] } : {}),
              fields: [col("id"), col("text")],
              orderBy: [{ by: col("id"), direction: "asc" }],
            },
          ],
        };
        const compiled = compile(resolve(query, metadata), engine.dialect, {
          reportTimeZone: "UTC",
          sourceTimeZone: NY,
          weekStart: 1,
        });
        return run(engine, compiled.request, compiled.decoding, {
          reportTimeZone: "UTC",
          sourceTimeZone: NY,
        });
      };
      const expected = texts.map((text, index) => [
        index + 1,
        text === null ? null : parseIsoText(text, NY),
      ]);
      expect({ engine: engine.name, rows: await read() }).toEqual({
        engine: engine.name,
        rows: expected,
      });
      // The first six name 06:30 UTC or 07:30 UTC; a range keeps those of 06:30, and
      // the last but its milliseconds.
      const kept = await read(
        call("time-range", [
          col("text"),
          lit("2026-03-08T06:30:00Z", "datetime"),
          lit("2026-03-08T07:00:00Z", "datetime"),
        ]),
      );
      expect({ engine: engine.name, ids: kept.map((row) => row[0]) }).toEqual({
        engine: engine.name,
        ids: [1, 2, 3, 4, 6, 8, 23],
      });
    }
    // The hand-worked readings behind the expectations.
    const at = (text: string) => new Date(parseIsoText(text, NY) as number).toISOString();
    expect(at("2026-03-08T12:00:00+05:30")).toBe("2026-03-08T06:30:00.000Z");
    expect(at("2026-03-08T07:30:00.250+00")).toBe("2026-03-08T07:30:00.250Z");
    // An unzoned reading is New York's; one its clock skips is the instant after.
    expect(at("2026-03-08 01:30:00")).toBe("2026-03-08T06:30:00.000Z");
    expect(at("2026-03-08T02:30:00")).toBe("2026-03-08T07:30:00.000Z");
    expect(at("2026-03-08")).toBe("2026-03-08T05:00:00.000Z");
    expect(at("2026-01-01T23:59:59.999999999Z")).toBe("2026-01-01T23:59:59.999Z");
    for (const text of ["2026-02-29T00:00:00Z", "2026-02-30", "2026-03-08T24:00:00Z", "2026-3-8"]) {
      expect(parseIsoText(text, NY)).toBeNull();
    }
    for (const text of [
      "2026-03-08T06:30:00+15:00",
      " 2026-03-08T06:30:00Z",
      "0000-01-01T00:00:00Z",
    ]) {
      expect(parseIsoText(text, NY)).toBeNull();
    }
  });
});
