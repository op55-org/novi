import { randomBytes } from "node:crypto";
import type { Driver } from "@novi/connectors";
import { datasourceRoutes, groupRoutes } from "@novi/core";
import { postgres } from "@novi/sql";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryLogger } from "../src/platform/logger.ts";
import { createFakeDriver, fakeState } from "./support/fake-driver.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What reaches the log and the response when the database or a driver
 * fails: never a statement's parameters, the database's own text quoting a
 * value, or a driver's text with connection details.
 */

const sentinel = () => `SENTINEL-${randomBytes(6).toString("hex")}`;

/** A driver whose connection test fails the way a driver library does: a coded error with details in its text. */
function leakyDriver(secret: string): Driver {
  const base = createFakeDriver(fakeState(), "leaky");
  return {
    ...base,
    async connect(config, context) {
      const connection = await base.connect(config, context);
      return {
        ...connection,
        async test() {
          throw Object.assign(new Error(`connect ECONNREFUSED db.internal:5432 (user ${secret})`), {
            code: "ECONNREFUSED",
            syscall: "connect",
            address: secret,
          });
        },
      };
    },
  };
}

let server: TestServer;
let admin: TestClient;
const driverSecret = sentinel();

beforeAll(async () => {
  server = await createTestServer({
    engines: [
      { driver: createFakeDriver(fakeState()), dialect: postgres },
      { driver: leakyDriver(driverSecret), dialect: postgres },
    ],
  });
  admin = await server.setupAdmin();
});
afterAll(() => server.stop());

describe("a failing statement", () => {
  it("is logged by its SQLSTATE and operation, never by its parameters", async () => {
    const value = sentinel();
    // The table refuses the row, as a constraint a request got past would.
    await server.services.db.execute(
      sql`alter table groups add constraint refused check (description <> ${sql.raw(`'${value}'`)})`,
    );
    const result = await admin.call(groupRoutes.create, {
      body: { name: "Sentinels", description: value },
    });
    await server.services.db.execute(sql`alter table groups drop constraint refused`);
    expect(result.status).toBe(500);
    expect(JSON.stringify(result.body)).not.toContain(value);
    const log = JSON.stringify(server.logs.lines);
    expect(log).not.toContain(value);
    const line = server.logs.lines.find((entry) => entry.msg === "A request failed.");
    expect(line?.error).toEqual({
      name: "DatabaseError",
      sqlState: "23514",
      constraint: "refused",
      table: "groups",
      routine: expect.any(String),
      operation: "insert groups",
    });
  });

  it("is not reached by text the database cannot hold, which is refused and not logged", async () => {
    const value = sentinel();
    const failures = () => server.logs.lines.filter((entry) => entry.level === "error").length;
    const before = failures();
    const refused = await admin.fails(
      groupRoutes.create,
      { body: { name: "Sentinels", description: `${value}\u0000` } },
      "invalid-request",
    );
    expect(refused.message).toContain("holds a character that cannot be saved");
    expect(JSON.stringify(refused)).not.toContain(value);
    expect(failures()).toBe(before);
    expect(JSON.stringify(server.logs.lines)).not.toContain(value);
  });

  it("keeps a database's own text out, where it quotes the value", async () => {
    const value = sentinel();
    const logger = memoryLogger();
    const failure = await server.services.db.execute(sql`select ${value}::int`).then(
      () => null,
      (error: unknown) => error,
    );
    expect(String((failure as Error).message)).toContain(value);
    logger.error("A statement failed.", { error: failure });
    expect(JSON.stringify(logger.lines)).not.toContain(value);
    expect(logger.lines[0]?.error).toMatchObject({ name: "DatabaseError", sqlState: "22P02" });
  });
});

describe("a statement whose connection is lost", () => {
  it("is logged by its operation, never by its parameters, though it has no SQLSTATE", () => {
    const value = sentinel();
    // What Drizzle throws when the database's side ends the connection under a statement:
    // the statement and its values in the message, and a cause with no code at all.
    const lost = Object.assign(
      new Error(
        `Failed query: insert into "stored_result_chunks" ("entry_id", "bytes") values ($1, $2)\nparams: ${value},AAAA`,
        { cause: new Error("Connection terminated unexpectedly") },
      ),
      {
        query: 'insert into "stored_result_chunks" ("entry_id", "bytes") values ($1, $2)',
        params: [value, "AAAA"],
      },
    );
    const reset = Object.assign(
      new Error(`Failed query: select 1 where $1 = $1\nparams: ${value}`, {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      }),
      { query: "select 1 where $1 = $1", params: [value] },
    );
    const logger = memoryLogger();
    logger.warn("A result could not be stored for other servers.", { error: lost });
    logger.warn("Ending a claimed statement failed.", { error: reset });
    expect(JSON.stringify(logger.lines)).not.toContain(value);
    expect(logger.lines[0]?.error).toEqual({
      name: "DatabaseError",
      operation: "insert stored_result_chunks",
    });
    expect(logger.lines[1]?.error).toEqual({
      name: "DatabaseError",
      code: "ECONNRESET",
      operation: "select",
    });
  });
});

describe("a driver's error", () => {
  it("is logged by its code, never by its text", async () => {
    const result = await admin.call(datasourceRoutes.test, {
      body: { engine: "leaky", settings: { host: "h", database: "d" } },
    });
    expect(result.status).toBe(502);
    expect(JSON.stringify(result.body)).not.toContain(driverSecret);
    expect(JSON.stringify(server.logs.lines)).not.toContain(driverSecret);
    const line = server.logs.lines.find(
      (entry) => entry.msg === "A connection test failed unexpectedly.",
    );
    expect(line?.error).toEqual({ name: "Error", code: "ECONNREFUSED", driverError: true });
  });
});

describe("a fault in Novi", () => {
  it("keeps its message and stack", () => {
    const logger = memoryLogger();
    logger.error("A request failed.", { error: new TypeError("x is not a function") });
    expect(logger.lines[0]?.error).toMatchObject({
      name: "TypeError",
      message: "x is not a function",
      stack: expect.stringContaining("TypeError"),
    });
  });
});
