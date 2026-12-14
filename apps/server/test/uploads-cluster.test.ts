import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadedFiles } from "@novi/connectors";
import {
  EVERYONE_GROUP_ID,
  uploadRoutes as routes,
  runRoutes,
  type UploadStatus,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncedEngine } from "../src/engines.ts";
import { CLUSTER_DATABASES, type Cluster, type Person, startCluster } from "./support/cluster.ts";
import { runResult } from "./support/sample-world.ts";
import { ORIGIN } from "./support/server.ts";

describe.each(CLUSTER_DATABASES)("uploads across servers on %s", (database) => {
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
  }, 60000);
  afterAll(async () => {
    await c?.stop();
    if (folder) await rm(folder, { recursive: true, force: true });
  });
  const jobs = async () => {
    await c.servers[1]?.novi.services.jobs.runDue();
  };
  const progress = (id: string, index = 0, person: Person = "admin") =>
    c.client(index, person).ok(routes.status, { params: { id } });
  const stage = () =>
    database === "pglite"
      ? c.servers[0]?.stage.hold((sql, where) => sql === "begin" && where.includes("uploads/"))
      : undefined;
  it("keeps three places per person and twelve overall even when rival requests arrive together", async () => {
    const reserve = (person: Person, index: number) =>
      c.client(index, person).call(routes.begin, { body: { size: 1, fileName: "x.csv" } });
    const held = stage();
    const one = reserve("admin", 0);
    await held?.reached;
    const people = ["admin", "analyst", "emea", "apac"] as const;
    const others = people.flatMap((person) =>
      [1, 0, 1, 0].map((i) => ({ person, promise: reserve(person, i) })),
    );
    held?.release();
    const all = await Promise.all(
      [{ person: "admin" as const, promise: one }, ...others].map(async ({ person, promise }) => {
        const { status, body } = await promise;
        expect([200, 429]).toContain(status);
        return { person, id: status === 200 ? routes.begin.response.parse(body).id : null };
      }),
    );
    for (const p of people) expect(all.filter((r) => r.person === p && r.id)).toHaveLength(3);
    for (const { id, person } of all)
      if (id) {
        expect((await progress(id, 1, person)).stage).toBe("sending");
        await c.client(1, person).ok(routes.discard, { params: { id } });
      }
  }, 30000);

  async function prepare(n: number, target?: UploadStatus["target"], person: Person = "admin") {
    const client = c.client(0, person);
    const body = "region,n\nNorth," + n;
    const { id } = await client.ok(routes.begin, {
      body: { size: body.length, fileName: "a.csv", ...(target ? { target } : {}) },
    });
    const params = { id };
    const sent = await c.servers[1]?.novi.app.request(`/api/v1/uploads/${id}/parts/0`, {
      method: "PUT",
      body,
      headers: {
        origin: ORIGIN,
        "x-novi-request": "1",
        "content-length": String(body.length),
        "content-type": "application/octet-stream",
        cookie: client.cookie ?? "",
      },
    });
    expect(sent?.status).toBe(200);
    await client.ok(routes.finish, { params });
    const { token } = await client.ok(routes.preview, { params, body: { header: true } });
    return {
      id,
      n,
      confirm: (index: number, name: string) =>
        c.client(index, person).call(routes.confirm, { params, body: { name, token } }),
    };
  }
  it("keeps a successful file and a failed file independent across a later publication", async () => {
    const a = await prepare(10);
    expect((await a.confirm(0, "First")).status).toBe(200);
    await jobs();
    const done = await progress(a.id);
    expect(done.stage).toBe("done");
    const b = await prepare(20, null, "analyst");
    expect((await b.confirm(1, "Other")).status).toBe(200);
    const whilePending = await progress(a.id, 1);
    await grant(false);
    await jobs();
    const afterFailure = await progress(a.id);
    await grant(true);
    const failed = await progress(b.id, 1, "analyst");
    expect(failed.stage).toBe("failed");
    expect(failed.error).toBeTruthy();
    const last = await prepare(30);
    expect((await last.confirm(0, "Last")).status).toBe(200);
    await jobs();
    expect(await progress(last.id, 1)).toMatchObject({ stage: "done" });
    expect(await progress(b.id, 0, "analyst")).toEqual(failed);
    expect([whilePending, afterFailure, await progress(a.id, 1)]).toEqual([done, done, done]);
  }, 60000);

  it("publishes one winner for a shared name, then for a shared replacement revision", async () => {
    const admin = c.client(1, "admin");
    let target: UploadStatus["target"] = null;
    for (const n of [100, 200]) {
      const a = await prepare(n, target),
        b = await prepare(n + 1, target);
      const held = stage();
      const first = a.confirm(0, "Race");
      await held?.reached;
      const second = b.confirm(1, "Race");
      held?.release();
      const results = await Promise.all([first, second]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
      const [winner, loser] = results[0].status === 200 ? [a, b] : [b, a];
      await jobs();
      const { table } = await progress(winner.id, 1);
      if (!table) throw Error("No winning table");
      const list = await admin.ok(routes.mine, { query: {} });
      const matches = list.tables.filter((t) => t.name === "Race");
      expect(matches).toHaveLength(1);
      const id = matches[0]?.id ?? "";
      const info = await admin.ok(routes.manage, { params: { id } });
      expect(info?.revision).toBe(n / 100);
      expect((await loser.confirm(1, "Race")).status).toBe(409);
      await admin.ok(routes.discard, { params: { id: loser.id } });
      const result = await runResult(admin, runRoutes.adHoc, {
        body: {
          query: {
            type: "structured",
            version: 1,
            datasourceId: table.source,
            source: { type: "table", schema: null, table: table.name },
            stages: [{}],
          },
        },
      });
      expect(result.data[1]).toEqual([winner.n]);
      expect(await readdir(join(folder, "uploads", winner.id))).toEqual(["data"]);
      target = { id, revision: n / 100, mode: "replace" };
    }
  }, 60000);
});
