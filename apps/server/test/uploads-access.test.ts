import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadedFiles } from "@novi/connectors";
import {
  ADMIN_GROUP_ID,
  AGENT_SCOPES,
  newId,
  uploadRoutes as routes,
  routeUrl,
  type UploadedTable,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { canUpload, requireUpload } from "../src/access/uploads.ts";
import { accessTokens } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { loadUserSubject, type UserSubject } from "../src/identity/subject.ts";
import { makeToken, turnOnAgents } from "./support/agents.ts";
import { createTestServer, makeGroup, ORIGIN, type TestClient } from "./support/server.ts";

// Each action is tried with all subjects while the same valid request can
// still succeed. A visitor and all bearer credentials have no web session.
it("applies upload authority, draft privacy and management rules to every route", async () => {
  const folder = await mkdtemp(join(tmpdir(), "novi-upload-access-"));
  const server = await createTestServer({
    engines: [syncedEngine(uploadedFiles())],
    env: { NOVI_SYNC_DIR: folder },
  });
  try {
    const admin = await server.setupAdmin();
    const groupId = await makeGroup(admin, "Senders");
    const person = (name: string, groupIds: string[]) =>
      server.addUser(admin, { email: name + "@example.com", name, groupIds });
    const sender = await person("Sender", [groupId]),
      peer = await person("Peer", [groupId]),
      reader = await person("Reader", []);
    await turnOnAgents(admin);
    const empty = await makeToken(admin, []);
    // Token creation always includes content:read. Also exercise a credential
    // whose stored set of scopes is literally empty.
    await server.services.db
      .update(accessTokens)
      .set({ scopes: [] })
      .where(eq(accessTokens.id, empty.id));
    const full = await makeToken(admin, [...AGENT_SCOPES]);
    const tokens = [empty.secret, full.secret];
    const sessions = [reader, peer, admin, sender];
    type Verdict = [number, number, number, number];
    const privateDraft: Verdict = [403, 404, 404, 200];
    const permission: Verdict = [403, 403, 200, 403];
    const upload: Verdict = [403, 200, 200, 200];
    const exercised = new Set<keyof typeof routes>();
    async function check(key: keyof typeof routes, expected: Verdict, body?: unknown, id?: string) {
      exercised.add(key);
      const route = routes[key];
      const path = routeUrl(route.path, { id: id ?? "", part: "0" });
      async function request(client?: TestClient, token?: string) {
        const binary = typeof body === "string";
        const response = await server.app.request(path, {
          method: route.method,
          headers: {
            origin: ORIGIN,
            "x-novi-request": "1",
            cookie: client?.cookie ?? "",
            ...(token ? { authorization: "Bearer " + token } : {}),
            ...(binary
              ? {
                  "content-type": "application/octet-stream",
                  "content-length": String(body.length),
                }
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: binary ? body : JSON.stringify(body) }),
        });
        return { status: response.status, body: (await response.json()) as unknown };
      }
      for (const token of [undefined, ...tokens])
        expect((await request(undefined, token)).status, key).toBe(401);
      const answers = [];
      for (const [i, client] of sessions.entries()) {
        const result = await request(client);
        expect(result.status, `${key} for ${["reader", "peer", "admin", "sender"][i]}`).toBe(
          expected[i],
        );
        if (key === "discard" && id && client !== sender)
          expect((await sender.ok(routes.status, { params: { id } })).stage).toBe("sending");
        answers.push(result.body);
      }
      return answers;
    }
    await check("permissions", permission);
    expect(
      (
        await admin.call(routes.grant, {
          body: { revision: 0, groupId: ADMIN_GROUP_ID, allowed: false },
        })
      ).status,
    ).toBe(400);
    const permissions = await check("grant", permission, { groupId, revision: 0, allowed: true });
    expect(routes.grant.response.parse(permissions[2]).source).toBeTruthy();
    const options = await check("options", [200, 200, 200, 200]);
    expect(options.map((o) => routes.options.response.parse(o).allowed)).toEqual([
      false,
      true,
      true,
      true,
    ]);
    const text = "region,n\nNorth,3";
    const file = { fileName: "limits.csv", size: text.length };
    async function create() {
      const begin = await check("begin", upload, file);
      for (const i of [1, 2])
        await sessions[i]?.ok(routes.discard, {
          params: { id: routes.begin.response.parse(begin[i]).id },
        });
      const id = routes.begin.response.parse(begin[3]).id;
      await check("part", privateDraft, text, id);
      await check("finish", privateDraft, undefined, id);
      await check("status", privateDraft, undefined, id);
      await check("preview", privateDraft, {}, id);
      const preview = await check("preview", privateDraft, { columns: [{ name: "Area" }] }, id);
      const reading = routes.preview.response.parse(preview[3]);
      expect(reading.canQuery).toBe(false);
      await check("confirm", privateDraft, { name: "Branches", token: reading.token }, id);
      await server.services.jobs.runDue();
      return id;
    }
    const id = await create();
    const discarded = await sender.ok(routes.begin, { body: file });
    await check("discard", [403, 200, 200, 200], undefined, discarded.id);
    expect((await sender.call(routes.status, { params: { id: discarded.id } })).status).toBe(404);
    await sender.ok(routes.discard, { params: { id } });
    expect((await sender.ok(routes.status, { params: { id } })).stage).toBe("done");
    const lists = await check("mine", upload);
    expect(lists.slice(1).map((l) => routes.mine.response.parse(l).tables.length)).toEqual([
      0, 0, 1,
    ]);
    const table = routes.mine.response.parse(lists[3]).tables[0];
    if (!table) throw Error();
    const details = await check("manage", [200, 200, 200, 200], undefined, table.id);
    expect(details.slice(0, 2)).toEqual([null, null]);
    const info = routes.manage.response.parse(details[3]);
    if (!info) throw Error();
    expect(details[2]).toEqual(info);
    for (const mode of ["append", "replace"]) {
      const started = await check("begin", [403, 404, 200, 200], {
        ...file,
        target: { mode, id: table.id, revision: info.revision },
      });
      for (const i of [2, 3])
        await sessions[i]?.ok(routes.discard, {
          params: { id: routes.begin.response.parse(started[i]).id },
        });
    }
    // The first authorized write wins; the second still has the old revision.
    await check(
      "rename",
      [404, 404, 200, 409],
      { name: "Branches by area", revision: info.revision },
      table.id,
    );
    const updated = await sender.ok(routes.manage, { params: { id: table.id } });
    if (!updated) throw Error();
    await sender.ok(routes.rename, {
      params: { id: table.id },
      body: { name: "Branches", revision: updated.revision },
    });
    const remove = async (t: UploadedTable) => {
      await check("remove", [404, 404, 200, 429], { revision: t.revision, impact: t.impact }, t.id);
      await server.services.jobs.runDue();
      expect(await sender.ok(routes.manage, { params: { id: t.id } })).toBeNull();
    };
    const current = await sender.ok(routes.manage, { params: { id: table.id } });
    if (!current) throw Error();
    await remove(current);
    // Give the sender a fresh table so a busy publisher cannot mask a refusal.
    await create();
    const own = (await sender.ok(routes.mine, { query: {} })).tables[0];
    if (!own) throw Error("Missing sender's table");
    const params = { id: own.id };
    const account = await sender.ok(routes.manage, { params });
    if (!account) throw Error("Missing table details");
    await sender.ok(routes.remove, {
      params,
      body: { revision: account.revision, impact: account.impact },
    });
    await server.services.jobs.runDue();
    expect(await sender.ok(routes.manage, { params })).toBeNull();
    expect([...exercised].sort()).toEqual(Object.keys(routes).sort());
  } finally {
    await server.stop();
    await rm(folder, { recursive: true, force: true });
  }
}, 60000);

// The routes take a web session alone. The decision also meets a person
// narrowed to an agent or to a public link's visitor, each acting for them.
it("gives an agent and a public link no upload authority, whoever they act for", async () => {
  const folder = await mkdtemp(join(tmpdir(), "novi-upload-authority-"));
  const server = await createTestServer({
    engines: [syncedEngine(uploadedFiles())],
    env: { NOVI_SYNC_DIR: folder },
  });
  try {
    const admin = await server.setupAdmin();
    const groupId = await makeGroup(admin, "Senders");
    await admin.ok(routes.grant, { body: { groupId, revision: 0, allowed: true } });
    const subject = async (client: TestClient) => {
      const found = await loadUserSubject(server.services.db, (await client.me()).user.id, null);
      if (!found) throw new Error("Missing person");
      return found;
    };
    const add = (name: string, groupIds: string[]) =>
      server.addUser(admin, { email: name + "@example.com", name, groupIds });
    const administrator = await subject(admin);
    const sender = await subject(await add("Sender", [groupId]));
    const reader = await subject(await add("Reader", []));
    const agent = (person: UserSubject): UserSubject => ({
      ...person,
      invocation: {
        tokenId: newId(),
        client: { kind: "personal", id: newId(), name: null },
        scopes: new Set(AGENT_SCOPES),
        dataSourceIds: null,
        collectionIds: null,
        tool: null,
      },
    });
    const link = (person: UserSubject): UserSubject => ({
      ...person,
      link: {
        id: newId(),
        publicationId: newId(),
        lifetime: 1,
        sources: new Set(),
        tables: new Set(),
        nativeSources: new Set(),
      },
    });
    const cases: [string, UserSubject, boolean][] = [
      ["administrator", administrator, true],
      ["sender", sender, true],
      ["reader", reader, false],
      ["administrator's agent", agent(administrator), false],
      ["sender's agent", agent(sender), false],
      ["administrator's link", link(administrator), false],
      ["sender's link", link(sender), false],
    ];
    for (const [who, actor, allowed] of cases) {
      expect(await canUpload(server.services.db, actor), who).toBe(allowed);
      // Their own table is theirs to manage only where they may upload at all.
      expect(await canUpload(server.services.db, actor, actor.userId), who).toBe(allowed);
      const asked = requireUpload(server.services.db, actor);
      if (allowed) await expect(asked, who).resolves.toBeUndefined();
      else await expect(asked, who).rejects.toMatchObject({ code: "forbidden" });
    }
  } finally {
    await server.stop();
    await rm(folder, { recursive: true, force: true });
  }
});
