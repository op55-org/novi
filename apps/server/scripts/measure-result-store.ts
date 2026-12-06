/**
 * What keeping one result outside a server's memory costs, for the choice
 * between the application database and files every server mounts. Builds a
 * result at the byte limit (64 MB as sent, 10,000 rows of mostly text),
 * then times each step both ways: encoding (V8 serialization and deflate),
 * sealing, and writing and reading it, in the database as the shared store
 * does (sealed chunks over PostgreSQL's wire protocol, here to PGlite
 * through `pg`) and as one file.
 *
 *   node apps/server/scripts/measure-result-store.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { Collected } from "@novi/connectors";
import pg from "pg";
import type { CachedResult } from "../src/pipeline/cache.ts";
import { CHUNK_BYTES, decodeResult, encodeResult } from "../src/pipeline/store.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";

const MB = 1024 * 1024;
const ROWS = 10_000;

/** Text that compresses about as well as real text columns do. */
function words(count: number, seed: number): string {
  const vocabulary =
    "order customer shipped pending returned invoice region north south east west total amount discount product category widget gadget premium basic".split(
      " ",
    );
  let state = seed;
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out.push(`${vocabulary[state % vocabulary.length]}${state % 97}`);
  }
  return out.join(" ");
}

function bigResult(): CachedResult {
  const text = (column: number) =>
    Array.from({ length: ROWS }, (_, row) => words(160, row * 7 + column * 13));
  const columns: Collected["columns"] = [
    {
      name: "id",
      databaseType: "integer",
      baseType: "integer",
      encoding: "f64",
      data: Array.from({ length: ROWS }, (_, row) => row + 1),
    },
    {
      name: "at",
      databaseType: "timestamptz",
      baseType: "datetime",
      encoding: "epoch-ms",
      data: Array.from({ length: ROWS }, (_, row) => 1_700_000_000_000 + row * 60_000),
    },
    ...Array.from({ length: 5 }, (_, column) => ({
      name: `text_${column}`,
      databaseType: "text",
      baseType: "string" as const,
      encoding: "string" as const,
      data: text(column),
    })),
  ] as Collected["columns"];
  const bytes = Buffer.byteLength(JSON.stringify(columns.map((column) => column.data)));
  return {
    collected: { columns, rowCount: ROWS, truncated: false, bytes } as Collected,
    durationMs: 1,
    computedAt: Date.now(),
  };
}

async function time<T>(label: string, work: () => Promise<T> | T): Promise<T> {
  const started = performance.now();
  const out = await work();
  console.log(`${label.padEnd(44)} ${(performance.now() - started).toFixed(0).padStart(6)} ms`);
  return out;
}

const result = bigResult();
console.log(`A result of ${(result.collected.bytes / MB).toFixed(1)} MB as sent, ${ROWS} rows.`);
const secrets = createSecretBox([Buffer.alloc(32, 7)]);
const binding = { entity: "stored-result", id: "measure", field: "result" };
const encoded = await time("encode (serialize, deflate level 1)", () => encodeResult(result));
const sealed = await time("seal (AES-256-GCM)", () => secrets.sealBytes(encoded, binding));
console.log(
  `stored: ${(sealed.length / MB).toFixed(1)} MB in ${Math.ceil(sealed.length / CHUNK_BYTES)} chunks`,
);
const opened = await time("open", () => secrets.openBytes(sealed, binding));
await time("decode (inflate, deserialize)", () => decodeResult(opened));

const pglite = await PGlite.create();
const socket = new PGLiteSocketServer({ db: pglite, port: 0, host: "127.0.0.1" });
await socket.start();
const client = new pg.Client({
  connectionString: `postgres://postgres@${socket.getServerConn()}/postgres`,
});
await client.connect();
await client.query(
  "create table chunks (result_id text, seq int, data bytea, primary key (result_id, seq))",
);
await client.query("alter table chunks alter column data set storage external");
await time("database: write chunks, one transaction", async () => {
  await client.query("begin");
  for (let at = 0, seq = 0; at < sealed.length; at += CHUNK_BYTES, seq++) {
    await client.query("insert into chunks values ($1, $2, $3)", [
      "measure",
      seq,
      sealed.subarray(at, at + CHUNK_BYTES),
    ]);
  }
  await client.query("commit");
});
for (let pass = 1; pass <= 3; pass++) {
  await time(`database: read chunks (pass ${pass})`, async () => {
    const rows = await client.query<{ data: Buffer }>(
      "select data from chunks where result_id = $1 order by seq",
      ["measure"],
    );
    return Buffer.concat(rows.rows.map((row) => row.data));
  });
}
const size = await client.query<{ n: string }>("select pg_total_relation_size('chunks') as n");
console.log(`database: table size ${(Number(size.rows[0]?.n) / MB).toFixed(1)} MB`);
await client.end();
await socket.stop();
await pglite.close();

const folder = mkdtempSync(join(tmpdir(), "novi-measure-"));
try {
  const path = join(folder, "result");
  await time("file: write", () => writeFile(path, sealed));
  for (let pass = 1; pass <= 3; pass++)
    await time(`file: read (pass ${pass})`, () => readFile(path));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
