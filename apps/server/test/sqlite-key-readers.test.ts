import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  datasourceRoutes,
  metadataRoutes,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { expect, it } from "vitest";
import { buildSampleWorld, runResult, type SampleWorld } from "./support/sample-world.ts";
import { tablesWithFields } from "./support/tables.ts";

async function answers(world: SampleWorld, table: string, target: string, name: string) {
  const query = (join: boolean): StructuredQuery => ({
    ...world.table(table),
    stages: [
      {
        fields: [col(name), col("id", join ? { join: "m" } : { via: [name] })],
        joins: join
          ? [
              {
                source: { type: "table", schema: null, table: target },
                alias: "m",
                strategy: "left",
                on: call("=", [col(name), col(name, { join: "m" })]),
              },
            ]
          : [],
        orderBy: [{ by: col("id"), direction: "asc" }],
      },
    ],
  });
  const values = [];
  for (const join of [false, true]) {
    const answer = await runResult(world.clients.admin, runRoutes.adHoc, {
      body: { query: query(join), fresh: true },
    });
    values.push(answer.data);
  }
  return values;
}

const directions = [
  ["refs", "targets"],
  ["targets", "refs"],
] as const;

async function prepare(world: SampleWorld, create: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(world.samplePath);
  try {
    create(db);
  } finally {
    db.close();
  }
  const { admin } = world.clients;
  const source = world.ids.source;
  await admin.ok(datasourceRoutes.sync, { params: { id: source } });
  await world.server.services.jobs.runDue();
  return tablesWithFields(admin, source);
}

it("uses the configured epoch reader for both ends of a SQLite lookup and join", async () => {
  const world = await buildSampleWorld();
  try {
    const tables = await prepare(world, (db) => {
      db.exec(`CREATE TABLE refs(id INTEGER, d DATE, dt DATETIME, ts TIMESTAMP, n INTEGER,
        ds DATE, dts DATETIME, tss TIMESTAMP, ns INTEGER);
        CREATE TABLE targets(id INTEGER, d DATE, dt DATETIME, ts TIMESTAMP, n INTEGER,
        ds DATE, dts DATETIME, tss TIMESTAMP, ns INTEGER);`);
      const insert = db.prepare("INSERT INTO refs VALUES (?,?,?,?,?,?,?,?,?)");
      for (const [id, ms, s] of [
        [1, 1704067200000, 1704067200],
        [2, 1704067200123, 1704067201],
      ] as const)
        insert.run(id, ms, ms, ms, ms, s, s, s, s);
      db.exec("INSERT INTO targets SELECT * FROM refs");
    });
    const { admin } = world.clients;
    for (const temporalStorage of ["epoch-ms", "epoch-seconds"] as const) {
      for (const column of ["d", "dt", "ts", "n"]) {
        const name = temporalStorage === "epoch-ms" ? column : `${column}s`;
        for (const [table, target] of directions) {
          const field = tables.find((t) => t.name === table)?.fields.find((f) => f.name === name);
          if (!field) throw Error("Missing key");
          await admin.ok(metadataRoutes.updateField, {
            params: { id: field.id },
            body: {
              expected: field,
              temporalStorage,
              foreignKey: { schema: null, table: target, column: name },
            },
          });
        }
        for (const [table, target] of directions)
          for (const data of await answers(world, table, target, name))
            expect.soft(data, [name, table, temporalStorage].join(" ")).toEqual([
              [1704067200000, temporalStorage === "epoch-ms" ? 1704067200123 : 1704067201000],
              [1, 2],
            ]);
      }
    }
  } finally {
    await world.stop();
  }
}, 60000);
