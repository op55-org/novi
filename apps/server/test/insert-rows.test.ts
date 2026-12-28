import { newId } from "@novi/core";
import { asc, eq, getTableColumns } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "../src/db/database.ts";
import { insertRows } from "../src/db/insert.ts";
import { dataSources, fields, tables } from "../src/db/schema.ts";
import { openCountedDatabase } from "./support/counted-database.ts";
import { freshDatabase, hasPostgres, ON_REAL_SESSIONS } from "./support/postgres.ts";

/**
 * Rows inserted as one array for each column: what is read back is what an
 * ordinary insert of the same rows leaves, on either database's driver.
 */

const at = new Date("2026-12-05T10:00:00.123Z");
/** Text that arrays, JSON, and drivers each write in a way of their own. */
const ODD = [
  "NULL",
  "",
  " ",
  'say "x"',
  "back\\slash",
  "{a,b}",
  "a,b",
  "l\nine",
  "Żółć 🦊",
  "'",
  "0",
];

type Row = typeof fields.$inferSelect;
function row(tableId: string, text: string, position: number): Row {
  const plain = position % 2 === 0;
  // No two times the same, of a row or between rows.
  const time = (after: number) => new Date(at.getTime() + position * 60_000 + after);
  return {
    id: newId(),
    tableId,
    name: `${position} ${text}`,
    displayName: text,
    description: plain ? null : text,
    databaseType: text,
    baseType: "string",
    semanticType: null,
    temporalStorage: plain ? null : "instant",
    position,
    nullable: plain,
    primaryKey: !plain,
    declaredPrimaryKey: false,
    foreignKey: plain
      ? null
      : { schema: null, table: text, column: text, declaredBy: "database", enforced: true },
    visibility: "visible",
    display: null,
    fingerprint: null,
    active: true,
    edited: [text],
    found: { description: text },
    createdAt: time(0),
    updatedAt: time(1_001),
  };
}

/** A table of a data source of its own, to hold fields. */
async function tableIn({ db }: DatabaseHandle): Promise<string> {
  const [datasourceId, id] = [newId(), newId()];
  await db.insert(dataSources).values({
    id: datasourceId,
    name: datasourceId,
    engine: "fake",
    settings: {},
    secrets: {},
    createdAt: at,
    updatedAt: at,
  });
  await db.insert(tables).values({
    id,
    datasourceId,
    name: "t",
    displayName: "t",
    kind: "table",
    edited: [],
    found: {},
    createdAt: at,
    updatedAt: at,
  });
  return id;
}

/** Every column of the rows, as given, as the ordinary insert leaves them, and as this one does. */
async function sameAsOrdinary(database: DatabaseHandle): Promise<void> {
  const { db } = database;
  const [one, other] = [await tableIn(database), await tableIn(database)];
  await db.insert(fields).values(ODD.map((text, index) => row(one, text, index)));
  const given = ODD.map((text, index) => row(other, text, index));
  await insertRows(db, fields, given);
  const kept = async (tableId: string) =>
    db.select().from(fields).where(eq(fields.tableId, tableId)).orderBy(asc(fields.position));
  const found = await kept(other);
  expect(found).toEqual(given);
  // Its own ids and table aside, which differ from row to row.
  const beside = (await kept(one)).map((each, index) => ({
    ...each,
    id: given[index]?.id,
    tableId: other,
  }));
  expect(found).toEqual(beside);
}

describe("rows inserted by column", async () => {
  const counted = await openCountedDatabase();
  const { database } = counted;
  afterAll(() => database.close());

  it("are those an ordinary insert leaves", () => sameAsOrdinary(database));

  it("take a parameter for each column, however many there are", async () => {
    const id = await tableIn(database);
    const { queries } = await counted.measure(() =>
      insertRows(
        database.db,
        fields,
        Array.from({ length: 200 }, (_, index) => row(id, "x", index)),
      ),
    );
    expect(queries.map(({ params }) => params.length)).toEqual([
      Object.keys(getTableColumns(fields)).length,
    ]);
  });

  it("are refused where a document of one is not valid", async () => {
    const id = await tableIn(database);
    const wrong = { ...row(id, "x", 1), found: { surprise: true } } as unknown as Row;
    await expect(insertRows(database.db, fields, [row(id, "x", 0), wrong])).rejects.toThrow(
      /could not be saved/,
    );
    expect(await database.db.select().from(fields).where(eq(fields.tableId, id))).toEqual([]);
  });
});

describe.skipIf(!hasPostgres)(`rows inserted by column ${ON_REAL_SESSIONS}`, () => {
  it("are those an ordinary insert leaves", async () => {
    const fresh = await freshDatabase();
    try {
      const database = await fresh.open();
      await database.migrate();
      await sameAsOrdinary(database);
    } finally {
      await fresh.drop();
    }
  });
});
