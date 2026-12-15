import type { Client } from "@modelcontextprotocol/client";
import {
  datasourceRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  visitorRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A question in InfluxQL, run by an agent through run_query on a real
 * InfluxDB 3 Core, started for the run from NOVI_TEST_INFLUXDB
 * (`scripts/influxdb-test-server.mjs`). Without the binary it is skipped
 * and says how to get it.
 */

declare module "vitest" {
  export interface ProvidedContext {
    influxdb: { url: string | null; token: string | null; reason: string | null };
  }
}

const influxdb = inject("influxdb");
const DATABASE = `novi_agents_${process.pid}`;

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
  influxdb.reason ?? "a question in InfluxQL, run by an agent",
  () => {
    let server: TestServer;
    let person: TestClient;
    let agent: Client;
    let datasourceId: string;

    beforeAll(async () => {
      await admin("POST", "/api/v3/configure/database", { db: DATABASE });
      await admin("POST", "/api/v3/configure/table", {
        db: DATABASE,
        table: "cpu",
        tags: ["host"],
        fields: [{ name: "usage", type: "float64" }],
      });
      await admin(
        "POST",
        `/api/v3/write_lp?db=${DATABASE}&precision=nanosecond`,
        [
          "cpu,host=alpha usage=21.5 1772323200000000000",
          "cpu,host=beta usage=40 1772323200000000001",
          "cpu,host=alpha usage=23.25 1772326800000000000",
        ].join("\n"),
      );
      // Novi's own engines, InfluxDB among them.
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
      await turnOnAgents(person, { results: "rows" });
      const token = await makeToken(person, ["data:read", "data:sql"]);
      agent = await connect(server, token.secret);
    });

    afterAll(async () => {
      await agent?.close();
      await server?.stop();
      await admin(
        "DELETE",
        `/api/v3/configure/database?db=${DATABASE}&hard_delete_at=now`,
        "",
      ).catch(() => undefined);
    });

    it("is listed with the engine's languages, and runs with its value bound", async () => {
      const listed = structured(await agent.callTool({ name: "list_data_sources", arguments: {} }));
      expect(listed.data).toMatchObject({
        dataSources: [
          {
            id: datasourceId,
            structured: true,
            languages: [
              {
                id: "sql",
                name: "SQL",
                variables: ["value", "field-filter"],
                optionalClauses: true,
              },
              { id: "influxql", name: "InfluxQL", variables: ["value"], optionalClauses: true },
            ],
          },
        ],
      });
      const ran = await agent.callTool({
        name: "run_query",
        arguments: {
          query: {
            type: "native",
            version: 1,
            datasourceId,
            language: "influxql",
            text: "SELECT usage FROM cpu WHERE host = {{host}}",
            tags: [{ name: "host", kind: "value", type: "text" }],
          },
          parameters: { host: "alpha" },
        },
      });
      if (ran.isError) throw new Error(JSON.stringify(ran.content));
      expect(structured(ran).data).toEqual({
        columns: [
          {
            name: "iox::measurement",
            displayName: "iox::measurement",
            baseType: "string",
            semanticType: null,
          },
          { name: "time", displayName: "time", baseType: "datetime", semanticType: null },
          { name: "usage", displayName: "usage", baseType: "float", semanticType: null },
        ],
        rows: [
          ["cpu", "2026-03-01T00:00:00.000Z", 21.5],
          ["cpu", "2026-03-01T01:00:00.000Z", 23.25],
        ],
      });
    });

    it("keeps an added InfluxDB field out of public table and SQL answers", async () => {
      await sharing(person);
      const visitor = server.client();
      const links = [];
      for (const query of [
        {
          type: "structured",
          version: 1,
          datasourceId,
          source: { type: "table", schema: null, table: "cpu" },
          stages: [{}],
        },
        {
          type: "native",
          version: 1,
          datasourceId,
          language: "sql",
          text: "select * from cpu",
          tags: [],
        },
        {
          type: "native",
          version: 1,
          datasourceId,
          language: "influxql",
          text: "SELECT * FROM cpu",
          tags: [],
        },
      ] satisfies Query[]) {
        const q = await person.ok(questionRoutes.create, {
          body: { name: "CPU usage", collectionId: ROOT_COLLECTION_ID, query },
        });
        links.push(await makeLink(person, { kind: "question", id: q.id }));
      }
      await admin(
        "POST",
        `/api/v3/write_lp?db=${DATABASE}&precision=nanosecond`,
        "cpu,host=gamma usage=51,internal_note=86753 1772326800000000001",
      );
      await syncDatasource(server.services, datasourceId);
      for (const link of links) {
        const { publicationId } = await visitor.ok(visitorRoutes.page, {}, link.options);
        const result = await answer(visitor, link, publicationId, publicationId);
        const text = JSON.stringify(result);
        expect(text).toContain("gamma");
        expect(text).not.toMatch(/86753|internal_note/);
      }
    });
  },
);
