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
                [3, 99],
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
    it("leaves equal numeric sentinels unmatched and checks both bigint bounds before casting", async () => {
      for (const engine of engines) {
        const rows = [
          "NaN",
          "Infinity",
          "-Infinity",
          "9223372036854775808",
          "-9223372036854775809",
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
        expect(same.text).toContain("SCALE(");
        expect(await labels(engine, same)).toEqual([
          [0, null],
          [1, null],
          [2, null],
          [3, 3],
          [4, 4],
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
        expect(integer.text).toContain("BETWEEN");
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
