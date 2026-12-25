import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DatabaseHandle, openPostgresDatabase, rowsOf } from "../src/db/database.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { soon, waitFor } from "./support/waiting.ts";

/**
 * The server's pool when the application database drops its connections
 * (a restart, a failover, a proxy that ends idle ones): the server stays
 * up, says so, and its next statement runs on a new connection. PGlite
 * serves the protocol behind a relay whose connections the test cuts.
 */

let pglite: PGlite;
let socket: PGLiteSocketServer;
let relay: Server;
let database: DatabaseHandle;
const held = new Set<Socket>();
/**
 * A statement the database goes away at: its connection is cut once the whole
 * of it has arrived, in one packet or, with `inTwo`, split in its middle.
 */
let cut: { at: string; inTwo: boolean; arrived: string } | null = null;
const logger = memoryLogger();

beforeAll(async () => {
  pglite = await PGlite.create();
  socket = new PGLiteSocketServer({ db: pglite, port: 0, host: "127.0.0.1", maxConnections: 2 });
  await socket.start();
  const [host, port] = socket.getServerConn().split(":");
  relay = createServer((client) => {
    const upstream = connect(Number(port), host);
    held.add(client);
    client.on("data", (bytes: Buffer) => {
      const middle = cut?.inTwo ? bytes.indexOf(cut.at) + Math.ceil(cut.at.length / 2) : 0;
      for (const packet of [bytes.subarray(0, middle), bytes.subarray(middle)]) {
        if (packet.length === 0) continue;
        if (cut !== null) cut.arrived += packet.toString("latin1");
        if (cut?.arrived.includes(cut.at)) {
          client.resetAndDestroy();
          return;
        }
        upstream.write(packet);
      }
    });
    client.on("end", () => upstream.end());
    upstream.pipe(client);
    client.on("error", () => {});
    upstream.on("error", () => {});
    client.on("close", () => {
      held.delete(client);
      upstream.destroy();
    });
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const { port: relayed } = relay.address() as AddressInfo;
  database = await openPostgresDatabase(`postgres://postgres@127.0.0.1:${relayed}/postgres`, {
    poolSize: 1,
    logger,
  });
});

afterAll(async () => {
  try {
    // A pool that lost a place never ends. What serves it ends all the same.
    if (database) await soon(database.close(), "the end of the pool");
  } finally {
    for (const client of held) client.destroy();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await socket?.stop();
    await pglite?.close();
  }
});

describe("the pool of connections to the application database", () => {
  it("outlives an idle connection the database ends, and opens another", async () => {
    expect(rowsOf(await database.db.execute(sql`select 1 as one`))).toEqual([{ one: 1 }]);
    expect(held.size).toBe(1);

    // The database's side goes away while the connection sits idle in the pool.
    for (const client of held) client.resetAndDestroy();
    await waitFor(
      () =>
        logger.lines.some(
          (line) =>
            line.msg ===
            "A connection to the application database was lost. What ran on it failed; another is opened when one is needed.",
        ),
      "the line saying a connection was lost",
    );
    // What the line says of the error is its code, never its text.
    expect(JSON.stringify(logger.lines)).not.toContain("stack");
    expect(rowsOf(await database.db.execute(sql`select 2 as two`))).toEqual([{ two: 2 }]);
  });

  it.each([
    { arrives: "whole", inTwo: false },
    { arrives: "in two packets", inTwo: true },
  ])(
    "has the place back of a connection lost as a transaction begins on it, its begin arriving $arrives",
    async ({ inTwo }) => {
      let worked = false;
      cut = { at: "begin", inTwo, arrived: "" };
      const lost = await database.db
        .transaction(async () => {
          worked = true;
        })
        .catch((error: unknown) => error);
      expect(cut.arrived).toContain("begin");
      cut = null;
      expect({ failed: lost instanceof Error, worked }).toEqual({ failed: true, worked: false });
      // The pool holds one connection: a place never given back would leave this waiting for it,
      // and the pool's end after it.
      const next = await soon(
        database.db.execute(sql`select 3 as three`),
        "the pool's place for the next statement",
      );
      expect(rowsOf(next)).toEqual([{ three: 3 }]);
    },
  );
});
