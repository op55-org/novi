import {
  ADMIN_GROUP_ID,
  type AuditAction,
  activityRoutes,
  authRoutes,
  groupRoutes,
  type Json,
  newId,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEvents } from "../src/db/schema.ts";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";
import { createTestServer, makeGroup, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What was done, for administrators: newest first, in parts, by person and
 * by kind, with the names of what each event names as they are now, and a
 * deleted thing's as the event kept it.
 */

let counted: CountedDatabase;
let server: TestServer;
let admin: TestClient;
let adminId: string;
let bo: TestClient;
let boId: string;
let sales: string;

beforeAll(async () => {
  counted = await openCountedDatabase();
  server = await createTestServer({ database: counted.database });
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
  });
});

describe("filtered, among many events", () => {
  /** So many that a database finds a few by an index sooner than it reads them all. */
  const MANY = 12_000;
  /** Someone whose every event is older than all of the others. */
  const left = newId();
  const kinds: AuditAction[] = ["group.add-member", "token.revoke", "user.update"];
  let events: (typeof auditEvents.$inferInsert)[];

  beforeAll(async () => {
    const start = server.clock.now().getTime() - 400 * 24 * 60 * 60_000;
    const others = Array.from({ length: 40 }, () => newId());
    const event = (
      n: number,
      event: { actorId: string; action: AuditAction; entityType: string } & {
        entityId?: string;
        details?: Record<string, Json>;
      },
    ) => ({
      ...{ id: newId(), actorType: "user", entityId: newId(), details: {}, ...event },
      // Several at one time, which only their ids order.
      at: new Date(start + Math.floor(n / 3) * 1000),
    });
    const [other = ""] = others;
    events = [
      ...Array.from({ length: 60 }, (_, n) => {
        const action = kinds[Math.floor(n / 6) % 3] ?? "user.update";
        // Theirs in each of the ways an event is, in two of them at once, and in none.
        return [
          event(n, { actorId: left, action, entityType: "group" }),
          event(n, { actorId: other, action, entityType: "user", entityId: left }),
          event(n, { actorId: other, action, entityType: "group", details: { userId: left } }),
          event(n, { actorId: other, action, entityType: "token", details: { owner: left } }),
          event(n, { actorId: left, action, entityType: "group", details: { userId: left } }),
          event(n, { actorId: other, action, entityType: "group", entityId: left }),
        ][n % 6] as (typeof events)[number];
      }),
      ...Array.from({ length: MANY }, (_, n) =>
        event(100 + n, {
          actorId: others[n % others.length] ?? other,
          action: "question.create",
          entityType: "question",
        }),
      ),
    ];
    for (let from = 0; from < events.length; from += 1000) {
      await server.services.db.insert(auditEvents).values(events.slice(from, from + 1000));
    }
    await server.services.db.execute(sql`analyze audit_events`);
  });

  /** Every event of the filters, read in parts, by id. */
  async function read(filters: { person?: string; kind?: AuditAction }) {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const query = { ...filters, limit: 7, ...(cursor === undefined ? {} : { cursor }) };
      const part = await admin.ok(activityRoutes.list, { query });
      ids.push(...part.events.map((event) => event.id));
      cursor = part.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return ids;
  }

  it.each([undefined, ...kinds])(
    "finds what someone did and what was done to them: %s",
    async (kind) => {
      const theirs = events
        .filter(
          ({ actorId, entityType, entityId, details, action }) =>
            (kind === undefined || action === kind) &&
            (actorId === left ||
              (entityType === "user" && entityId === left) ||
              details?.userId === left ||
              details?.owner === left),
        )
        .sort((a, b) => b.at.getTime() - a.at.getTime() || (b.id < a.id ? -1 : 1));
      expect(theirs.length).toBeGreaterThan(14);
      expect(await read({ person: left, ...(kind === undefined ? {} : { kind }) })).toEqual(
        theirs.map((event) => event.id),
      );
    },
  );

  it.each([
    { filter: "someone with only old events", query: () => ({ person: left }) },
    { filter: "a kind with only old events", query: () => ({ kind: "token.revoke" as const }) },
    { filter: "a kind there is none of", query: () => ({ kind: "dashboard.delete" as const }) },
  ])("goes over few of the events for $filter", async ({ query }) => {
    const work = await counted.measure(() =>
      admin.ok(activityRoutes.list, { query: { ...query(), limit: 5 } }),
    );
    const list = work.queries.find(({ text }) => /from "audit_events"/.test(text));
    if (!list) throw new Error("It read no events.");
    expect(await counted.rowsGoneOver(list)).toBeLessThan(MANY / 20);
  });
});
