import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  authRoutes,
  col,
  publicLinkRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  uploadRoutes as routes,
  runRoutes,
  type StructuredQuery,
  type UploadStatus,
  userRoutes,
  visitorRoutes,
} from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { queueDueSyncs } from "../src/datasources/sync.ts";
import { rowsOf } from "../src/db/database.ts";
import { dataSources, jobs as queue, uploads } from "../src/db/schema.ts";
import { transaction } from "../src/db/transactions.ts";
import type { Services } from "../src/services.ts";
import { CLUSTER_DATABASES, type Cluster, type Person } from "./support/cluster.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { runResult } from "./support/sample-world.ts";
import { TestClient } from "./support/server.ts";
import { uploadsCluster } from "./support/uploads-cluster.ts";
import { waitFor } from "./support/waiting.ts";

describe.each(CLUSTER_DATABASES)("uploads across servers on %s", (database) => {
  const { folder, grant, jobs, progress, sendPart, prepare, cluster } = uploadsCluster(database);
  let c: Cluster;
  beforeAll(() => {
    c = cluster();
  });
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
    const invite = await c.client(0, "admin").ok(userRoutes.create, {
      body: {
        email: "another@example.com",
        name: "Another",
        groupIds: [],
      },
    });
    const server = c.servers[1];
    if (!server) throw Error("Missing peer");
    const another = new TestClient(server.novi);
    await another.ok(authRoutes.completeLink, {
      body: {
        token: invite.invitation?.url.split("#token=")[1] ?? "",
        password: "another good password",
      },
    });
    const file = { body: { size: 1, fileName: "y.csv" } };
    // Whoever holds three drafts is told so; whoever holds none is told that others are uploading.
    const message = (answer: { body: unknown }) =>
      (answer.body as { error?: { message?: string } }).error?.message;
    const own = await reserve("admin", 0);
    expect([own.status, message(own)]).toEqual([
      429,
      "Finish or cancel an upload where it is open. An unused place clears after two minutes. A draft with data clears after an hour.",
    ]);
    const refused = await another.call(routes.begin, file);
    expect([refused.status, message(refused)]).toEqual([
      429,
      "Other files are being uploaded. Wait for one to finish and try again.",
    ]);
    for (const { id, person } of all)
      if (id) {
        expect((await progress(id, 1, person)).stage).toBe("sending");
        await c.client(1, person).ok(routes.discard, { params: { id } });
      }
    const { id } = await another.ok(routes.begin, file);
    await another.ok(routes.discard, { params: { id } });
  });

  it("binds the sender to the copies reviewed, including appends, even when the saved question changes", async () => {
    const admin = c.client(0, "admin"),
      sender = c.client(1, "analyst");
    await sharing(admin);
    const name = "Consignments";
    const made = await prepare(42, null, "analyst");
    expect((await made.confirm(1, name)).status).toBe(200);
    await jobs();
    const table = (await sender.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    if (!table || !source) throw Error("Missing upload");
    expect(table.canQuery).toBe(false);
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: source,
      source: { type: "table", schema: null, table: name },
      stages: [{}],
    };
    const save = (label: string, query: StructuredQuery) =>
      admin.ok(questionRoutes.create, {
        body: { name: label, collectionId: ROOT_COLLECTION_ID, query },
      });
    const all = await save("Every column", query);
    const named = await save("A private title", {
      ...query,
      stages: [{ fields: [col("region")] }],
    });
    const target = { kind: "question" as const, id: all.id };
    const draft = await prepare(20, { id: table.id, mode: "append", revision: 1 }, "analyst");
    const full = await makeLink(admin, target);
    expect((await draft.confirm(1, name)).status).toBe(409);
    const append = () =>
      sender.ok(routes.preview, { params: { id: draft.id }, body: { header: true } });
    const first = await append();
    expect(first.impact.links).toMatchObject({ count: 1, references: [] });
    const approve = (token: string) =>
      sender.call(routes.confirm, { params: { id: draft.id }, body: { name, token } });
    const renewal = await admin.ok(publicLinkRoutes.preview, {
      body: { ...target, linkId: full.id },
    });
    await admin.ok(publicLinkRoutes.publish, {
      params: { id: full.id },
      body: { target, seal: renewal.seal, revision: renewal.revision, linkRevision: 1 },
    });
    expect((await approve(first.token)).status).toBe(409);
    const second = await append();
    expect((await approve(second.token)).status).toBe(200);
    await admin.ok(publicLinkRoutes.stop, { params: { id: full.id }, body: { linkRevision: 2 } });
    await jobs();
    expect(await progress(draft.id, 0, "analyst")).toMatchObject({ stage: "failed" });
    const live = await makeLink(admin, target);
    const explicit = await makeLink(admin, { kind: "question", id: named.id });
    await admin.ok(questionRoutes.update, {
      params: { id: named.id },
      body: {
        revision: named.revision,
        query: {
          type: "native",
          version: 1,
          language: "sql",
          text: "select 1 as n",
          datasourceId: source,
          tags: [],
        },
      },
    });
    const preview = async (person: Person, body: string) => {
      const client = c.client(1, person);
      const params = await client.ok(routes.begin, {
        body: {
          fileName: "data.csv",
          size: body.length,
          target: { mode: "replace", id: table.id, revision: 1 },
        },
      });
      expect((await sendPart(1, params.id, body, person))?.status).toBe(200);
      await client.ok(routes.finish, { params });
      const check = await client.ok(routes.preview, { params, body: { header: true } });
      return { params, ...check };
    };
    for (const who of ["admin", "analyst"] as const) {
      const canName = who === "admin";
      const changed = await preview(who, "n\n7");
      const links = changed.impact.links;
      expect(links).toMatchObject({
        count: 2,
        references: canName ? [live.reference, explicit.reference] : [],
        broken: { count: 1, references: canName ? [explicit.reference] : [] },
      });
      if (!canName) {
        expect(JSON.stringify(changed.impact)).not.toContain("A private title");
        expect(changed.impact.possibleSql).toEqual({ names: [], others: 1 });
      }
      const client = c.client(1, who);
      await client.ok(routes.discard, { params: changed.params });
      const remove = await client.ok(routes.manage, { params: { id: table.id } });
      expect(remove?.impact.links?.broken).toEqual({
        count: 2,
        references: canName ? [live.reference, explicit.reference] : [],
      });
    }
    const directSql = await admin.ok(questionRoutes.create, {
      body: {
        name: "Consignment SQL",
        collectionId: ROOT_COLLECTION_ID,
        query: {
          type: "native",
          version: 1,
          language: "sql",
          datasourceId: source,
          text: "SELECT region FROM Consignments",
          tags: [],
        },
      },
    });
    const sqlLink = await makeLink(admin, { kind: "question", id: directSql.id });
    const possible = await makeLink(admin, { kind: "question", id: named.id });
    const check = await preview("admin", "n\n7");
    expect(check.impact.links?.broken.references).toEqual([explicit.reference]);
    expect(check.impact.links?.atRisk?.references).toEqual([sqlLink.reference, possible.reference]);
    expect.soft(check.impact.links?.missingSql?.references).toEqual([sqlLink.reference]);
    expect(check.impact.links?.uncertain.references).toEqual([possible.reference]);
    await admin.ok(routes.discard, { params: check.params });
    const gain = await preview("analyst", "region,n,internal_note\nSouth,4,secret");
    expect(gain.impact.links).toMatchObject({
      count: 4,
      atRisk: { count: 2, references: [] },
      broken: { count: 0 },
      uncertain: { count: 1, references: [] },
    });
    await sender.ok(routes.confirm, { params: gain.params, body: { name, token: gain.token } });
    await jobs();
    expect((await progress(gain.params.id, 0, "analyst")).stage).toBe("done");
    const host = c.servers[0];
    if (!host) throw Error("Missing server");
    const guest = new TestClient(host.novi);
    const { publicationId } = await guest.ok(visitorRoutes.page, {}, live.options);
    expect(await answer(guest, live, publicationId, publicationId)).toMatchObject({
      data: [["South"], [4]],
    });
    for (const link of [live, explicit, sqlLink, possible])
      await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
  });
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
  });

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
      expect(await readdir(join(folder(), "uploads", winner.id))).toEqual(["data"]);
      target = { id, revision: n / 100, mode: "replace" };
    }
  });

  // PostgreSQL runs these same interruptions with real process deaths
  // and orphan files in the upload-recovery step of several-servers.
  if (database === "pglite")
    it("recovers at each write boundary when the server loses its connection", async () => {
      const next = c.client(1, "admin");
      const text = "region,n\nNorth,43";
      const { id } = await next.ok(routes.begin, {
        body: { fileName: "Stops.csv", size: text.length },
      });
      const params = { id };
      const cut = async (
        run: (index: number) => Promise<unknown> | undefined,
        publishing = false,
      ) => {
        const index = await c.add();
        const server = c.servers[index];
        if (!server) throw Error("Missing server");
        const blocked = server.stage.hold((sql, where) =>
          publishing
            ? /^(insert into|update) "tables"/.test(sql)
            : sql === "begin" && where.includes("uploads/files"),
        );
        const request = run(index)?.catch(() => undefined);
        try {
          await Promise.race([
            blocked.reached,
            request?.then(() => {
              throw Error("Did not reach the write");
            }),
          ]);
          await c.kill(index);
        } finally {
          blocked.release();
        }
        await request;
      };
      await cut((i) => sendPart(i, id, text));
      expect((await progress(id)).received).toBe(0);
      expect((await sendPart(1, id, text))?.status).toBe(200);
      await cut((i) => c.client(i, "admin").call(routes.finish, { params }));
      expect((await progress(id)).stage).toBe("sending");
      await next.ok(routes.finish, { params });
      const { token } = await next.ok(routes.preview, { params, body: { header: true } });
      await next.ok(routes.confirm, { params, body: { name: "Stops", token } });
      const publish = async (id: string) => {
        await cut((i) => c.servers[i]?.novi.services.jobs.runDue(), true);
        expect((await progress(id)).stage).toBe("reading");
        await c.db
          .update(queue)
          .set({ leaseExpiresAt: new Date(0) })
          .where(and(eq(queue.kind, "sync"), eq(queue.status, "running")));
        await jobs();
        const done = await progress(id);
        expect(done).toMatchObject({ stage: "done", rows: 1, table: { name: "Stops" } });
        return done.table?.source ?? "";
      };
      const source = await publish(id);
      expect(await readdir(join(folder(), "uploads", id))).toEqual(["data"]);
      // An addition the server had written and not published is in the table once.
      const list = await next.ok(routes.mine, { query: {} });
      const table = list.tables.find((each) => each.name === "Stops");
      const more = await prepare(44, { id: table?.id ?? "", revision: 1, mode: "append" });
      await more.confirm(1, "Stops");
      await publish(more.id);
      const { data } = await runResult(next, runRoutes.adHoc, {
        body: {
          query: {
            type: "structured",
            version: 1,
            datasourceId: source,
            source: { type: "table", schema: null, table: "Stops" },
            stages: [{}],
          },
        },
      });
      expect(data[1]).toEqual([43, 44]);
    });

  // One connection serves PGlite, where nothing waits for a row.
  it.skipIf(database === "pglite")(
    "does not fail a file that its server, held up in the last try, ends just then",
    async () => {
      const file = await prepare(10);
      expect((await file.confirm(0, "Held up")).status).toBe(200);
      const [{ db }, other] = c.servers.map(({ novi }) => novi.services) as [Services, Services];
      await db.update(queue).set({ status: "failed" }).where(eq(queue.kind, "sync"));
      const [row] = await db.select().from(uploads).where(eq(uploads.id, file.id));
      const isIts = eq(dataSources.id, row?.source ?? "");
      let look: Promise<void> | undefined;
      await transaction(db, async (tx) => {
        await tx.update(dataSources).set({ syncStatus: "ok" }).where(isIts);
        await tx.update(uploads).set({ stage: "done" }).where(eq(uploads.id, file.id));
        look = queueDueSyncs(other);
        await waitFor(async () => {
          const waits = await db.execute(
            sql`select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
          );
          return rowsOf(waits).length > 0;
        }, "the look to wait for the source");
      });
      await look;
      const [source] = await db.select().from(dataSources).where(isIts);
      expect(source?.syncStatus).toBe("ok");
      expect(await progress(file.id)).toMatchObject({ stage: "done", error: null });
    },
  );
});
