import { expect } from "vitest";
import { DUCKDB } from "./engines/duckdb.ts";
import { POSTGRES } from "./engines/postgres.ts";
import { SQLITE } from "./engines/sqlite.ts";
import { type Engine, forEachEngine } from "./engines.ts";
import { lookup } from "./key-lookup.ts";

async function labels(engine: Engine, request: ReturnType<typeof lookup>) {
  const rows = await engine.raw(request.text, request.params, request.kinds);
  return rows.map(([id, label]) => [Number(id), label === null ? null : Number(label)]).sort();
}

forEachEngine(
  ({ engines, it }) => {
    it("leaves unreadable ISO dates and times unmatched", async () => {
      for (const engine of engines) {
        for (const type of ["DATE", "DATETIME"]) {
          const rows = [
            [1, "not a date"],
            [2, "2026-02-30"],
            [3, "2026-01-01"],
          ];
          await engine.create(
            "refs",
            [
              ["id", "INTEGER"],
              ["ref", type],
            ],
            rows,
          );
          await engine.create(
            "targets",
            [
              ["label", "INTEGER"],
              ["code", type],
            ],
            rows,
          );
          for (const explicit of [false, true]) {
            const request = lookup(
              engine,
              type === "DATE" ? "date" : "datetime",
              type,
              explicit,
              undefined,
              "iso-text",
            );
            expect.soft(await labels(engine, request)).toEqual([
              [1, null],
              [2, null],
              [3, 3],
            ]);
            expect.soft(request.text).toContain("NOVI_ISO_");
            if (type === "DATE") {
              const day = lookup(engine, "date", type, explicit);
              expect.soft(day.text).toContain("NOVI_READ_TIME");
              expect.soft(await labels(engine, day)).toEqual([
                [1, null],
                [2, 2],
                [3, 3],
              ]);
            }
          }
          await engine.raw("DROP TABLE refs", []);
          await engine.raw("DROP TABLE targets", []);
        }
      }
    });

    it("compares integer and real storage without rounding past 2^53", async () => {
      for (const engine of engines) {
        // A source changes affinity after introspection. The comparison
        // must still compare the values SQLite actually stored.
        await engine.raw("CREATE TABLE refs(id INTEGER, ref INTEGER)", []);
        await engine.raw("CREATE TABLE targets(label INTEGER, code REAL)", []);
        await engine.raw("INSERT INTO refs VALUES (1,9007199254740993),(2,9007199254740994)", []);
        await engine.raw(
          "INSERT INTO targets VALUES (1,9007199254740992),(2,9007199254740994)",
          [],
        );
        expect(
          await engine.raw("SELECT typeof(ref),typeof(code) FROM refs,targets LIMIT 1", []),
        ).toEqual([["integer", "real"]]);
        for (const explicit of [true, false]) {
          const request = lookup(engine, "integer", "INTEGER", explicit);
          expect(request.text).toContain("COLLATE BINARY");
          expect(await labels(engine, request)).toEqual([
            [1, null],
            [2, 2],
          ]);
        }
        await engine.raw("DROP TABLE refs", []);
        await engine.raw("DROP TABLE targets", []);
      }
    });
    it("keeps integer 4 apart from text 4 after a SQLite column changes storage", async () => {
      for (const engine of engines) {
        await engine.raw("CREATE TABLE refs(id INTEGER,ref INTEGER);", []);
        await engine.raw("CREATE TABLE targets(label INTEGER,code TEXT);", []);
        await engine.raw("INSERT INTO refs VALUES (1,4)", []);
        await engine.raw("INSERT INTO targets VALUES (2,'4')", []);
        for (const join of [false, true]) {
          const request = lookup(engine, "integer", "INTEGER", join);
          expect(request.text).toContain("COLLATE BINARY");
          // The plain integer on the reference proves readability for
          // both equal values. Keep the target free for an index lookup.
          expect(request.text.match(/NOVI_READ_NUMBER/g)).toHaveLength(1);
          expect(request.text).toContain('NOVI_READ_NUMBER(t0."ref")');
          expect(await labels(engine, request)).toEqual([[1, null]]);
        }
        await engine.raw("DROP TABLE refs", []);
        await engine.raw("DROP TABLE targets", []);
      }
    });
    it("compares readable SQLite flags by storage even when case or blanks fold", async () => {
      for (const engine of engines) {
        await engine.create(
          "refs",
          [
            ["id", "INTEGER"],
            ["ref", "BOOLEAN COLLATE NOCASE"],
          ],
          [
            [1, "Y"],
            [2, "y "],
            [3, "y"],
            [4, 1],
          ],
        );
        await engine.create(
          "targets",
          [
            ["label", "INTEGER"],
            ["code", "BOOLEAN COLLATE RTRIM"],
          ],
          [[77, "y"]],
        );
        for (const join of [false, true]) {
          const request = lookup(engine, "boolean", "BOOLEAN", join);
          expect(request.text).toContain("NOVI_READ_FLAG");
          expect(await labels(engine, request)).toEqual([
            [1, null],
            [2, null],
            [3, 77],
            [4, null],
          ]);
        }
        await engine.raw("DROP TABLE refs", []);
        await engine.raw("DROP TABLE targets", []);
      }
    });
    it("compares actual SQLite storage classes, even under numeric affinity", async () => {
      for (const engine of engines) {
        for (const order of ["NOCASE", "RTRIM"]) {
          for (const reverse of [true, false]) {
            const types = ["INTEGER", `INTEGER COLLATE ${order}`];
            if (reverse) types.reverse();
            const [left = "INTEGER", right = "INTEGER"] = types;
            await engine.create(
              "refs",
              [
                ["id", "INTEGER"],
                ["ref", left],
              ],
              [
                [1, "A"],
                [2, "a "],
                [3, "a"],
                [4, "9007199254740993"],
                [5, "9007199254740994"],
              ],
            );
            await engine.create(
              "targets",
              [
                ["label", "INTEGER"],
                ["code", right],
              ],
              [[99, "a"]],
            );
            await engine.raw(
              "INSERT INTO targets VALUES (4,9007199254740992.0),(5,9007199254740994.0),(6,x'61')",
              [],
            );
            for (const explicit of [false, true]) {
              const request = lookup(engine, "integer", "INTEGER", explicit);
              expect.soft(await labels(engine, request)).toEqual([
                [1, null],
                [2, null],
                [3, null],
                [4, null],
                [5, 5],
              ]);
              expect.soft(request.text).toContain("COLLATE BINARY");
            }
            await engine.raw("DROP TABLE refs", []);
            await engine.raw("DROP TABLE targets", []);
          }
        }
      }
    });
  },
  { of: [SQLITE] },
);

