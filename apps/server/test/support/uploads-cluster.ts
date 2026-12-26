import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadedFiles } from "@novi/connectors";
import { EVERYONE_GROUP_ID, uploadRoutes as routes, type UploadStatus } from "@novi/core";
import { afterAll, beforeAll, expect } from "vitest";
import { syncedEngine } from "../../src/engines.ts";
import { type Cluster, type ClusterDatabaseKind, type Person, startCluster } from "./cluster.ts";
import { ORIGIN } from "./server.ts";

/**
 * Two servers people upload files through, for the tests of one block:
 * started before them and stopped after. The administrator talks to the
 * first and sends each file's bytes to the second.
 */
export function uploadsCluster(database: ClusterDatabaseKind) {
  let c: Cluster;
  let folder: string;
  const grant = async (allowed: boolean) => {
    const admin = c.client(0, "admin");
    const { revision } = await admin.ok(routes.permissions, {});
    await admin.ok(routes.grant, { body: { revision, groupId: EVERYONE_GROUP_ID, allowed } });
  };
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "novi-upload-cluster-"));
    c = await startCluster({
      database,
      servers: 2,
      statementLimit: 2,
      engines: [syncedEngine(uploadedFiles())],
      env: { NOVI_SYNC_DIR: folder },
    });
    await grant(true);
  });
  afterAll(async () => {
    await c?.stop();
    if (folder) await rm(folder, { recursive: true, force: true });
  });
  const jobs = async () => {
    await c.servers[1]?.novi.services.jobs.runDue();
  };
  const progress = (id: string, index = 0, person: Person = "admin") =>
    c.client(index, person).ok(routes.status, { params: { id } });
  async function sendPart(index: number, id: string, body: string, person: Person = "admin") {
    return c.servers[index]?.novi.app.request(`/api/v1/uploads/${id}/parts/0`, {
      method: "PUT",
      body,
      headers: {
        origin: ORIGIN,
        "x-novi-request": "1",
        "content-length": String(body.length),
        "content-type": "application/octet-stream",
        cookie: c.client(index, person).cookie ?? "",
      },
    });
  }

  async function prepare(
    n: number,
    target?: UploadStatus["target"],
    person: Person = "admin",
    body = "region,n\nNorth," + n,
  ) {
    const client = c.client(0, person);
    const { id } = await client.ok(routes.begin, {
      body: { size: body.length, fileName: "a.csv", ...(target ? { target } : {}) },
    });
    const params = { id };
    const sent = await sendPart(1, id, body, person);
    expect(sent?.status).toBe(200);
    await client.ok(routes.finish, { params });
    const { token, impact } = await client.ok(routes.preview, { params, body: { header: true } });
    return {
      id,
      n,
      impact,
      confirm: (index: number, name: string) =>
        c.client(index, person).call(routes.confirm, { params, body: { name, token } }),
    };
  }
  return {
    cluster: () => c,
    folder: () => folder,
    grant,
    jobs,
    progress,
    sendPart,
    prepare,
  };
}
