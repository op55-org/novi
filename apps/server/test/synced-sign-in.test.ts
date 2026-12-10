import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { amazonDynamoDb } from "@novi/connectors";
import { datasourceRoutes, resultRows, runRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncCopy } from "../src/datasources/synced.ts";
import { syncedCopies } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A synced source whose sign-in is changed during a round, through the
 * server, with Amazon DynamoDB's kind against a stand-in that answers each
 * access key with its own account's items: the copy published after the
 * change holds the new account's items only.
 */

const ACCOUNT_A = "AKIAACCOUNTA00000001";
const ACCOUNT_B = "AKIAACCOUNTB00000001";
const items: Record<string, string[]> = {
  [ACCOUNT_A]: ["a1", "a2", "a3", "a4"],
  [ACCOUNT_B]: ["b1", "b2", "b3", "b4"],
};

/** Answers DynamoDB's requests as the account whose key signed them: pages of two items. */
function answer(headers: Record<string, string | string[] | undefined>, body: string) {
  const key = /Credential=([A-Z0-9]+)\//.exec(String(headers.authorization ?? ""))?.[1] ?? "";
  const target = String(headers["x-amz-target"] ?? "");
  if (target.endsWith("ListTables")) return { TableNames: ["orders"] };
  if (target.endsWith("DescribeTable")) {
    return {
      Table: {
        TableName: "orders",
        KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
        AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }],
        ItemCount: 4,
        TableSizeBytes: 100,
      },
    };
  }
  const mine = items[key] ?? [];
  const asked = JSON.parse(body || "{}") as { ExclusiveStartKey?: { id?: { S?: string } } };
  const after = asked.ExclusiveStartKey?.id?.S;
  const from = after === undefined ? 0 : mine.indexOf(after) + 1;
  const page = mine.slice(from, from + 2);
  return {
    Items: page.map((id) => ({ id: { S: id }, account: { S: key } })),
    ...(from + 2 < mine.length ? { LastEvaluatedKey: { id: { S: page.at(-1) } } } : {}),
  };
}

/** A Scan that goes on from a page waits this long before it is answered. */
let laterPagesMs = 0;
let standIn: Server;
let port = 0;
let syncDir = "";
let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  standIn = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const later = body.includes("ExclusiveStartKey") ? laterPagesMs : 0;
      setTimeout(() => {
        if (response.destroyed) return;
        response.writeHead(200, { "content-type": "application/x-amz-json-1.0" });
        response.end(JSON.stringify(answer(request.headers, body)));
      }, later);
    });
  });
  // One of the ports this machine's tests keep for stand-ins.
  for (port = 3243; port <= 3249; port++) {
    const listening = await new Promise<boolean>((resolve) => {
      standIn.once("error", () => resolve(false));
      standIn.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (listening) break;
  }
  port = (standIn.address() as AddressInfo).port;
  syncDir = mkdtempSync(join(tmpdir(), "novi-synced-sign-in-"));
  server = await createTestServer({
    engines: [syncedEngine(amazonDynamoDb())],
    env: { NOVI_SYNC_DIR: syncDir, NOVI_SYNC_LOOPBACK_HTTP: `127.0.0.1:${port}` },
  });
  admin = await server.setupAdmin();
});

afterAll(async () => {
  await server?.stop();
  await new Promise((resolve) => standIn?.close(resolve));
  rmSync(syncDir, { recursive: true, force: true });
});

const ids = async (id: string) => {
  const result = await runResult(admin, runRoutes.adHoc, {
    body: {
      query: {
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: id,
        text: "SELECT id FROM orders ORDER BY id",
        tags: [],
      },
      fresh: true,
    },
  });
  return (resultRows(result) as { id: unknown }[]).map((row) => String(row.id));
};

describe("a synced source whose sign-in changes during a round", () => {
  it("publishes only what the new sign-in reads", async () => {
    const settings = {
      region: "eu-west-1",
      signIn: "keys",
      accessKeyId: ACCOUNT_A,
      secretAccessKey: "secret-of-account-a",
      tables: "all",
      endpoint: `http://127.0.0.1:${port}`,
    };
    const created = await admin.ok(datasourceRoutes.create, {
      body: { name: "Orders", engine: "amazon-dynamodb", settings, access: "query" },
    });
    while (await server.services.jobs.runNext()) {
      // The first copy, of account A.
    }
    expect(await ids(created.id)).toEqual(["a1", "a2", "a3", "a4"]);
    // A round's pass reads account A's first page, and an administrator stops it while it waits for
    // the next: its working copy, holding that page, is kept for the next sync.
    const job = "0193b000-0000-7000-8000-0000000000d1";
    await server.services.db
      .update(syncedCopies)
      .set({ stopJobId: job })
      .where(eq(syncedCopies.datasourceId, created.id));
    laterPagesMs = 5_000;
    expect(
      await syncCopy(server.services, created.id, {
        jobId: job,
        signal: new AbortController().signal,
      }),
    ).toBe("unfinished");
    laterPagesMs = 0;
    const [stopped] = await server.services.db
      .select()
      .from(syncedCopies)
      .where(eq(syncedCopies.datasourceId, created.id));
    expect(stopped?.working).not.toBeNull();
    expect(stopped?.lastRun?.outcome).toBe("stopped");
    // An administrator replaces the key with account B's.
    const before = await admin.ok(datasourceRoutes.get, { params: { id: created.id } });
    await admin.ok(datasourceRoutes.update, {
      params: { id: created.id },
      body: {
        settings: { ...settings, accessKeyId: ACCOUNT_B, secretAccessKey: "secret-of-account-b" },
        settingsVersion: before.settingsVersion,
      },
    });
    // Until the next copy is published, questions read account A's.
    expect(await ids(created.id)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(
      await syncCopy(server.services, created.id, {
        jobId: "0193b000-0000-7000-8000-0000000000d2",
        signal: new AbortController().signal,
      }),
    ).toBe("published");
    expect(await ids(created.id)).toEqual(["b1", "b2", "b3", "b4"]);
  });
});
