import {
  ADMIN_GROUP_ID,
  activityRoutes,
  authRoutes,
  groupRoutes,
  newId,
  userRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEvents } from "../src/db/schema.ts";
import { createTestServer, makeGroup, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What was done, for administrators: newest first, in parts, by person and
 * by kind, with the names of what each event names as they are now, and a
 * deleted thing's as the event kept it.
 */

let server: TestServer;
let admin: TestClient;
let adminId: string;
let bo: TestClient;
let boId: string;
let sales: string;

beforeAll(async () => {
  server = await createTestServer();
  admin = await server.setupAdmin();
  adminId = (await admin.me()).user.id;
  bo = await server.addUser(admin, { email: "bo@example.com", name: "Bo" });
  boId = (await bo.me()).user.id;
  sales = await makeGroup(admin, "Sales");
  await admin.ok(groupRoutes.addMember, { params: { id: sales, userId: boId } });
  const gone = await makeGroup(admin, "Short-lived");
  await admin.ok(groupRoutes.delete, { params: { id: gone } });
  await server
    .client()
    .call(authRoutes.signIn, { body: { email: "bo@example.com", password: "not it" } });
});
afterAll(() => server.stop());

describe("who may read it", () => {
  it.each([
    { who: "an administrator", as: () => admin, answer: 200 },
    { who: "someone who is not one", as: () => bo, answer: 403 },
    { who: "someone signed out", as: () => server.client(), answer: 401 },
  ])("$who: $answer", async ({ as, answer }) => {
    expect((await as().call(activityRoutes.list, { query: {} })).status).toBe(answer);
  });
});

describe("what it says", () => {
  it("is newest first, with the names of who did what to whom", async () => {
    const { events } = await admin.ok(activityRoutes.list, { query: {} });
    const times = events.map((event) => Date.parse(event.at));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    const added = events.find((event) => event.action === "group.add-member");
    expect(added).toMatchObject({
      actor: { id: adminId, name: "Ada Admin" },
      entityType: "group",
      entity: { id: sales, name: "Sales" },
      person: { id: boId, name: "Bo" },
    });
    // A deleted group keeps the name the event recorded.
    const deleted = events.find((event) => event.action === "group.delete");
    expect(deleted?.entity?.name).toBe("Short-lived");
    // Setting Novi up is the first administrator's doing.
    const setup = events.find((event) => event.action === "instance.setup");
    expect(setup?.actor).toMatchObject({ id: adminId });
  });

  it("names an agent's tool by its title with its name, and one no longer registered by its name", async () => {
    const at = server.clock.now();
    const call = (tool: string) => ({
      id: newId(at.getTime()),
      at,
      actorType: "user",
      actorId: boId,
      action: "agent.call",
      entityType: "tool",
      entityId: null,
      details: { outcome: "ok" },
      agentTokenId: newId(at.getTime()),
      agentClient: "Desk agent",
      agentTool: tool,
    });
    await server.services.db.insert(auditEvents).values([call("draft_question"), call("retired")]);
    const { events } = await admin.ok(activityRoutes.list, {
      query: { kind: "agent.call", limit: 10 },
    });
    const agents = events.map((event) => event.agent);
    expect(agents).toHaveLength(2);
    expect(agents).toEqual(
      expect.arrayContaining([
        { client: "Desk agent", tool: "retired", toolTitle: null },
        { client: "Desk agent", tool: "draft_question", toolTitle: "Draft a question" },
      ]),
    );
  });

  it("comes in parts that neither repeat nor skip", async () => {
    const whole = await admin.ok(activityRoutes.list, { query: { limit: 100 } });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const part = await admin.ok(activityRoutes.list, {
        query: { limit: 2, ...(cursor === undefined ? {} : { cursor }) },
      });
      seen.push(...part.events.map((event) => event.id));
      cursor = part.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(seen).toEqual(whole.events.map((event) => event.id));
    expect(seen.length).toBeGreaterThan(4);
  });

  it("is filtered by person and by kind", async () => {
    const aboutBo = await admin.ok(activityRoutes.list, { query: { person: boId } });
    expect(aboutBo.events.length).toBeGreaterThan(0);
    for (const event of aboutBo.events) {
      expect([event.actor?.id, event.entity?.id, event.person?.id]).toContain(boId);
    }
    expect(aboutBo.events.map((event) => event.action)).toContain("group.add-member");

    const limited = await admin.ok(activityRoutes.list, {
      query: { kind: "user.sign-in-limited" },
    });
    expect(limited.events).toEqual([]);
    const invites = await admin.ok(activityRoutes.list, { query: { kind: "user.invite" } });
    expect(invites.events.map((event) => [event.action, event.entity?.name])).toEqual([
      ["user.invite", "Bo"],
    ]);
    // A kind the server does not write is refused, not answered with nothing.
    const unknown = await admin.call(activityRoutes.list, {
      query: { kind: "user.nothing" as "user.invite" },
    });
    expect(unknown.status).toBe(400);
  });

  it("goes on only from a part it gave the same administrator", async () => {
    const other = await server.addUser(admin, {
      email: "cy@example.com",
      name: "Cy",
      groupIds: [ADMIN_GROUP_ID],
    });
    const part = await admin.ok(activityRoutes.list, { query: { limit: 1 } });
    expect(part.nextCursor).not.toBeNull();
    const elsewhere = await other.call(activityRoutes.list, {
      query: { limit: 1, cursor: part.nextCursor ?? "" },
    });
    expect(elsewhere.status).toBe(400);
    await admin.ok(userRoutes.get, { params: { id: boId } });
  });
});