forEachEngine(
  ({ engines, it }) => {
    it("checks the last millisecond of the result calendar before matching a date or time", async () => {
      for (const engine of engines) {
        for (const type of ["date", "timestamp", "timestamptz"]) {
          const rows =
            type === "date"
              ? [
                  [1, "275760-09-13"],
                  [2, "275760-09-14"],
                ]
              : [
                  [1, "275760-09-13 00:00:00.000999"],
                  [2, "275760-09-13 00:00:00.001"],
                ];
          await engine.create(
            "refs",
            [
              ["id", "integer"],
              ["ref", type],
            ],
            rows,
          );
          await engine.create(
            "targets",
            [
              ["label", "integer"],
              ["code", type],
            ],
            rows,
          );
          for (const explicit of [false, true]) {
            const request = lookup(engine, type === "date" ? "date" : "datetime", type, explicit);
            expect.soft(await labels(engine, request), type).toEqual([
              [1, 1],
              [2, null],
            ]);
            expect.soft(request.text).toContain("ISFINITE");
            expect.soft(request.text).not.toContain("275760");
          }
          await engine.raw("DROP TABLE refs", []);
          await engine.raw("DROP TABLE targets", []);
        }
      }
    });
    it("leaves equal missing dates and timestamps unmatched", async () => {
      for (const engine of engines) {
        for (const type of ["date", "timestamp", "timestamptz"]) {
          await engine.create(
            "refs",
            [
              ["id", "integer"],
              ["ref", type],
            ],
            [
              [1, "infinity"],
              [2, "-infinity"],
              [3, "2026-01-01"],
            ],
          );
          await engine.create(
            "targets",
            [
              ["label", "integer"],
              ["code", type],
            ],
            [
              [1, "infinity"],
              [2, "-infinity"],
              [3, "2026-01-01"],
            ],
          );
          for (const explicit of [false, true]) {
            const request = lookup(engine, type === "date" ? "date" : "datetime", type, explicit);
            expect.soft(await labels(engine, request), type).toEqual([
              [1, null],
              [2, null],
              [3, 3],
            ]);
            expect.soft(request.text).toContain("ISFINITE");
          }
          await engine.raw("DROP TABLE refs", []);
          await engine.raw("DROP TABLE targets", []);
        }
      }
    });
  },
  { of: [POSTGRES, DUCKDB] },
);

