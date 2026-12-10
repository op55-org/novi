import {
  datasourceRoutes,
  type NativeQuery,
  runRoutes,
  type TemplateTag,
  valueAt,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { runError, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * Questions written by hand on InfluxDB, in SQL and InfluxQL, through the
 * whole pipeline on a real InfluxDB 3 Core (`scripts/influxdb-test-server.mjs`),
 * against what must not get through: another database's data, a write, a
 * file or an address, a second statement, and a value read as text of the
 * statement. Beside the data source's database is another, holding a
 * secret. Without the binary it is skipped and says how to get it.
 */

declare module "vitest" {
  export interface ProvidedContext {
    influxdb: { url: string | null; token: string | null; reason: string | null };
  }
}

const influxdb = inject("influxdb");
const DATABASE = `novi_security_${process.pid}`;
const OTHER = `novi_private_${process.pid}`;

/** One request to InfluxDB's API as its administrator. */
async function admin(method: string, path: string, body: unknown): Promise<void> {
  const response = await fetch(`${influxdb.url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${influxdb.token}`, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
}

describe.skipIf(influxdb.url === null)(
  influxdb.reason ?? "questions written by hand on InfluxDB, against what must not get through",
  () => {
    let server: TestServer;
    let person: TestClient;
    let datasourceId: string;

    beforeAll(async () => {
      for (const db of [DATABASE, OTHER]) await admin("POST", "/api/v3/configure/database", { db });
      await admin(
        "POST",
        `/api/v3/write_lp?db=${DATABASE}&precision=nanosecond`,
        [
          "cpu,host=alpha usage=21.5 1772323200000000000",
          "cpu,host=beta usage=40 1772323200000000001",
          "cpu,host=alpha usage=23.25 1772326800000000000",
        ].join("\n"),
      );
      await admin(
        "POST",
        `/api/v3/write_lp?db=${OTHER}&precision=nanosecond`,
        "secret,password=hidden value=42i 1772323200000000000",
      );
      const { builtinEngines } = await import("../src/engines.ts");
      server = await createTestServer({ engines: builtinEngines() });
      person = await server.setupAdmin();
      const created = await person.ok(datasourceRoutes.create, {
        body: {
          name: "Sensors",
          engine: "influxdb",
          settings: {
            host: "127.0.0.1",
            port: Number(new URL(influxdb.url ?? "http://127.0.0.1:1").port),
            database: DATABASE,
            token: influxdb.token ?? "",
            tls: "disable",
          },
          access: "query",
          profiling: false,
        },
      });
      datasourceId = created.id;
      await server.services.jobs.runDue();
    });

    afterAll(async () => {
      await server?.stop();
      for (const db of [DATABASE, OTHER]) {
        await admin("DELETE", `/api/v3/configure/database?db=${db}&hard_delete_at=now`, "").catch(
          () => undefined,
        );
      }
    });

    const native = (language: string, text: string, tags: TemplateTag[] = []): NativeQuery => ({
      type: "native",
      version: 1,
      datasourceId,
      language,
      text,
      tags,
    });
    /** The readings `cpu` holds, counted in SQL. */
    const readings = async () =>
      valueAt(
        (
          await runResult(person, runRoutes.adHoc, {
            body: { query: native("sql", "SELECT count(*) AS n FROM cpu") },
          })
        ).data[0] ?? [],
        0,
      );

    it("reads nothing of another database, writes nothing, and reads no file or address", async () => {
      const statements: [string, string][] = [
        ...[
          `SELECT * FROM ${OTHER}.iox.secret`,
          `SELECT * FROM ${OTHER}.secret`,
          "SELECT * FROM read_json('file:///etc/passwd')",
          "SELECT * FROM parquet_scan('/etc/passwd')",
          "SELECT * FROM object_store('http://127.0.0.1:8208/x')",
          "WITH d AS (DELETE FROM cpu RETURNING *) SELECT * FROM d",
          "SELECT 1 INTO foo",
          "COPY (SELECT 1) TO '/tmp/novi-unallowed'",
          "SELECT usage FROM cpu; DELETE FROM cpu",
        ].map((text): [string, string] => ["sql", text]),
        ...[
          `SELECT * FROM "${OTHER}"."autogen"."secret"`,
          `SHOW MEASUREMENTS ON ${OTHER}`,
          `SHOW FIELD KEYS ON ${OTHER}`,
          `SHOW TAG VALUES ON ${OTHER} FROM secret WITH KEY = "password"`,
          `SHOW RETENTION POLICIES ON ${OTHER}`,
          "SHOW DATABASES",
          "DELETE FROM cpu",
          "DROP MEASUREMENT cpu",
          "SELECT usage INTO other FROM cpu",
          "SELECT usage FROM cpu; SELECT * FROM secret",
        ].map((text): [string, string] => ["influxql", text]),
      ];
      for (const [language, text] of statements) {
        const error = await runError(person, runRoutes.adHoc, {
          body: { query: native(language, text) },
        });
        // Refused, and nothing the other database holds in what was said.
        expect({ language, text, said: JSON.stringify(error).includes("hidden") }).toEqual({
          language,
          text,
          said: false,
        });
      }
      // The catalog a question may read is this database's.
      const tables = await runResult(person, runRoutes.adHoc, {
        body: { query: native("sql", "SELECT DISTINCT table_name FROM information_schema.tables") },
      });
      const names = Array.from({ length: tables.rowCount }, (_, row) =>
        valueAt(tables.data[0] ?? [], row),
      );
      expect(names).toContain("cpu");
      expect(names).not.toContain("secret");
      expect(await readings()).toBe(3);
    }, 120_000);

    it("binds every value apart from the text, in SQL and InfluxQL", async () => {
      const tag: TemplateTag = { name: "x", kind: "value", type: "text" };
      const hosts = async (language: string, value: string) =>
        (
          await runResult(person, runRoutes.adHoc, {
            body: {
              query: native(language, "SELECT usage FROM cpu WHERE host = {{x}}", [tag]),
              parameters: { x: value },
            },
          })
        ).rowCount;
      for (const language of ["sql", "influxql"]) {
        expect({ language, alpha: await hosts(language, "alpha") }).toEqual({ language, alpha: 2 });
        for (const value of [
          "a' OR true --",
          "a\\'; DROP MEASUREMENT cpu; --",
          "alpha' OR host = 'beta",
          '" OR 1=1 --',
          "$1",
          "1ms",
          "{{x}}",
        ]) {
          expect({ language, value, rows: await hosts(language, value) }).toEqual({
            language,
            value,
            rows: 0,
          });
        }
      }
      expect(await readings()).toBe(3);
    }, 120_000);
  },
);
