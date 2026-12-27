import type { RelationInfo, TableView } from "@novi/core";
import { call, col, metadataFrom, TABLE_VIEW_VERSION } from "@novi/core";
import {
  isViewRefusal,
  outputColumns,
  type ReadingOrder,
  resolve,
  VIEW_SOURCE,
  windowQuery,
} from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import { compile } from "../src/index.ts";
import { type Engine, forEachDialect, forEachEngine, type Value } from "./engines.ts";
import { DATASOURCE, schemaOf } from "./fixtures.ts";
import { limitText } from "./row-limit.ts";
import {
  alike,
  builtOn,
  create,
  expectWindows,
  info,
  LABEL,
  NO_SORT,
  orderOf,
  pivotWindows,
  type Question,
  questionOf,
  ROWS,
  read,
  readAllOf,
  reading,
  runWindow,
  SETTINGS,
  sortsOf,
  structured,
  whole,
  windowed,
  written,
} from "./window-reading.ts";

/**
 * Windows of a question's rows (`windowQuery`), read a window at a time
 * from places, are the rows the same view reads at once, value for value,
 * on every engine: sorted by each column both ways, with ties in the sort
 * key, missing values, doubles stored infinite or not a number, whole
 * numbers past a double's, and times finer than the millisecond they are
 * shown to; and a table without a key, whose rows repeat in every column.
 */

