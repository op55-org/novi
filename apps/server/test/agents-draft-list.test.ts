import type { Client } from "@modelcontextprotocol/client";
import { call, col, type DraftSummary, draftRoutes, newId, questionRoutes } from "@novi/core";
import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DRAFT_LIFETIME_MS } from "../src/agents/drafts.ts";
import { auditEvents, drafts } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { buildSampleWorld, type Person, type SampleWorld } from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

/**
 * A person's drafts from agents, listed to them alone (an administrator
 * included lists only their own) and discarded by them alone: anyone else's
 * draft does not exist, in status, body, and log alike.
 *
 * | Who | What | Answer |
 * | --- | --- | --- |
 * | analyst | list | their own that may still be opened, newest first, in parts |
 * | admin, viewer | list | their own: none of the analyst's |
 * | analyst | discard their own | done; it no longer lists or opens |
 * | admin, viewer | discard the analyst's | not-found, as an id that never was; the draft stays |
 * | analyst | discard their own expired or saved one | not-found |
 */

let world: SampleWorld;
let agent: Client;
let analystId: string;
const DAY = 24 * 60 * 60_000;

beforeAll(async () => {
  world = await buildSampleWorld();
  await turnOnAgents(world.clients.admin);
  const token = await makeToken(world.clients.analyst, ["drafts:write", "content:publish"]);
  agent = await connect(world.server, token.secret);
  analystId = (await world.clients.analyst.me()).user.id;
});

afterAll(async () => {
  await agent?.close();
  await world?.stop();
});

const byStatus = () => ({
  ...world.table("orders"),
  stages: [
    {
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    },
  ],
});

/** Has the agent draft a question; answers the draft's id. */
async function draftQuestion(
  name: string,
  replaces?: { questionId: string; revision: number },
): Promise<string> {
  const result = await agent.callTool({
    name: "draft_question",
    arguments: { name, query: byStatus(), ...(replaces ? { replaces } : {}) },
  });
  if (result.isError) throw new Error(`draft_question refused: ${JSON.stringify(result.content)}`);
  return (structured(result) as { draft: { id: string } }).draft.id;
}

/** Every draft a person lists, part after part of `limit`. */
async function listAll(client: TestClient, limit?: number): Promise<DraftSummary[]> {
  const all: DraftSummary[] = [];
  let cursor: string | undefined;
  for (;;) {
    const part = await client.ok(draftRoutes.list, {
      query: { ...(limit ? { limit } : {}), ...(cursor ? { cursor } : {}) },
    });
    all.push(...part.drafts);
    if (part.nextCursor === null) return all;
    cursor = part.nextCursor;
  }
}

/** Removes every draft, so each test starts with none. */
async function clearDrafts(): Promise<void> {
  await world.server.services.db.delete(drafts);
}

describe("a person's drafts", () => {
  it("are listed to them newest first, a part at a time, with what each would replace", async () => {
    await clearDrafts();
    const question = await world.clients.analyst.ok(questionRoutes.get, {
      params: { id: world.ids.questions.byStatus },
    });
    const first = await draftQuestion("First");
    world.server.clock.advance(1_000);
    const second = await draftQuestion("Second", {
      questionId: question.id,
      revision: question.revision,
    });
    world.server.clock.advance(1_000);
    const third = await draftQuestion("Third");
    world.server.clock.advance(1_000);

    const listed = await listAll(world.clients.analyst, 2);
    expect(listed.map((draft) => draft.id)).toEqual([third, second, first]);
    const now = world.server.clock.now().getTime();
    expect(listed[1]).toEqual({
      id: second,
      kind: "question",
      name: "Second",
      replaces: { id: question.id, name: question.name },
      createdAt: new Date(now - 2_000).toISOString(),
      expiresAt: new Date(now - 2_000 + DRAFT_LIFETIME_MS).toISOString(),
    });
    expect(listed[0]?.replaces).toBeNull();
    // Opening one keeps it listed.
    await world.clients.analyst.ok(draftRoutes.get, { params: { id: first } });
    expect((await listAll(world.clients.analyst)).map((draft) => draft.id)).toContain(first);
  });

  it("are listed to nobody else, an administrator included", async () => {
    await clearDrafts();
    await draftQuestion("Mine alone");
    for (const person of ["admin", "viewer", "nobody"] as const satisfies readonly Person[]) {
      expect(await listAll(world.clients[person]), person).toEqual([]);
    }
    expect(await listAll(world.clients.analyst)).toHaveLength(1);
  });

  it("leave out those expired or saved, and name what is replaced only as the person may see it now", async () => {
    await clearDrafts();
    const now = world.server.clock.now();
    // A question in a place the analyst may not see: the administrator's own collection.
    const adminMe = await world.clients.admin.me();
    const hidden = await world.clients.admin.ok(questionRoutes.create, {
      body: {
        name: "Admin's own",
        collectionId: adminMe.user.personalCollectionId,
        query: byStatus(),
      },
    });
    const row = (fields: Partial<typeof drafts.$inferInsert>) => ({
      id: newId(),
      userId: analystId,
      kind: "question" as const,
      document: { version: 1, name: "Stored" },
      tool: "draft_question",
      createdAt: now,
      expiresAt: new Date(now.getTime() + DAY),
      ...fields,
    });
    const unseen = row({ replacesId: hidden.id, replacesRevision: hidden.revision });
    const gone = row({ replacesId: newId(), replacesRevision: 1 });
    const expired = row({ expiresAt: new Date(now.getTime() - 1) });
    const saved = row({ publishedAt: now });
    await world.server.services.db.insert(drafts).values([unseen, gone, expired, saved]);
    const listed = await listAll(world.clients.analyst);
    expect(listed.map((draft) => draft.id).sort()).toEqual([unseen.id, gone.id].sort());
    expect(listed.find((draft) => draft.id === unseen.id)?.replaces).toEqual({
      id: hidden.id,
      name: null,
    });
    expect(listed.find((draft) => draft.id === gone.id)?.replaces).toEqual({
      id: gone.replacesId,
      name: null,
    });
  });
});

