import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadedFiles } from "@novi/connectors";
import {
  ADMIN_GROUP_ID,
  authRoutes,
  call,
  col,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  newId,
  publicLinkRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  uploadRoutes as routes,
  runRoutes,
  type StructuredQuery,
  type UploadStatus,
  userRoutes,
  visitorRoutes,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memberships, publicLinks, jobs as queue, users } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { CLUSTER_DATABASES, type Cluster, type Person, startCluster } from "./support/cluster.ts";
import { documentOf } from "./support/dashboards.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { runResult } from "./support/sample-world.ts";
import { ORIGIN, TestClient } from "./support/server.ts";

async function boardWithChoices(admin: TestClient, questionId: string, fixed = false) {
  const { id } = await admin.ok(dashboardRoutes.create, {
    body: { name: "Private filter", collectionId: ROOT_COLLECTION_ID },
  });
  const params = { id };
  const doc = documentOf(await admin.ok(dashboardRoutes.get, { params }));
  await admin.ok(dashboardRoutes.save, {
    params,
    body: {
      ...doc,
      parameters: [
        {
          id: "where",
          slug: "where",
          name: "Region",
          type: "text",
          values: fixed
            ? { source: "list", options: [{ value: "Preset" }] }
            : { source: "targets" },
        },
      ],
      cards: [
        {
          id: newId(),
          kind: "question",
          questionId,
          tabId: null,
          x: 0,
          y: 0,
          w: 10,
          h: 5,
          wiring: [
            { parameterId: "where", target: { type: "column", stage: 0, column: col("region") } },
          ],
        },
      ],
    },
  });
  return id;
}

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
  }, 180_000);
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
  }, 30000);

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
  }, 180_000);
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
  }, 180_000);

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
  }, 180_000);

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
            ? sql.startsWith('insert into "tables"')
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
      await cut((i) => c.servers[i]?.novi.services.jobs.runDue(), true);
      expect((await progress(id)).stage).toBe("reading");
      await c.db
        .update(queue)
        .set({ leaseExpiresAt: new Date(0) })
        .where(and(eq(queue.kind, "sync"), eq(queue.status, "running")));
      await jobs();
      expect(await progress(id)).toMatchObject({
        stage: "done",
        rows: 1,
        table: { name: "Stops" },
      });
      expect(await readdir(join(folder, "uploads", id))).toEqual(["data"]);
    }, 180_000);
  it("compares each replacement for the sender, administrator and visitor by confirmed name", async () => {
    const admin = c.client(0, "admin");
    const sender = c.client(1, "analyst");
    await sharing(admin);
    const name = "Freight";
    const made = await prepare(2, null, "analyst");
    expect((await made.confirm(1, name)).status).toBe(200);
    await jobs();
    const table = (await sender.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    const host = c.servers[0];
    if (!table || !source || !host) throw Error("Missing uploaded table");
    const visitor = new TestClient(host.novi);
    const base: StructuredQuery = {
      version: 1,
      type: "structured",
      datasourceId: source,
      source: { type: "table", schema: null, table: name },
      stages: [{}],
    };
    const native = (text: string): Query => ({
      version: 1,
      type: "native",
      language: "sql",
      text,
      tags: [],
      datasourceId: source,
    });
    async function create(name: string, query: Query) {
      return (
        await admin.ok(questionRoutes.create, {
          body: { collectionId: ROOT_COLLECTION_ID, name, query },
        })
      ).id;
    }
    const all = await create("All", base);
    const star = await create("Star", native('select * from "Freight"'));
    await runResult(admin, runRoutes.question, { params: { id: star }, body: { fresh: true } });
    const over = (questionId: string): StructuredQuery => ({
      ...base,
      source: { type: "question", questionId },
    });
    const ids = [
      all,
      await create("Named", { ...base, stages: [{ fields: [col("region"), col("n")] }] }),
      await create("Nested", over(all)),
      await create("Joined", {
        ...base,
        stages: [
          {
            joins: [
              {
                alias: "second",
                source: base.source,
                strategy: "left",
                on: call("=", [col("region"), col("region", { join: "second" })]),
              },
            ],
          },
        ],
      }),
      star,
      await create("Named SQL", native("select region,n from main.freight")),
      await create("On SQL", over(star)),
      await create("Alias", native("select *, 7 as extra from Freight")),
      await create("Count", {
        ...base,
        stages: [{ aggregations: [{ name: "Total", expr: call("count", []) }] }],
      }),
    ];
    await create("Computed", native("select * from query_table('Fre' || 'ight')"));
    const links: Awaited<ReturnType<typeof makeLink>>[] = [];
    for (const id of ids) links.push(await makeLink(admin, { kind: "question", id }));
    // Count membership lookups through the public route. Each address
    // must still be decided even when all nine have the same publisher.
    let lookups = 0,
      complete = false;
    const watch =
      database === "pglite"
        ? host.stage.hold((sql) => {
            if (sql.includes('from "memberships"')) lookups++;
            return complete;
          })
        : undefined;
    watch?.release();
    const other =
      (await admin.ok(routes.manage, { params: { id: table.id } }))?.impact.links?.uncertain
        .count ?? 0;
    complete = true;
    if (watch) expect.soft(lookups).toBeLessThanOrEqual(3);
    // Columns are in the order of the nine addresses above. SQL can change
    // shape only at execution, so R warns about either a loss or a refusal.
    const steps = [
      ["rows", "region,n\nWest,3", "West", 3, "---------", [], [], []],
      ["lost", "region\nWest", "West", null, "FBFFRRRR-", [], [], ["n"]],
      ["returns", "region,n\nWest,95", "West", 95, "----RRRR-", ["n"], [], []],
      ["renamed", "branch,n\nSouth,8", "South", 8, "---------", ["region"], [], []],
      ["alias", "region,n,extra,private_note\nEast,4,6,new", "East", 4, "----RRRR-", [], [], []],
      ["all replaced", "other\nNorth", null, null, "BBBBRRRR-", [], [], ["region", "n"]],
    ] as const;
    let revision = 1;
    for (const [step, body, region, n, states, shown, privateNames, gone] of steps) {
      const draft = async (person: "admin" | "analyst") => {
        const client = person === "admin" ? admin : sender;
        const { id } = await client.ok(routes.begin, {
          body: {
            fileName: "Freight.csv",
            size: body.length,
            target: { mode: "replace", id: table.id, revision },
          },
        });
        const params = { id };
        expect((await sendPart(person === "admin" ? 0 : 1, id, body, person))?.status).toBe(200);
        await client.ok(routes.finish, { params });
        const result = await client.ok(routes.preview, {
          params,
          body: { header: true, ...(step === "renamed" ? { columns: [{ name: "region" }] } : {}) },
        });
        const impact = result.impact;
        const names = [
          "All",
          "Named",
          "Nested",
          "Joined",
          "Star",
          "Named SQL",
          "On SQL",
          "Alias",
          "Count",
        ];
        expect
          .soft(impact.readers, step)
          .toMatchObject(
            person === "admin"
              ? { names: expect.arrayContaining(names) }
              : { names: [], others: 9 },
          );
        if (person === "admin") expect.soft(impact.possibleSql?.names).toContain("Computed");
        expect.soft(impact.links, step).toMatchObject({
          count: links.length + other,
          collisions: { count: step === "alias" ? 1 : step === "returns" ? 4 : 0 },
          columns: {
            shown,
            private: privateNames,
            gone,
            possible:
              step === "alias"
                ? ["extra", "private_note"]
                : step === "all replaced"
                  ? ["other"]
                  : [],
            possibleGone: step === "all replaced" ? ["extra", "private_note"] : [],
          },
        });
        for (const [letter, key] of [
          ["B", "broken"],
          ["F", "fewer"],
          ["R", "atRisk"],
        ] as const) {
          const affected = links.filter((_link, index) => states[index] === letter);
          expect.soft(impact.links?.[key], `${step} ${key}`).toEqual({
            count: affected.length,
            references: person === "admin" ? affected.map((l) => l.reference) : [],
          });
        }
        if (step === "lost") {
          const losses = impact.links?.losses ?? [];
          expect
            .soft(losses.map((l) => l.reference))
            .toEqual(
              person === "admin"
                ? links.filter((_link, i) => states[i] === "F").map((l) => l.reference)
                : [],
            );
          for (const entry of losses) expect.soft(entry.columns).toContain("n");
        }
        if (person === "analyst")
          expect.soft(JSON.stringify(impact)).not.toContain(links[0]?.reference ?? "");
        return { params, token: result.token };
      };
      const check = await draft("admin");
      await admin.ok(routes.discard, { params: check.params });
      const { params, token } = await draft("analyst");
      await sender.ok(routes.confirm, { params, body: { name, token } });
      await jobs();
      expect((await progress(params.id, 1, "analyst")).stage).toBe("done");
      revision++;
      for (const [index, link] of links.entries()) {
        const { publicationId } = await visitor.ok(visitorRoutes.page, {}, link.options);
        const actual = await answer(visitor, link, publicationId, publicationId);
        const values = region === null ? [] : n === null ? [[region]] : [[region], [n]];
        const unavailable =
          states[index] === "B" ||
          (index === 5 && n === null) ||
          (index === 6 && n === null) ||
          (index === 7 && step === "alias") ||
          (index === 4 && !region);
        const expected =
          index === 8
            ? [[1]]
            : index === 3
              ? [...values, ...values]
              : index === 7
                ? [...values, [7]]
                : values;
        expect
          .soft(typeof actual === "string" ? actual : actual.data, `${step} ${index}`)
          .toEqual(unavailable ? "This question cannot be shown." : expected);
      }
    }
    for (const link of links)
      await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
  }, 300_000);
  it("checks each publisher in either order in the list and file impact", async () => {
    const admin = c.client(0, "admin"),
      other = c.client(1, "emea");
    const userId = (await other.me()).user.id;
    await sharing(admin);
    const name = "Membership";
    const made = await prepare(2);
    expect((await made.confirm(0, name)).status).toBe(200);
    await jobs();
    const table = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    if (!table || !source) throw Error("Missing upload");
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name,
        collectionId: ROOT_COLLECTION_ID,
        query: {
          version: 1,
          type: "structured",
          datasourceId: source,
          source: { type: "table", schema: null, table: name },
          stages: [{}],
        },
      },
    });
    const target = { kind: "question" as const, id };
    for (const first of [true, false]) {
      await c.db
        .insert(memberships)
        .values({ groupId: ADMIN_GROUP_ID, userId, origin: "manual", createdAt: new Date() });
      const one = await makeLink(first ? other : admin, target);
      const two = await makeLink(first ? admin : other, target);
      const [suspended, live] = first ? [one, two] : [two, one];
      const check = async (state: "deactivated" | "demoted") => {
        const { links } = await admin.ok(publicLinkRoutes.list, { query: target });
        expect
          .soft(links.map((l) => [l.id, l.state]))
          .toEqual([two, one].map((l) => [l.id, l === suspended ? state : "works"]));
        const notice = await admin.ok(routes.manage, { params: { id: table.id } });
        expect.soft(notice?.impact.links).toMatchObject({ count: 1, references: [live.reference] });
      };
      await c.db.update(users).set({ active: false }).where(eq(users.id, userId));
      await check("deactivated");
      await c.db.update(users).set({ active: true }).where(eq(users.id, userId));
      await c.db
        .delete(memberships)
        .where(and(eq(memberships.userId, userId), eq(memberships.groupId, ADMIN_GROUP_ID)));
      await check("demoted");
      for (const link of [one, two])
        await admin.ok(publicLinkRoutes.stop, {
          params: { id: link.id },
          body: { linkRevision: 1 },
        });
    }
  }, 180_000);

  it("compares the sender and manager warnings with joined, calculated, filter and computed SQL values", async () => {
    const admin = c.client(0, "admin"),
      sender = c.client(1, "analyst");
    await sharing(admin);
    const name = "Schedules";
    for (const [title, body] of [
      [name, "id,region\n1,North"],
      ["Flights", "id,city\n1,Local"],
    ] as const) {
      const made = await prepare(1, null, "analyst", body);
      expect((await made.confirm(1, title)).status).toBe(200);
      await jobs();
    }
    const table = (await sender.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    const host = c.servers[0];
    if (!table || !source || !host) throw Error("Missing uploaded table");
    expect(table.canQuery).toBe(false);
    const guest = new TestClient(host.novi);
    const base: StructuredQuery = {
      version: 1,
      type: "structured",
      datasourceId: source,
      source: { type: "table", schema: null, table: name },
      stages: [{}],
    };
    const create = async (query: Query) =>
      (
        await admin.ok(questionRoutes.create, {
          body: { name: "Private itinerary", collectionId: ROOT_COLLECTION_ID, query },
        })
      ).id;
    const joined = (left: string): StructuredQuery => ({
      ...base,
      source: { type: "table", schema: null, table: left },
      stages: [
        {
          joins: [
            {
              source: base.source,
              alias: "routes",
              strategy: "left",
              on: call("=", [col("id"), col("id", { join: "routes" })]),
            },
          ],
        },
      ],
    });
    const calculated = await create({
      ...base,
      stages: [
        { fields: [col("id")], custom: [{ name: "label", expr: call("lower", [col("region")]) }] },
      ],
    });
    const ids = {
      joined: await create(joined("Flights")),
      self: await create(joined(name)),
      count: await create({
        ...base,
        stages: [{ aggregations: [{ name: "records", expr: call("count", [col("region")]) }] }],
      }),
      expression: await create({
        ...base,
        source: { type: "question", questionId: calculated },
        stages: [{ fields: [col("label")] }],
      }),
      renamed: await create({
        ...base,
        stages: [{ breakouts: [{ name: "destination", expr: col("region") }] }],
      }),
      filter: await create({ ...base, stages: [{ fields: [col("id")] }] }),
      sql: await create({
        version: 1,
        datasourceId: source,
        type: "native",
        language: "sql",
        text: "select region as destination from query_table('Sched'||'ules')",
        tags: [],
      }),
    };
    const boards = {
      filter: await boardWithChoices(admin, ids.filter),
      fixed: await boardWithChoices(admin, ids.filter, true),
    };
    let revision = 1;
    for (const kind of [
      "joined",
      "self",
      "expression",
      "count",
      "renamed",
      "filter",
      "fixed",
      "sql",
    ] as const) {
      const filter = kind === "filter" || kind === "fixed";
      const link = await makeLink(
        admin,
        filter ? { kind: "dashboard", id: boards[kind] } : { kind: "question", id: ids[kind] },
      );
      const { publicationId, cards } = await guest.ok(visitorRoutes.page, {}, link.options);
      const cardId = cards[0]?.id ?? "";
      const joined = kind === "joined" || kind === "self";
      const sql = kind === "sql";
      const calculated = kind === "count";
      const outputs =
        kind === "count"
          ? ["records"]
          : kind === "expression"
            ? ["label"]
            : kind === "renamed"
              ? ["destination"]
              : kind === "self"
                ? ["region", "routes__region"]
                : ["routes__region"];
      for (const [step, body, value] of [
        ["drop", "id\n1", null],
        ["return", "id,region\n1,York", "York"],
        ["reuse", "id,place\n1,Bath", "Bath"],
      ] as const) {
        const lost = step === "drop";
        const label = `${kind} ${step}`;
        for (const person of ["admin", "analyst"] as const) {
          const manager = person === "admin",
            client = manager ? admin : sender;
          const { id } = await client.ok(routes.begin, {
            body: {
              fileName: "Data.csv",
              size: body.length,
              target: { mode: "replace", id: table.id, revision },
            },
          });
          const params = { id };
          expect((await sendPart(manager ? 0 : 1, id, body, person))?.status).toBe(200);
          await client.ok(routes.finish, { params });
          const { impact, token } = await client.ok(routes.preview, {
            params,
            body: {
              header: true,
              ...(step === "reuse" ? { columns: [{}, { name: "region" }] } : {}),
            },
          });
          const links = impact.links;
          const show = !lost && !sql && !filter;
          expect.soft(links, label).toMatchObject({
            count: 1,
            references: manager ? [link.reference] : [],
            broken: { count: +(lost && !joined && !sql && !filter) },
            filters: { count: +(lost && filter) },
            fewer: { count: +(lost && joined) },
            uncertain: { count: +sql },
            atRisk: { count: +(sql && step !== "reuse") },
            columns: {
              shown: show && !calculated ? ["region"] : [],
              used: show && calculated ? ["region"] : [],
              choices: kind === "filter" && !lost ? ["region"] : [],
              possible: sql && !lost ? ["region"] : [],
              private: kind === "fixed" && step === "return" ? ["region"] : [],
              gone: lost && !sql && !filter ? ["region"] : [],
            },
          });
          if (manager && show)
            expect.soft(links?.exposures, label).toEqual([
              {
                reference: link.reference,
                field: "region",
                outputs,
                ...(calculated
                  ? { calculated: true, calculation: "Count of region", used: true }
                  : kind === "expression"
                    ? { calculated: true, calculation: "lowercase region" }
                    : {}),
              },
            ]);
          if (manager && lost && joined)
            expect
              .soft(links?.losses, label)
              .toEqual([{ reference: link.reference, columns: outputs }]);
          if (!manager) {
            expect
              .soft(JSON.stringify(impact), label)
              .not.toMatch(
                /routes__region|Private itinerary|destination|Private filter|L[0-9A-Z]{7}/,
              );
            expect.soft(links?.exposures ?? []).toEqual([]);
          }
          if (manager) await client.ok(routes.discard, { params });
          else await client.ok(routes.confirm, { params, body: { token, name } });
        }
        await jobs();
        revision++;
        const actual = await answer(guest, link, publicationId, cardId);
        if (filter) {
          expect.soft(actual, label).toMatchObject({ data: [[1]] });
          const choices = await guest.call(
            visitorRoutes.values,
            { body: { publicationId, filterId: "where", parameters: {} } },
            link.options,
          );
          if (kind === "fixed")
            expect.soft(choices.body, label).toMatchObject({ values: [{ value: "Preset" }] });
          else if (lost) expect.soft(choices.status).toBe(503);
          else expect.soft(choices.body, label).toMatchObject({ values: [{ value }] });
        } else if (lost && !joined)
          expect.soft(actual, label).toBe("This question cannot be shown.");
        else {
          if (typeof actual === "string") throw Error(`${label} ${actual}`);
          for (const output of sql ? ["destination"] : outputs) {
            const index = actual.columns.findIndex((c) => c.name === output);
            expect.soft(index >= 0, label).toBe(!lost);
            if (value)
              expect
                .soft(actual.data[index], label)
                .toEqual([
                  kind === "count" ? 1 : kind === "expression" ? value.toLowerCase() : value,
                ]);
          }
        }
      }
      await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
    }
  }, 300_000);
  it("does not promise privacy when one field returns before the question can answer again", async () => {
    const admin = c.client(0, "admin");
    await sharing(admin);
    const name = "Depots";
    const made = await prepare(1);
    expect((await made.confirm(0, name)).status).toBe(200);
    await jobs();
    const table = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    const host = c.servers[0];
    if (!table || !source || !host) throw Error("Missing upload");
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name,
        collectionId: ROOT_COLLECTION_ID,
        query: {
          version: 1,
          type: "structured",
          datasourceId: source,
          source: { type: "table", schema: null, table: name },
          stages: [{ fields: [col("region"), col("n")] }],
        },
      },
    });
    const link = await makeLink(admin, { kind: "question", id });
    const guest = new TestClient(host.novi);
    const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
    const visit = () => answer(guest, link, publicationId, publicationId);
    const replace = async (revision: number, body: string) => {
      const draft = await prepare(0, { id: table.id, revision, mode: "replace" }, "admin", body);
      expect((await draft.confirm(1, name)).status).toBe(200);
      await jobs();
      return draft.impact.links?.columns;
    };
    await replace(1, "other\nHere");
    expect(await visit()).toBe("This question cannot be shown.");
    const partial = await replace(2, "region,notes\nWest,Private");
    expect.soft(partial).toMatchObject({ possible: ["region"], private: ["notes"] });
    expect(await visit()).toBe("This question cannot be shown.");
    await replace(3, "region,n\nWest,9");
    expect(await visit()).toMatchObject({ data: [["West"], [9]] });
    await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
  }, 180_000);
  it("does not count a builder the visitor already refuses for an unapproved output as a loss", async () => {
    const admin = c.client(0, "admin");
    await sharing(admin);
    const made = await prepare(2);
    const name = "Narrow";
    expect((await made.confirm(0, name)).status).toBe(200);
    await jobs();
    const table = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    const host = c.servers[0];
    if (!table || !source || !host) throw Error("Missing upload");
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name,
        collectionId: ROOT_COLLECTION_ID,
        query: {
          type: "structured",
          version: 1,
          datasourceId: source,
          source: { type: "table", schema: null, table: name },
          stages: [{}],
        },
      },
    });
    const link = await makeLink(admin, { kind: "question", id });
    const address = eq(publicLinks.id, link.id);
    const [row] = await c.db.select({ copy: publicLinks.copy }).from(publicLinks).where(address);
    if (row?.copy.version !== 2) throw Error("Missing publication");
    // Model a stored projection narrower than the builder's expansion.
    row.copy.outputs[id] = ["n"];
    await c.db.update(publicLinks).set({ copy: row.copy }).where(address);
    const guest = new TestClient(host.novi);
    const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
    expect(await answer(guest, link, publicationId, publicationId)).toBe(
      "This question cannot be shown.",
    );
    const remove = await admin.ok(routes.manage, { params: { id: table.id } });
    expect(remove?.impact.links).toMatchObject({ broken: { count: 0 }, columns: { gone: [] } });
    await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
  }, 30000);
});