forEachEngine(
  ({ engines, it }) => {
    it("overrides a nondeterministic ICU order on both text columns", async (context) => {
      for (const engine of engines) {
        if (
          !(await engine.raw("SELECT 1 FROM pg_collation WHERE collprovider='i' LIMIT 1", []))
            .length
        )
          return context.skip("PostgreSQL was built without ICU collations");
        await engine.raw(
          "CREATE COLLATION folded (provider=icu, locale='und-u-ks-level1', deterministic=false)",
          [],
        );
        await engine.raw("CREATE TABLE refs (id integer, ref text COLLATE folded)", []);
        await engine.raw("CREATE TABLE targets (label integer, code text COLLATE folded)", []);
        await engine.raw("INSERT INTO refs VALUES (1, $1), (2, $2), (3, $3), (4, $4)", [
          "A",
          "á",
          "a",
          "a ",
        ]);
        await engine.raw("INSERT INTO targets VALUES (3, $1)", ["a"]);
        // PGlite accepts the ICU declaration but may use binary ordering.
        const ordinary = await engine.raw("SELECT id FROM refs JOIN targets ON ref = code", []);
        if (!engine.inProcess) expect(ordinary.length).toBeGreaterThan(1);
        for (const explicit of [false, true]) {
          const request = lookup(engine, "string", "text", explicit);
          expect(request.text).toContain('COLLATE "pg_catalog"."default"');
          expect(await labels(engine, request)).toEqual([
            [1, null],
            [2, null],
            [3, 3],
            [4, null],
          ]);
        }
        await engine.raw("DROP TABLE refs, targets", []);
        await engine.raw("DROP COLLATION folded", []);
      }
    });

    it("leaves equal numeric sentinels unmatched and checks both bigint bounds before casting", async () => {
      for (const engine of engines) {
        const rows = [
          "9223372036854775808",
          "-9223372036854775809",
          "NaN",
          "Infinity",
          "-Infinity",
          "0",
        ].map((x, i) => [i, x]);
        await engine.create(
          "refs",
          [
            ["id", "integer"],
            ["ref", "numeric"],
          ],
          rows,
        );
        await engine.create(
          "targets",
          [
            ["label", "integer"],
            ["code", "numeric"],
          ],
          rows,
        );
        const same = lookup(engine, "decimal", "numeric");
        expect.soft(same.text).toContain("SCALE(");
        expect(await labels(engine, same)).toEqual([
          [0, 0],
          [1, 1],
          [2, null],
          [3, null],
          [4, null],
          [5, 5],
        ]);
        await engine.raw("DROP TABLE targets", []);
        await engine.create(
          "targets",
          [
            ["label", "integer"],
            ["code", "bigint"],
          ],
          [[5, "0"]],
        );
        const integer = lookup(engine, "decimal", "numeric", false, {
          base: "integer",
          type: "bigint",
        });
        expect.soft(integer.text).toContain("BETWEEN");
        expect(await labels(engine, integer)).toEqual([
          [0, null],
          [1, null],
          [2, null],
          [3, null],
          [4, null],
          [5, 5],
        ]);
        await engine.raw("DROP TABLE refs", []);
        await engine.raw("DROP TABLE targets", []);
      }
    });
  },
  { of: [POSTGRES] },
);

forEachEngine(
  ({ engines, it }) => {
    it("does not follow a bigint key changed to double before sync", async () => {
      for (const engine of engines) {
        await engine.create(
          "refs",
          [
            ["id", "integer"],
            ["ref", "bigint"],
          ],
          [[1, "9007199254740993"]],
        );
        await engine.create(
          "targets",
          [
            ["label", "integer"],
            ["code", "bigint"],
          ],
          [[2, "9007199254740992"]],
        );
        const request = lookup(engine, "integer", "bigint");
        expect(await labels(engine, request)).toEqual([[1, null]]);
        await engine.raw("ALTER TABLE targets ALTER COLUMN code TYPE DOUBLE PRECISION", []);
        expect(await labels(engine, request)).toEqual([[1, null]]);
        await engine.raw("ALTER TABLE targets ALTER COLUMN code TYPE BIGINT", []);
        await engine.raw("ALTER TABLE refs ALTER COLUMN ref TYPE DOUBLE PRECISION", []);
        expect(await labels(engine, request)).toEqual([[1, null]]);
      }
    });
  },
  { of: [POSTGRES, DUCKDB] },
);