describe("discarding a draft", () => {
  it("is done by its person, and it no longer lists or opens", async () => {
    await clearDrafts();
    const id = await draftQuestion("To discard");
    expect(await world.clients.analyst.ok(draftRoutes.discard, { params: { id } })).toEqual({
      ok: true,
    });
    expect(await listAll(world.clients.analyst)).toEqual([]);
    await world.clients.analyst.fails(draftRoutes.get, { params: { id } }, "not-found");
    await world.clients.analyst.fails(draftRoutes.discard, { params: { id } }, "not-found");
    // The agent is told it is gone.
    const result = await agent.callTool({
      name: "publish_draft",
      arguments: { draftId: id, change: "Late." },
    });
    expect((structured(result) as { error: { code: string } }).error.code).toBe("not-found");
  });

  it("answers anyone else as for a draft that never was, in status, body, and log, and leaves it", async () => {
    await clearDrafts();
    const id = await draftQuestion("Not theirs");
    const db = world.server.services.db;
    const events = async () => (await db.select({ n: count() }).from(auditEvents))[0]?.n ?? 0;
    for (const person of ["admin", "viewer", "nobody"] as const satisfies readonly Person[]) {
      const client = world.clients[person];
      const attempt = async (target: string) => {
        const lines = world.server.logs.lines.length;
        const before = await events();
        const answer = await client.call(draftRoutes.discard, { params: { id: target } });
        return {
          status: answer.status,
          body: answer.body,
          // What differs for any two requests: which, when, and how long it took.
          logged: world.server.logs.lines
            .slice(lines)
            .map(({ requestId: _, time: __, durationMs: ___, path, ...line }) => ({
              ...line,
              path: String(path).replace(target, ":id"),
            })),
          recorded: (await events()) - before,
        };
      };
      const theirs = await attempt(id);
      const never = await attempt(newId());
      expect(theirs.status, person).toBe(404);
      expect(theirs, person).toEqual(never);
    }
    const [left] = await db.select({ n: count() }).from(drafts).where(eq(drafts.id, id));
    expect(left?.n).toBe(1);
  });

  it("is refused for the person's own once it expired or was saved", async () => {
    await clearDrafts();
    const now = world.server.clock.now();
    const base = {
      userId: analystId,
      kind: "question" as const,
      document: { version: 1, name: "Stored" },
      tool: "draft_question",
      createdAt: now,
    };
    const expired = { ...base, id: newId(), expiresAt: new Date(now.getTime() - 1) };
    const saved = {
      ...base,
      id: newId(),
      expiresAt: new Date(now.getTime() + DAY),
      publishedAt: now,
    };
    await world.server.services.db.insert(drafts).values([expired, saved]);
    for (const draft of [expired, saved]) {
      await world.clients.analyst.fails(
        draftRoutes.discard,
        { params: { id: draft.id } },
        "not-found",
      );
    }
    const [left] = await world.server.services.db.select({ n: count() }).from(drafts);
    expect(left?.n).toBe(2);
  });
});