forEachEngine(({ engines, it: test }) => {
  beforeAll(async () => {
    for (const engine of engines) await create(engine);
  });

  /** Skips the case where the engine cannot compare text by its bytes, and so reads on no table without a key. */
  const keylessOrSkip = (engine: Engine, question: Question, skip: (note: string) => void) => {
    if (engine.dialect.textBytes !== null) return;
    const order = orderOf(engine, question, sortsOf(question.columns)[0] ?? NO_SORT);
    expect(isViewRefusal(order) && order.code).toBe("unsortable");
    skip(
      `${engine.dialect.displayName} compares text by a collation and cannot by its bytes: a table without a key does not read on.`,
    );
  };

  describe("windows of a table with a key", () => {
    test("read every row once, in the order the view reads them at once, by each column both ways", async () => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, windowed(engine)));
        for (const view of sortsOf(question.columns)) {
          const subject = reading(engine, question, view);
          expect(await whole(subject)).toHaveLength(ROWS);
          await expectWindows(subject, [1, 7]);
        }
      }
    });

    test("read on in the question's own order where the view has none", async () => {
      for (const engine of engines) {
        const question = structured(
          questionOf(engine, windowed(engine), {
            orderBy: [{ by: col("grp"), direction: "desc" }],
          }),
        );
        const subject = reading(engine, question, NO_SORT);
        expect(subject.order.keys).toEqual([
          { column: "grp", direction: "desc" },
          { column: "id", direction: "asc", present: true },
        ]);
        await expectWindows(subject, [3]);
      }
    });

    test("read a view of a question with its own sort and limit within its rows", async () => {
      for (const engine of engines) {
        const question = structured(
          questionOf(engine, windowed(engine), {
            orderBy: [{ by: col("id"), direction: "desc" }],
            limit: 15,
          }),
        );
        const subject = reading(engine, question, {
          version: TABLE_VIEW_VERSION,
          sort: [{ column: "time", direction: "asc" }],
        });
        const all = await whole(subject);
        expect(all.map((row) => row[0]).sort((a, b) => Number(a) - Number(b))).toEqual(
          Array.from({ length: 15 }, (_, index) => ROWS - 14 + index),
        );
        await expectWindows(subject, [1, 4]);
      }
    });

    test("read a summarized question's groups on, by its groupings", async () => {
      for (const engine of engines) {
        const question = structured(
          questionOf(engine, windowed(engine), {
            breakouts: [
              { name: "grp", expr: col("grp") },
              { name: "flag", expr: col("flag") },
            ],
            aggregations: [{ name: "count", expr: call("count", []) }],
          }),
        );
        const subject = reading(engine, question, NO_SORT);
        expect(subject.order.unique).toBe(true);
        await expectWindows(subject, [1, 2]);
      }
    });
  });

  describe("windows of groups and totals", () => {
    /** The rows of the keyed table, read at once in the order of their ids. */
    const rowsOf = async (engine: Engine, question: Question) =>
      whole(
        reading(engine, question, {
          version: TABLE_VIEW_VERSION,
          sort: [{ column: "id", direction: "asc" }],
        }),
      );
    const COLUMN = { id: 0, big: 3, time: 4, day: 6, flag: 7 } as const;
    const VIEW: TableView = {
      version: TABLE_VIEW_VERSION,
      sort: [],
      groups: {
        by: [
          { kind: "value", column: "flag" },
          { kind: "value", column: "day" },
        ],
        aggregates: [
          { name: "ids", of: { kind: "column", function: "sum", column: "id" } },
          { name: "mean", of: { kind: "column", function: "avg", column: "id" } },
          { name: "largest", of: { kind: "column", function: "max", column: "big" } },
          { name: "first", of: { kind: "column", function: "min", column: "time" } },
          { name: "listed", of: { kind: "rows" } },
        ],
        sort: [{ by: { kind: "aggregate", name: "ids" }, direction: "desc" }],
      },
      totals: [
        { name: "ids", of: { kind: "column", function: "sum", column: "id" } },
        { name: "largest", of: { kind: "column", function: "max", column: "big" } },
        { name: "first", of: { kind: "column", function: "min", column: "time" } },
      ],
    };

    /** Missing last, false before true, numbers by value, text by its digits' value. */
    const compare = (a: Value, b: Value): number => {
      if (a === b) return 0;
      if (a === null) return 1;
      if (b === null) return -1;
      if (typeof a === "string" && typeof b === "string" && /^-?\d+$/.test(a) && /^-?\d+$/.test(b))
        return BigInt(a) < BigInt(b) ? -1 : 1;
      return Number(a) < Number(b) ? -1 : 1;
    };
    const largest = (values: Value[]): Value =>
      values.reduce<Value>(
        (best, value) =>
          value !== null && (best === null || compare(value, best) > 0) ? value : best,
        null,
      );
    const smallest = (values: Value[]): Value =>
      values.reduce<Value>(
        (best, value) =>
          value !== null && (best === null || compare(value, best) < 0) ? value : best,
        null,
      );

    test("pivots milliseconds before year one as the question reads them", async () => {
      for (const engine of engines) {
        const types = engine.descriptor.types;
        const time = info("stamp", "datetime", types.bigint);
        time.temporalStorage = "epoch-ms";
        const relation = {
          schema: schemaOf(engine.id),
          name: "pivot_time",
          displayName: "Times",
          columns: [
            info("id", "integer", types.integer, true),
            info("label", "string", types.text),
            time,
          ],
        };
        const ancient = -62167219200000;
        await engine.create(
          relation.name,
          [
            ["id", types.integer],
            ["label", types.text],
            ["stamp", types.bigint],
          ],
          [
            [1, "a", ancient],
            [2, "a", -1],
            [3, "a", null],
          ],
        );
        const question = structured(questionOf(engine, relation));
        const rows = await rowsOf(engine, question);
        const run = pivotWindows(engine, question, {
          by: [{ kind: "value", column: "id" }],
          across: { kind: "value", column: "label" },
          maxKeys: 1,
          acrossOrder: "asc",
          sort: [],
          totals: { row: false, columns: false },
          aggregates: [
            { name: "stamp", of: { kind: "column", column: "stamp", function: "only" } },
          ],
        });
        const answer = await run({ part: "pivot", keys: ["a"], after: null, skip: 0, limit: 3 });
        // The test driver's Date parser cannot read PostgreSQL's "1 BC".
        // Use the input millisecond as the oracle where the question has a
        // timestamp. Engines outside their timestamp range give null.
        expect(answer.rows).toEqual([
          [1, 1, rows[0]?.[2] === null ? null : ancient],
          [2, 1, -1],
          [3, 1, null],
        ]);
      }
    });

    test("pivots a looked-up column through the engine's exact text key", async () => {
      for (const engine of engines) {
        const relation = windowed(engine);
        const rows = await rowsOf(engine, structured(questionOf(engine, relation)));
        const d = engine.descriptor;
        const labels = ["a", "A", "a ", "b", "B", "é"];
        const lookup = {
          name: "pivot_labels",
          schema: relation.schema,
          displayName: "Labels",
          columns: [
            info("code", "string", d.types.text, true),
            info("label", "integer", d.types.integer),
          ],
        };
        await engine.create(
          lookup.name,
          [
            ["code", d.keys.folded ?? d.types.text],
            ["label", d.types.integer],
          ],
          labels.map((label, i) => [label, i]),
        );
        const field = relation.columns.find((column) => column.name === "grp");
        if (!field) throw new Error("Missing group.");
        field.foreignKey = { schema: lookup.schema, table: lookup.name, column: "code" };
        const resolved = resolve(
          {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "table", schema: relation.schema, table: relation.name },
            stages: [{ fields: [col("label", { via: ["grp"] }), col("flag")] }],
          },
          { ...metadataFrom([relation, lookup]), keyTypes: engine.dialect.keyTypes },
        );
        if (
          d.keys.none ||
          d.keys.refused?.includes("string") ||
          d.keys.refused?.includes(d.types.text)
        ) {
          expect(resolved.diagnostics[0]?.message).toMatch(/cannot be matched exactly/);
          continue;
        }
        expect(resolved.diagnostics).toEqual([]);
        const question = structured(resolved);
        const column = question.columns[0]?.name;
        if (!column) throw new Error("Missing label.");
        const run = pivotWindows(engine, question, {
          by: [{ kind: "value", column }],
          across: { kind: "value", column: "flag" },
          maxKeys: 3,
          acrossOrder: "asc",
          sort: [],
          aggregates: [{ name: "amount", of: { kind: "rows" } }],
          totals: { row: true, columns: true },
        });
        const flags = [false, true, null];
        const read = await run({ part: "pivot", keys: flags, limit: 10, after: null, skip: 0 });
        const expected = [...labels, null].flatMap((label, i) => {
          const group = rows.filter((row) => row[1] === label);
          return group.length
            ? [
                [
                  label === null ? null : i,
                  ...flags.flatMap((flag) => {
                    const count = group.filter((row) => row[7] === flag).length;
                    return [count, count];
                  }),
                  group.length,
                ],
              ]
            : [];
        });
        expect(read.rows).toEqual(expected);
      }
    });

    test("pivots the whole answer, with a missing key in both directions, exact single values and bound labels", async () => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, windowed(engine)));
        const rows = await rowsOf(engine, question);
        const keys = ["B", "a", "a ", "b", "é", null];
        const pivot: NonNullable<TableView["pivot"]> = {
          by: [{ kind: "value", column: "flag" }],
          across: { kind: "value", column: "grp" },
          maxKeys: 6,
          acrossOrder: "asc",
          sort: [],
          totals: { row: false, columns: false },
          aggregates: [
            { name: "amount", of: { kind: "column", column: "x", function: "sum" } },
            { name: "number", of: { kind: "column", column: "big", function: "only" } },
            { name: "when", of: { kind: "column", column: "time", function: "only" } },
          ],
        };
        const run = pivotWindows(engine, question, pivot);
        const page = { after: null, skip: 0, limit: 6 };
        expect((await run({ ...page, part: "across" })).rows).toEqual(keys.map((key) => [key]));
        const sum = (members: Value[][]) => {
          const values = members.flatMap((row) => (typeof row[2] === "number" ? [row[2]] : []));
          return values.length ? values.reduce((total, n) => total + n, 0) : null;
        };
        const only = (members: Value[][], at: number) => {
          const values = new Set(members.flatMap((row) => (row[at] == null ? [] : [row[at]])));
          return values.size === 1 ? [...values][0] : null;
        };
        const list = { ...page, part: "pivot" as const, keys, limit: 2 };
        const expected = [false, true, null].map((flag) => [
          flag,
          ...keys.flatMap((key) => {
            const members = rows.filter((row) => row[7] === flag && row[1] === key);
            return [members.length, sum(members), only(members, 3), only(members, 4)];
          }),
        ]);
        expect((await run({ ...list, keys: [LABEL], limit: 4 })).rows).toEqual(
          [false, true, null].map((flag) => [flag, 0, null, null, null]),
        );
        const page1 = await run(list);
        expect(page1.next).not.toBeNull();
        expect([...page1.rows, ...(await run(list, page1.next)).rows]).toEqual(expected);
        pivot.aggregates = pivot.aggregates.slice(0, 1);
        pivot.totals = { row: true, columns: true };
        const kept = keys.slice(0, 2);
        pivot.maxKeys = 2;
        expect((await run({ part: "totals" })).rows).toEqual([[3, 6, sum(rows)]]);
        pivot.sort = [{ by: { kind: "cell", name: "amount", across: "a" }, direction: "desc" }];
        const sorted = [false, true, null]
          .map((flag) => {
            const group = rows.filter((row) => row[7] === flag);
            return [
              flag,
              ...kept.flatMap((key) => {
                const cell = group.filter((row) => row[1] === key);
                return [cell.length, sum(cell)];
              }),
              sum(group),
            ];
          })
          .sort((a, b) => compare(b[4] ?? null, a[4] ?? null));
        expect((await run({ ...list, keys: kept, limit: 4 })).rows).toEqual(sorted);

        // Group on the values the answer shows, including both signs of
        // zero, non-finite values shown as missing and submillisecond times.
        pivot.maxKeys = 64;
        pivot.sort = [];
        pivot.across = { kind: "value", column: "flag" };
        pivot.aggregates = [{ name: "n", of: { kind: "rows" } }];
        const flags = [false, true, null];
        for (const [column, index] of [
          ["x", 2],
          ["big", 3],
          ["time", 4],
          ["day", 6],
        ] as const) {
          pivot.by = [{ kind: "value", column }];
          const distinct = [...new Set(rows.map((row) => row[index] ?? null))];
          const body = await run({ ...list, keys: flags, limit: 64 });
          expect(body.rows.length, column).toBe(distinct.length);
          for (const key of distinct) {
            const matching = rows.filter((row) => row[index] === key);
            expect(body.rows.find((r) => r[0] === key)?.slice(1), column).toEqual([
              ...flags.flatMap((flag) => {
                const n = matching.filter((row) => row[7] === flag).length;
                return [n, n];
              }),
              matching.length,
            ]);
          }
          expect((await run({ part: "totals" })).rows[0]?.slice(0, 2), column).toEqual([
            distinct.length,
            flags.length,
          ]);
        }
      }
    });

    test("reads the cells of rows by their keys under a later block, with the records its keys account for", async () => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, windowed(engine)));
        const rows = await rowsOf(engine, question);
        const at = { grp: 1, x: 2, big: 3, time: 4, day: 6, flag: 7 } as const;
        const missing = new Set<string>();
        const ids = (members: Value[][]) =>
          members.length ? members.reduce((sum, row) => sum + Number(row[0]), 0) : null;
        for (const [i, [down, across]] of (
          [
            ["flag", "grp"],
            ["grp", "big"],
            ["big", "time"],
            ["time", "day"],
            ["day", "x"],
            ["x", "grp"],
          ] as const
        ).entries()) {
          const acrossOrder = i % 2 ? "desc" : "asc";
          const pivot: NonNullable<TableView["pivot"]> = {
            by: [{ kind: "value", column: down }],
            across: { kind: "value", column: across },
            maxKeys: 64,
            acrossOrder,
            sort: [],
            totals: { row: true, columns: true },
            aggregates: [{ name: "n", of: { kind: "column", column: "id", function: "sum" } }],
          };
          const run = pivotWindows(engine, question, pivot, true);
          const label = `${engine.name}: ${down} by ${across}, ${acrossOrder}`;
          const under = (key: Value) => rows.filter((row) => (row[at[across]] ?? null) === key);
          // Each key with its records and its total, in one statement of its own.
          const list = await run({ part: "across", after: null, skip: 0, limit: 64 });
          const keys = list.rows.map((row) => row[0] ?? null);
          expect(new Set(keys), label).toEqual(new Set(rows.map((row) => row[at[across]] ?? null)));
          // A missing key is the last, in either direction.
          if (keys.includes(null)) missing.add(acrossOrder);
          expect(keys.indexOf(null), label).toBe(keys.includes(null) ? keys.length - 1 : -1);
          expect(list.names, label).toEqual(["__key", "__members", "__t0"]);
          expect(list.rows, label).toEqual(
            keys.map((key) => [key, under(key).length, ids(under(key))]),
          );
          // Three rows, the missing one too where there is one, under each two keys: and as if the
          // second of a block were not listed, whose records the block still has to account for.
          const downs = [...new Set(rows.map((row) => row[at[down]] ?? null))];
          const named = [
            ...downs.filter((key) => key !== null).slice(0, 2),
            ...downs.filter((key) => key === null),
          ];
          for (let from = 0; from < keys.length; from += 3) {
            const span = keys.slice(from, from + 3);
            const block = span.filter((_, i) => i !== 1);
            const last = from + 3 >= keys.length;
            const read = await run({
              part: "cells",
              rows: named,
              keys: block,
              ...(from > 0 ? { past: keys[from - 1] } : {}),
              ...(last ? { last } : {}),
            });
            const counted = from > 0 || !last;
            expect(read.names, label).toEqual([
              "__key",
              "__members",
              ...(counted ? ["__within"] : []),
              ...block.flatMap((_, i) => [`__n${i}`, `__c${i}_0`]),
              "__t0",
            ]);
            const cells = named.map((key) => {
              const own = rows.filter((row) => (row[at[down]] ?? null) === key);
              const of = (key_: Value) => own.filter((row) => (row[at[across]] ?? null) === key_);
              return [
                key,
                own.length,
                ...(counted ? [span.flatMap(of).length] : []),
                ...block.flatMap((each) => [of(each).length, ids(of(each))]),
                ids(own),
              ];
            });
            // They come in no order.
            expect(new Map(read.rows.map((row) => [row[0], row])), label).toEqual(
              new Map(cells.map((row) => [row[0], row])),
            );
            const page = await run({
              part: "pivot",
              after: null,
              skip: 0,
              limit: 1,
              keys: block,
              ...(from > 0 ? { past: keys[from - 1] } : {}),
              ...(last ? { last } : {}),
            });
            expect(page.rows[0]?.[page.names.indexOf("__shown")], label).toBe(
              block.flatMap(under).length,
            );
          }
        }
        expect(missing, engine.name).toEqual(new Set(["asc", "desc"]));
      }
    });

    /** A level's groups as the rows say: value, rows, subgroups (above the last level), and the aggregates. */
    function expected(rows: Value[][], at: number, under: number | undefined): Value[][] {
      const groups = new Map<Value, Value[][]>();
      for (const row of rows) {
        const key = row[at] ?? null;
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      const listed = [...groups.entries()].map(([value, members]) => {
        const ids = members.map((row) => Number(row[COLUMN.id]));
        const sum = ids.reduce((total, id) => total + id, 0);
        const children =
          under === undefined ? [] : [new Set(members.map((row) => row[under] ?? null)).size];
        return [
          value,
          members.length,
          ...children,
          sum,
          sum / ids.length,
          largest(members.map((row) => row[COLUMN.big] ?? null)),
          smallest(members.map((row) => row[COLUMN.time] ?? null)),
          members.length,
        ];
      });
      return listed.sort(
        (a, b) =>
          compare(
            b[2 + (under === undefined ? 0 : 1)] ?? null,
            a[2 + (under === undefined ? 0 : 1)] ?? null,
          ) || compare(a[0] ?? null, b[0] ?? null),
      );
    }

    test("read a level of groups in windows, as the rows say, under each group above it", async () => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, windowed(engine)));
        const rows = await rowsOf(engine, question);
        const subject = reading(engine, question, VIEW);
        const top = { part: "groups" as const, parent: [] };
        const level = (await read(subject, null, 0, 1000, top)).rows;
        expect(level).toEqual(expected(rows, COLUMN.flag, COLUMN.day));
        for (const size of [1, 2]) {
          const read1 = await readAllOf(subject, size, top);
          expect({ size, rows: read1 }).toEqual({ size, rows: level });
        }
        for (const flag of [true, false, null]) {
          const under = { part: "groups" as const, parent: [flag] };
          const members = rows.filter((row) => row[COLUMN.flag] === flag);
          const days = (await read(subject, null, 0, 1000, under)).rows;
          expect({ flag, days }).toEqual({ flag, days: expected(members, COLUMN.day, undefined) });
          expect({ flag, days: await readAllOf(subject, 2, under) }).toEqual({ flag, days });
          // The rows of one group, in windows.
          const day = days[0]?.[0] ?? null;
          const inGroup = { part: "rows" as const, parent: [flag, day] };
          const listed = (await read(subject, null, 0, 1000, inGroup)).rows;
          expect(listed.map((row) => row[COLUMN.id])).toEqual(
            members.filter((row) => row[COLUMN.day] === day).map((row) => row[COLUMN.id]),
          );
          expect(await readAllOf(subject, 1, inGroup)).toEqual(listed);
        }
      }
    });

    test("total every row", async () => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, windowed(engine)));
        const rows = await rowsOf(engine, question);
        const built = windowQuery({
          datasourceId: DATASOURCE,
          columns: question.columns,
          view: VIEW,
          order: { keys: [], unique: true },
          window: { part: "totals" },
          place: null,
          engine: { textBytes: "own", exactTimes: false },
        });
        if (built === null || isViewRefusal(built)) throw new Error("No totals.");
        const totals = await runWindow(engine, question, built, 1, null, 0);
        expect(totals.rows).toEqual([
          [
            rows.length,
            rows.reduce((total, row) => total + Number(row[COLUMN.id]), 0),
            largest(rows.map((row) => row[COLUMN.big] ?? null)),
            smallest(rows.map((row) => row[COLUMN.time] ?? null)),
          ],
        ]);
      }
    });
  });

  describe("windows of a table without a key", () => {
    test("read rows that repeat in every column across a window's edge, once each", async ({
      skip,
    }) => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, alike(engine)));
        keylessOrSkip(engine, question, skip);
        for (const view of sortsOf(question.columns)) {
          const subject = reading(engine, question, view);
          expect(subject.order.unique).toBe(false);
          expect(await whole(subject)).toHaveLength(26);
          await expectWindows(subject, [1, 4]);
        }
      }
    });

    test("read a question built on a question, which has no key", async ({ skip }) => {
      for (const engine of engines) {
        const question = builtOn(engine, windowed(engine));
        keylessOrSkip(engine, question, skip);
        for (const view of sortsOf(question.columns).filter((_, index) => index % 3 === 0)) {
          const subject = reading(engine, question, view);
          expect(subject.order.unique).toBe(false);
          await expectWindows(subject, [3]);
        }
      }
    });

    test("read a question written in SQL", async ({ skip }) => {
      for (const engine of engines) {
        const question = written(engine, windowed(engine));
        keylessOrSkip(engine, question, skip);
        for (const view of sortsOf(question.columns).filter((_, index) => index % 3 === 1)) {
          const subject = reading(engine, question, view);
          await expectWindows(subject, [3]);
        }
      }
    });
  });
});

