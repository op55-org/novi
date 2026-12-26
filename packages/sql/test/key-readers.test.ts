import {
  type BaseType,
  call,
  col,
  keyMatch,
  lit,
  metadataFrom,
  type TemporalStorage,
} from "@novi/core";
import { resolve } from "@novi/query";
import { expect } from "vitest";
import { compile, type SqlParam } from "../src/index.ts";
import { POSTGRES } from "./engines/postgres.ts";
import { type Engine, forEachEngine, run } from "./engines.ts";
import { nativeTable, tableQuery } from "./fixtures.ts";
import { info } from "./text-columns.ts";

type Reading = [
  name: string,
  base: BaseType,
  type: string,
  storage: TemporalStorage,
  blank: SqlParam,
  ...visible: SqlParam[],
];
const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };

async function check(engine: Engine, readings: Reading[]) {
  const {
    dialect,
    descriptor: { schema, types },
  } = engine;
  const { keyTypes } = dialect;
  const tables = ["key_a", "key_b"];
  for (const table of tables) {
    await engine.create(
      table,
      [["id", types.integer], ...readings.map(([name, , type]): [string, string] => [name, type])],
      [0, 1, 2].map((i) => [i + 1, ...readings.map((r) => r[i + 4] ?? null)]),
    );
  }
  for (const [name, base, type, storage] of readings) {
    for (const [from, to] of [
      ["key_a", "key_b"],
      ["key_b", "key_a"],
    ] as const) {
      const key = { ...info(name, base, type), temporalStorage: storage };
      // Configure just one end as well. Testing two identical readers
      // alone would let a check of only the reference pass.
      for (const plain of storage === "iso-text" ? [null, from, to] : [null]) {
        const metadata = {
          ...metadataFrom(
            [from, to].map((table) => ({
              name: table,
              displayName: table,
              schema,
              columns: [
                info("id", "integer", types.integer),
                {
                  ...key,
                  temporalStorage: table === plain ? null : storage,
                  foreignKey: table === from ? { schema, table: to, column: name } : null,
                },
              ],
            })),
          ),
          keyTypes,
        };
        for (const explicit of [false, true]) {
          const label = [
            engine.name,
            from,
            storage,
            plain,
            type,
            explicit ? "join" : "lookup",
          ].join(" ");
          const query = tableQuery(engine.id, from, {
            fields: [col("id"), col(name), col("id", explicit ? { join: "j" } : { via: [name] })],
            joins: explicit
              ? [
                  {
                    alias: "j",
                    strategy: "left",
                    source: { type: "table", table: to, schema },
                    on: call("=", [col(name), col(name, { join: "j" })]),
                  },
                ]
              : [],
          });
          const resolved = resolve(query, metadata);
          if (!keyMatch(key, key, keyTypes)) {
            expect(
              resolved.diagnostics.some((d) => d.severity === "error"),
              label,
            ).toBe(true);
            continue;
          }
          const { request, decoding } = compile(resolved, dialect, { ...zones, weekStart: 1 });
          expect(request.text, label).toContain("LEFT JOIN");
          expect(request.text, label).not.toContain("not-a-date");
          const rows = (await run(engine, request, decoding, zones)).sort(
            ([a], [b]) => Number(a) - Number(b),
          );
          if (plain === null && from === "key_a" && !explicit) {
            const filtered = resolve(
              tableQuery(engine.id, from, {
                fields: [col("id"), col(name)],
                filters: [call(">", [col(name), lit("1970-01-01T00:00:00Z", "datetime")])],
              }),
              metadata,
            );
            const after = compile(filtered, dialect, { ...zones, weekStart: 1 });
            expect(after.request.text).toContain("WHERE");
            const shown = rows.filter(
              ([, value]) =>
                typeof value === "number" &&
                value > 0 &&
                Number.isFinite(new Date(value).getTime()),
            );
            const read = await run(engine, after.request, after.decoding, zones);
            expect
              .soft(read.map(([id]) => id).sort(), `${label} after 1970`)
              .toEqual(shown.map(([id]) => id));
            const missing = compile(
              resolve(
                tableQuery(engine.id, from, {
                  fields: [col("id")],
                  filters: [call("is-null", [col(name)])],
                }),
                metadata,
              ),
              dialect,
              { ...zones, weekStart: 1 },
            );
            expect
              .soft(await run(engine, missing.request, missing.decoding, zones), `${label} missing`)
              .toEqual([[1]]);
          }
          expect
            .soft(
              rows.map(([id, shown, matched]) => [
                id,
                plain === from
                  ? typeof shown === "string"
                  : typeof shown === "number" && Number.isFinite(new Date(shown).getTime()),
                matched,
              ]),
              label,
            )
            .toEqual([
              [1, plain === from, null],
              [2, true, 2],
              [3, true, 3],
            ]);
        }
      }
    }
  }
}

forEachEngine(({ engines, descriptor, it }) => {
  const { types: t, keys } = descriptor;
  it("matches only values shown by each configured time reader on both sides", async () => {
    const [day, clock, instant] =
      typeof keys.blankCalendar === "string" ? [null, null, null] : keys.blankCalendar;
    const [s, ms] = typeof keys.blankEpoch === "string" ? [null, null] : keys.blankEpoch;
    const extra: Reading[] = [];
    if (keys.visibleLargeEpoch) {
      // The two visible readings may be identical. Match only the
      // original count, even at an end of the engine's clock.
      const [seconds, millis] = keys.visibleLargeEpoch;
      extra.push(
        ["large_s", "integer", t.bigint, "epoch-seconds", null, seconds, seconds + 1],
        ["large_ms", "integer", t.bigint, "epoch-ms", null, millis, millis + 1],
      );
    }
    for (const engine of engines)
      await check(engine, [
        ...extra,
        [
          "iso_code",
          "string",
          t.text,
          "iso-text",
          "not-a-date",
          "2025-01-02",
          "2025-01-03T10:00:00Z",
        ],
        ["seconds_count", "integer", t.bigint, "epoch-seconds", s, 1700000000, 1700000001],
        ["ms_count", "integer", t.bigint, "epoch-ms", ms, 1700000000000, 1700000000123],
        ["a_day", "date", t.date, "date", day, "2025-01-02", "2025-01-03"],
        [
          "a_clock",
          "datetime",
          keys.clockType ?? t.local,
          "local",
          clock,
          "2025-01-02 00:00:00",
          "2025-01-03 10:00:00",
        ],
        [
          "a_time",
          "datetime",
          keys.clockType ?? t.instant,
          "instant",
          instant,
          "2025-01-02 00:00:00",
          "2025-01-03 10:00:00",
        ],
      ]);
  });

  if (descriptor !== POSTGRES) return;
  it("keeps equal visible PostgreSQL epochs in integer, bigint and numeric", async () => {
    for (const engine of engines) {
      for (const table of ["key_a", "key_b"])
        await engine.raw(`DROP TABLE IF EXISTS ${nativeTable(engine, table)}`, []);
      const readings: Reading[] = [];
      for (const [type, base] of [
        ["integer", "integer"],
        ["bigint", "integer"],
        ["numeric", "decimal"],
      ] as const) {
        readings.push(
          [
            `s_${type}`,
            base,
            type,
            "epoch-seconds",
            base === "decimal" ? 8_700_000_000_000 : null,
            1700000000,
            1700000001,
          ],
          [
            `ms_${type}`,
            base,
            type,
            "epoch-ms",
            base === "decimal" ? 8_700_000_000_000_000 : null,
            12345,
            12346,
          ],
        );
      }
      await check(engine, readings);
    }
  });
});
