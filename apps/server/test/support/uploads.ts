import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadedFiles } from "@novi/connectors";
import { uploadRoutes as routes, type UploadStatus } from "@novi/core";
import { afterAll, beforeAll, expect } from "vitest";
import { dataSources } from "../../src/db/schema.ts";
import { syncedEngine } from "../../src/engines.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./server.ts";

/**
 * A server people upload files to, for the tests of one file: started
 * before them and stopped after. Every table uploaded is published again
 * with each file, so tests that upload many are kept apart.
 */
export function uploadsServer() {
  let server: TestServer;
  let admin: TestClient;
  let colleague: TestClient;
  const folder = mkdtempSync(join(tmpdir(), "novi-file-"));
  beforeAll(async () => {
    server = await createTestServer({
      engines: [syncedEngine(uploadedFiles())],
      env: { NOVI_SYNC_DIR: folder },
    });
    admin = await server.setupAdmin();
    colleague = await server.addUser(admin, { email: "clara@example.com", name: "Clara" });
  });
  afterAll(async () => {
    await server.stop();
    await rm(folder, { recursive: true, force: true });
  });
  const begin = (size: number, client = admin) =>
    client.ok(routes.begin, { body: { fileName: "rows.csv", size } });
  async function send(
    id: string,
    body: string | Uint8Array<ArrayBuffer>,
    index = 0,
    client = admin,
    length: number | null = Buffer.byteLength(body),
  ) {
    const res = await server.app.request(`/api/v1/uploads/${id}/parts/${index}`, {
      method: "PUT",
      body,
      headers: {
        "X-Novi-Request": "1",
        origin: ORIGIN,
        cookie: client.cookie ?? "",
        "content-type": "application/octet-stream",
        ...(length === null ? {} : { "content-length": String(length) }),
      },
    });
    return { status: res.status, body: await res.json() };
  }
  async function ready(data: string, target?: NonNullable<UploadStatus["target"]>, client = admin) {
    const { id } = await client.ok(routes.begin, {
      body: { fileName: "rows.csv", size: Buffer.byteLength(data), ...(target ? { target } : {}) },
    });
    expect(await send(id, data, 0, client)).toMatchObject({ status: 200 });
    await client.ok(routes.finish, { params: { id } });
    return id;
  }
  async function jobs() {
    while (await server.services.jobs.runNext()) {}
    const [source] = await server.services.db.select().from(dataSources);
    expect(source?.lastSyncError).toBeNull();
    expect(source?.syncStatus).toBe("ok");
  }
  async function save(id: string, name: string) {
    const params = { id };
    const review = await admin.ok(routes.preview, { params, body: {} });
    const body = { name, token: review.token };
    const results = await Promise.all([
      admin.ok(routes.confirm, { params, body }),
      admin.ok(routes.confirm, { params, body }),
    ]);
    expect(results[0]?.id).toBe(results[1]?.id);
    await jobs();
    return admin.ok(routes.status, { params });
  }
  return {
    folder,
    /** The server, its administrator, and a colleague who may not upload until allowed. */
    people: () => ({ server, admin, colleague }),
    begin,
    send,
    ready,
    jobs,
    save,
  };
}