forEachDialect(({ dialect }) => {
  it("skips a window's rows after its limit, after its order", () => {
    const relation: RelationInfo = {
      schema: null,
      name: "t",
      displayName: "t",
      columns: [info("id", "integer", "integer", true), info("x", "float", "double")],
    };
    const question = resolve(
      {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema: null, table: "t" },
        stages: [{}],
      },
      metadataFrom([relation]),
    );
    const columns = outputColumns(question);
    const order: ReadingOrder = {
      keys: [
        { column: "x", direction: "desc" },
        { column: "id", direction: "asc", present: true },
      ],
      unique: true,
    };
    const built = windowQuery({
      datasourceId: DATASOURCE,
      columns,
      view: { version: TABLE_VIEW_VERSION, sort: [{ column: "x", direction: "desc" }] },
      order,
      window: { part: "rows", parent: [], after: null, skip: 3, limit: 50 },
      place: { values: [1.5, 7], types: ["float", "integer"], equal: 1 },
      engine: { textBytes: "own", exactTimes: false },
    });
    if (built === null || isViewRefusal(built)) throw new Error("No window.");
    expect(built.offset).toBe(4);
    const resolved = resolve(
      built.query,
      metadataFrom([relation], { [VIEW_SOURCE]: { name: "Q", columns } }),
    );
    expect(resolved.diagnostics).toEqual([]);
    const compiled = compile(resolved, dialect, {
      ...SETTINGS,
      maxRows: 51,
      offset: built.offset,
      questions: { [VIEW_SOURCE]: { type: "structured", resolved: question } },
    });
    const text = compiled.request.text;
    const { tail } = limitText(dialect, 51, { skip: 4, ordered: true });
    expect(text.trimEnd().endsWith(tail), text).toBe(true);
    // The place's values are bound, never written.
    expect(text).not.toMatch(/1\.5/);
    // Some drivers are given a double as its text.
    const bound = compiled.request.params.map(String);
    expect(bound).toContain("1.5");
    expect(bound).toContain("7");
  });
});
