import { datasourceRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { fields, jobs, tables } from "../src/db/schema.ts";
import type { FakeColumn, FakeTable } from "./support/fake-driver.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import {
  changeSource,
  createTestServer,
  type TestClient,
  type TestServer,
} from "./support/server.ts";

/**
 * A catalog that says something Novi's own database cannot hold (U+0000,
 * half a surrogate pair). In a name, it leaves the table or column out:
 * the administrator is told how much and why, the sync is not said to have
 * gone well, and nothing Novi knew before goes for it. Anywhere else, only
 * those words are left out, and the sync goes well.
 */

const NUL = "Zq7marked\0";
const HALF = "Zq7marked\ud83d";
const BAD = [
  ["U+0000", NUL],
  ["half a character", HALF],
] as const;

const column = (name: string, more: Partial<FakeColumn> = {}): FakeColumn => ({
  name,
  baseType: "string",
  ...more,
});
const table = (schema: string, name: string, more: Partial<FakeTable> = {}): FakeTable => ({
  schema,
  name,
  columns: [column("id", { baseType: "integer" })],
  ...more,
});

for (const engine of ["PGlite", "PostgreSQL"] as const) {
  describe.skipIf(engine === "PostgreSQL" && !hasPostgres)(`on ${engine}`, () => {
    let server: TestServer;
    let admin: TestClient;
    let fresh: FreshDatabase | null = null;
    let sources = 0;

    beforeAll(async () => {
      fresh = engine === "PostgreSQL" ? await freshDatabase() : null;
      server = await createTestServer(fresh ? { database: await fresh.open() } : {});
      admin = await server.setupAdmin();
    }, 120_000);
    afterAll(async () => {
      await server?.stop();
      await fresh?.drop();
    });
    beforeEach(() => {
      server.fake.pageSize = 100;
      server.fake.resumes = true;
    });

    /** A source of these tables, not yet synced. */
    async function sourceOf(listed: FakeTable[]): Promise<string> {
      server.fake.tables = listed;
      sources += 1;
      const { id } = await admin.ok(datasourceRoutes.create, {
        body: {
          name: `Source ${sources}`,
          engine: "fake",
          settings: { host: "h", database: "d", password: "right" },
          access: "query",
        },
      });
      await server.services.db.delete(jobs);
      return id;
    }
    /** Syncs it with these tables, in one pass; what the source's page then says of it. */
    async function synced(id: string, listed?: FakeTable[]) {
      if (listed) server.fake.tables = listed;
      await syncDatasource(server.services, id);
      return state(id);
    }
    const state = async (id: string) =>
      (await admin.ok(datasourceRoutes.get, { params: { id } })).sync;
    /** Each table with its active fields, or `(gone)`. */
    async function known(id: string): Promise<Record<string, string>> {
      const { db } = server.services;
      const rows = await db.select().from(tables).where(eq(tables.datasourceId, id));
      const out: Record<string, string> = {};
      for (const row of rows) {
        const own = await db.select().from(fields).where(eq(fields.tableId, row.id));
        const active = own.filter((field) => field.active).map((field) => field.name);
        out[`${row.schema}.${row.name}`] = row.active ? active.sort().join(" ") : "(gone)";
      }
      return out;
    }
    async function fieldsOf(id: string, name: string) {
      const { db } = server.services;
      const [row] = await db.select().from(tables).where(eq(tables.datasourceId, id));
      const own = await db
        .select({ field: fields, table: tables })
        .from(fields)
        .innerJoin(tables, eq(tables.id, fields.tableId))
        .where(eq(tables.datasourceId, id));
      const found = own.filter((each) => each.table.name === name);
      return {
        table: found[0]?.table ?? row,
        fields: Object.fromEntries(found.map((each) => [each.field.name, each.field])),
      };
    }

    for (const [what, bad] of BAD) {
      it(`keeps a column whose type is told with ${what}, and every key that names it`, async () => {
        const orders = (databaseType: string, baseType: FakeColumn["baseType"] = "string") =>
          table("a", "orders", {
            columns: [
              column("id", { baseType: "integer", primaryKey: true }),
              column("label", {
                databaseType,
                baseType,
                primaryKey: true,
                exactGrouping: databaseType,
              }),
            ],
            sortKey: ["label", "id"],
            partitionKey: ["label"],
          });
        const id = await sourceOf([orders(bad)]);
        // The first sync: the kind the driver read, without the type's words.
        expect(await synced(id)).toMatchObject({ status: "ok", lastError: null });
        const first = await fieldsOf(id, "orders");
        expect(first.fields.label).toMatchObject({
          active: true,
          baseType: "string",
          databaseType: "",
          primaryKey: true,
        });
        // What a driver says of how it groups is evidence, or nothing.
        expect(first.fields.label?.found.exactGrouping).toBeUndefined();
        expect(first.table).toMatchObject({ sortKey: ["label", "id"], partitionKey: ["label"] });

        expect(await synced(id, [orders("varchar")])).toMatchObject({ status: "ok" });
        expect((await fieldsOf(id, "orders")).fields.label?.found.exactGrouping).toBe("varchar");
        // A later one: the words kept before stand, and the field is the same one.
        expect(await synced(id, [orders(bad)])).toMatchObject({ status: "ok", lastError: null });
        const later = await fieldsOf(id, "orders");
        expect(later.fields.label).toMatchObject({
          id: first.fields.label?.id,
          active: true,
          databaseType: "varchar",
          primaryKey: true,
        });
        expect(later.fields.label?.found.exactGrouping).toBeUndefined();
        expect(later.table?.sortKey).toEqual(["label", "id"]);
        // Of another kind, the words kept before are not this type's.
        await synced(id, [orders(bad, "integer")]);
        expect((await fieldsOf(id, "orders")).fields.label).toMatchObject({
          active: true,
          baseType: "integer",
          databaseType: "",
        });
      });

      it(`leaves out names with ${what} at a first sync, and tells the administrator`, async () => {
        const id = await sourceOf([
          table("a", "orders", { columns: [column("id"), column(bad), column(`${bad}2`)] }),
          table("a", `z${bad}`),
          table("b", "people", { description: bad }),
          table(`c${bad}`, "one"),
          table(`c${bad}`, "two"),
        ]);
        const sync = await synced(id);
        expect(sync).toMatchObject({ status: "unfinished", progress: null });
        expect(sync.lastError).toBe(
          "Novi left out 1 schema, 1 table and 2 columns, because their names hold a hidden or broken character that cannot be saved. Rename them in the database, then sync again. Everything else was read, and the tables and fields found there before are kept.",
        );
        expect(await known(id)).toEqual({ "a.orders": "id", "b.people": "id" });
        // What it read is described and sampled as after any sync.
        const profiles = await server.services.db
          .select({ payload: jobs.payload })
          .from(jobs)
          .where(eq(jobs.kind, "profile"));
        expect(profiles).toEqual([{ payload: expect.objectContaining({ datasourceId: id }) }]);
        await server.services.db.delete(jobs);
        // Renamed, all is there and the sync goes well.
        const mended = await synced(id, [
          table("a", "orders", { columns: [column("id"), column("label")] }),
          table("b", "people"),
        ]);
        expect(mended).toMatchObject({ status: "ok", lastError: null });
        expect(await known(id)).toEqual({ "a.orders": "id label", "b.people": "id" });
      });

      it(`marks nothing gone where a later sync left out a name with ${what}`, async () => {
        const before = [
          table("a", "orders", { columns: [column("id"), column("label"), column("old")] }),
          table("a", "people", { columns: [column("id"), column("old")] }),
          table("a", "visits"),
          table("b", "events"),
          table("b", "old"),
          table("c", "one"),
        ];
        const id = await sourceOf(before);
        expect(await synced(id)).toMatchObject({ status: "ok" });
        const label = (await fieldsOf(id, "orders")).fields.label?.id;

        // `label` and `visits` have names that cannot be held now; `old` is gone in each place.
        const after = await synced(id, [
          table("a", "orders", { columns: [column("id"), column(bad)] }),
          table("a", "people"),
          table("a", `v${bad}`),
          table("b", "events"),
          table("c", "one"),
        ]);
        expect(after.status).toBe("unfinished");
        expect(after.lastError).toMatch(/^Novi left out 1 table and 1 column, because their names/);
        expect(await known(id)).toEqual({
          // Not read in full: what was there stays.
          "a.orders": "id label old",
          "a.visits": "id",
          // Read in full: what is gone is gone.
          "a.people": "id",
          "b.events": "id",
          "b.old": "(gone)",
          "c.one": "id",
        });

        // A schema whose name cannot be held may be the one that was `c`.
        const renamed = await synced(id, [
          table("a", "orders", { columns: [column("id")] }),
          table("a", "people"),
          table("b", "events"),
          table(`c${bad}`, "one"),
        ]);
        expect(renamed.lastError).toMatch(/^Novi left out 1 schema, because its name holds/);
        expect(await known(id)).toMatchObject({
          "a.orders": "id",
          "a.visits": "(gone)",
          "c.one": "id",
        });

        const mended = await synced(id, before);
        expect(mended).toMatchObject({ status: "ok", lastError: null });
        expect((await fieldsOf(id, "orders")).fields.label).toMatchObject({
          id: label,
          active: true,
        });
      });

      it(`names no column left out for ${what} in a key`, async () => {
        const keyed = (second: string): FakeTable[] => [
          table("a", "enforced", {
            columns: [
              column("one", { primaryKey: true }),
              column(second, { primaryKey: true }),
              column("three"),
            ],
            sortKey: ["one", second, "three"],
            partitionKey: [second, "three"],
            foreignKeys: [
              { column: second, references: { schema: "a", table: "t", column: "id" } },
              { column: "three", references: { schema: "a", table: "t", column: second } },
              { column: "one", references: { schema: "a", table: second, column: "id" } },
            ].map((key) => ({ ...key, enforced: true })),
          }),
          table("a", "declared", {
            columns: [
              column("one", { declaredPrimaryKey: true }),
              column(second, { declaredPrimaryKey: true }),
            ],
          }),
        ];
        const id = await sourceOf(keyed("two"));
        await synced(id);
        expect((await fieldsOf(id, "enforced")).table).toMatchObject({
          sortKey: ["one", "two", "three"],
          partitionKey: ["two", "three"],
        });

        for (const first of [false, true]) {
          const of = first ? await sourceOf(keyed(bad)) : id;
          expect(await synced(of, keyed(bad))).toMatchObject({ status: "unfinished" });
          const found = await fieldsOf(of, "enforced");
          expect(found.table).toMatchObject({ sortKey: ["one"], partitionKey: [] });
          // Part of a key is no key: it does not tell one row from another.
          for (const name of ["enforced", "declared"])
            for (const field of Object.values((await fieldsOf(of, name)).fields))
              expect(field, field.name).toMatchObject({
                active: true,
                primaryKey: false,
                declaredPrimaryKey: false,
              });
          expect(found.fields.one?.foreignKey).toBeNull();
          expect(found.fields.three?.foreignKey).toBeNull();
        }
      });

      for (const resumes of [true, false]) {
        it(`counts names with ${what} once over the passes of a driver that ${
          resumes ? "goes on where it stopped" : "lists from the start"
        }`, async () => {
          server.fake.resumes = resumes;
          const before = [
            table("a", "m1"),
            table("a", "m2"),
            table("a", "m9"),
            table("b", "n1"),
            table("b", "n9"),
          ];
          const id = await sourceOf(before);
          await synced(id);
          server.fake.pageSize = 1;
          server.fake.tables = [
            table("a", "m1", { columns: [column("id"), column(bad)] }),
            table("a", `m1x${bad}`),
            table("a", `m1y${bad}`),
            table("a", "m2"),
            table("b", "n1"),
          ];
          let passes = 0;
          let sync = await state(id);
          do {
            passes += 1;
            await syncDatasource(server.services, id, { limits: { budgetMs: 0 } });
            sync = await state(id);
            // What it left out after the last table it could name is listed again, and counted then.
            if (passes === 1) {
              expect(sync).toMatchObject({
                status: "incomplete",
                progress: { through: { schema: "a", name: "m1" }, leftOut: { columns: 1 } },
              });
              expect(sync.progress?.leftOut?.tables).toBe(0);
            }
          } while (sync.status === "incomplete" && passes < 10);
          expect(passes).toBeGreaterThan(2);
          expect(sync.status).toBe("unfinished");
          expect(sync.lastError).toMatch(/^Novi left out 2 tables and 1 column, because/);
          // The schema was not read in full, though the pass that ended it saw nothing amiss.
          expect(await known(id)).toEqual({
            "a.m1": "id",
            "a.m2": "id",
            "a.m9": "id",
            "b.n1": "id",
            "b.n9": "(gone)",
          });
        });
      }
    }

    it("counts nothing of the schemas an administrator did not choose", async () => {
      const id = await sourceOf([table("a", "orders"), table("b", NUL), table(`c${NUL}`, "one")]);
      await changeSource(admin, id, { schemas: ["a"] });
      await server.services.db.delete(jobs);
      expect(await synced(id)).toMatchObject({ status: "ok", lastError: null });
      expect(await known(id)).toEqual({ "a.orders": "id" });
    });

    it("never says the names themselves, on the page or in the log", async () => {
      const sync = await admin.ok(datasourceRoutes.list, {});
      expect(JSON.stringify(sync)).not.toContain("Zq7marked");
      expect(JSON.stringify(server.logs.lines)).not.toContain("Zq7marked");
      expect(server.logs.lines.filter((line) => line.level === "error")).toEqual([]);
    });
  });
}
