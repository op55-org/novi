import type { Client } from "@modelcontextprotocol/client";
import {
  call,
  col,
  dashboardRoutes,
  draftRoutes,
  newId,
  type Question,
  questionRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAX_DRAFTS_WAITING } from "../src/agents/drafts.ts";
import { drafts, questions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { documentOf } from "./support/dashboards.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";

/**
 * A draft is done once a save finishes it, whoever saved it: its agent's
 * publish, or its person's save on the page the draft opened on, which
 * names the draft (`draftId`). A done draft is listed no more, opens no
 * more, counts toward no bound, and publishing it answers with what was
 * saved. A save naming any other draft is saved alike and changes nothing.
 *
 * | Saved through the page | With the id of | Answer |
 * | --- | --- | --- |
 * | a new question | the person's question draft | saved; the draft is done |
 * | changes to a question | the person's draft of those changes | saved; the draft is done |
 * | a dashboard made from a draft | the person's dashboard draft | saved; the draft is done |
 * | changes to a question | someone else's draft, an expired one, one of a dashboard, none that was | saved alike; every draft as it was |
 * | changes to a question | the person's draft another save finished as another question | refused as a conflict that says so; nothing saved |
 * | a new question again | the person's draft it finished itself | saved, as a retry is |
 *
 * That a new thing's draft is saved once when its agent publishes it at
 * the same time is held on PostgreSQL in `agents-draft-once.test.ts`.
 */

let world: SampleWorld;
let analyst: Client;
let admin: Client;
let analystId: string;
let collectionId: string;

beforeAll(async () => {
  world = await buildSampleWorld();
  await turnOnAgents(world.clients.admin);
  analyst = await connect(
    world.server,
    (await makeToken(world.clients.analyst, ["drafts:write", "content:publish"])).secret,
  );
  admin = await connect(
    world.server,
    (await makeToken(world.clients.admin, ["drafts:write"])).secret,
  );
  const me = await world.clients.analyst.me();
  analystId = me.user.id;
  collectionId = me.user.personalCollectionId;
});

afterAll(async () => {
  await analyst?.close();
  await admin?.close();
  await world?.stop();
});

beforeEach(async () => {
  await world.server.services.db.delete(drafts);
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

async function callOk(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} refused: ${JSON.stringify(result.content)}`);
  return structured(result);
}

/** Has an agent draft a question; answers the draft's id. */
async function draftQuestion(
  agent: Client,
  name: string,
  replaces?: { questionId: string; revision: number },
): Promise<string> {
  const answer = await callOk(agent, "draft_question", {
    name,
    query: byStatus(),
    ...(replaces ? { replaces } : {}),
  });
  return (answer as { draft: { id: string } }).draft.id;
}

/** Has the analyst's agent draft a new dashboard of one heading; answers the draft's id. */
async function draftDashboard(name: string): Promise<string> {
  const answer = await callOk(analyst, "draft_dashboard", {
    name,
    cards: [{ id: newId(), tabId: null, kind: "heading", text: name, x: 0, y: 0, w: 12, h: 1 }],
  });
  return (answer as { draft: { id: string } }).draft.id;
}

/** A question of the analyst's own, to change. */
async function ownQuestion(name: string): Promise<Question> {
  return world.clients.analyst.ok(questionRoutes.create, {
    body: { name, collectionId, query: byStatus() },
  });
}

/** What the analyst sees of a draft: listed, and whether it opens. */
async function seen(id: string) {
  const listed = (await world.clients.analyst.ok(draftRoutes.list, {})).drafts.some(
    (draft) => draft.id === id,
  );
  const opened = await world.clients.analyst.call(draftRoutes.get, { params: { id } });
  return { listed, opens: opened.status === 200 };
}

/** What publishing a draft again answers: what was saved. */
async function published(id: string) {
  const answer = await callOk(analyst, "publish_draft", { draftId: id, change: "Again." });
  return answer.published as { kind: string; id: string; revision: number };
}

describe("a draft saved through the page", () => {
  it("as a new question, is done: listed no more, opened no more, and publishing answers that question", async () => {
    const id = await draftQuestion(analyst, "Statuses, drafted");
    await world.clients.analyst.ok(draftRoutes.get, { params: { id } });
    expect(await seen(id)).toEqual({ listed: true, opens: true });
    const saved = await world.clients.analyst.ok(questionRoutes.create, {
      body: { name: "Statuses, saved", collectionId, query: byStatus(), draftId: id },
    });
    expect(await seen(id)).toEqual({ listed: false, opens: false });
    expect(await published(id)).toMatchObject({ kind: "question", id: saved.id, revision: 1 });
    // Publishing it saved nothing more.
    const named = await world.server.services.db
      .select({ id: questions.id })
      .from(questions)
      .where(eq(questions.name, "Statuses, drafted"));
    expect(named).toEqual([]);
  });

  it("as changes to a question, is done, with the revision the page wrote", async () => {
    const question = await ownQuestion("Mine to change");
    const id = await draftQuestion(analyst, "Mine, changed", {
      questionId: question.id,
      revision: question.revision,
    });
    const changed = await world.clients.analyst.ok(questionRoutes.update, {
      params: { id: question.id },
      body: { revision: question.revision, name: "Mine, changed", draftId: id },
    });
    expect(await seen(id)).toEqual({ listed: false, opens: false });
    expect(await published(id)).toMatchObject({
      kind: "question",
      id: question.id,
      revision: changed.revision,
    });
  });

  it("as a dashboard made on the page from it, is done when the dashboard is saved", async () => {
    const id = await draftDashboard("Drafted board");
    const made = await world.clients.analyst.ok(dashboardRoutes.create, {
      body: { name: "Drafted board", collectionId },
    });
    // Making the dashboard is not saving the draft.
    expect(await seen(id)).toEqual({ listed: true, opens: true });
    // The save's body is held to its schema as before: a key it does not know is refused.
    await world.clients.analyst.fails(
      dashboardRoutes.save,
      { params: { id: made.id }, body: { ...documentOf(made), draftid: id } as never },
      "invalid-request",
    );
    const saved = await world.clients.analyst.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: { ...documentOf(made), draftId: id },
    });
    expect(await seen(id)).toEqual({ listed: false, opens: false });
    expect(await published(id)).toMatchObject({
      kind: "dashboard",
      id: made.id,
      revision: saved.revision,
    });
  });

  it("counts toward no bound of drafts waiting, opened or not", async () => {
    const now = world.server.clock.now();
    await world.server.services.db.insert(drafts).values(
      Array.from({ length: MAX_DRAFTS_WAITING - 1 }, () => ({
        id: newId(),
        userId: analystId,
        kind: "question" as const,
        document: { version: 1 },
        tool: "draft_question",
        createdAt: now,
        expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
      })),
    );
    const last = await draftQuestion(analyst, "The hundredth");
    const refused = await analyst.callTool({
      name: "draft_question",
      arguments: { name: "One more", query: byStatus() },
    });
    expect(refused.isError).toBe(true);
    expect((structured(refused) as { error: { code: string } }).error.code).toBe("conflict");
    // Saved through the page without being opened there first: it no longer counts.
    await world.clients.analyst.ok(questionRoutes.create, {
      body: { name: "The hundredth, saved", collectionId, query: byStatus(), draftId: last },
    });
    await draftQuestion(analyst, "One more");
  });

  it("and published by its agent at once: one save finishes it, and the other saves nothing", async () => {
    const id = await draftQuestion(analyst, "Raced");
    const [page, agent] = await Promise.all([
      world.clients.analyst.call(questionRoutes.create, {
        body: { name: "Raced, on the page", collectionId, query: byStatus(), draftId: id },
      }),
      published(id),
    ]);
    const [row] = await world.server.services.db.select().from(drafts).where(eq(drafts.id, id));
    expect(agent.id).toBe(row?.publishedId);
    const named = async (name: string) =>
      (
        await world.server.services.db
          .select({ id: questions.id })
          .from(questions)
          .where(eq(questions.name, name))
      ).map((question) => question.id);
    if (page.status === 200) {
      // The page's save finished it: the agent's was undone.
      expect(await named("Raced")).toEqual([]);
      expect(await named("Raced, on the page")).toEqual([agent.id]);
    } else {
      expect(page).toMatchObject({
        status: 409,
        body: { error: { details: { draftSaved: true } } },
      });
      expect(await named("Raced, on the page")).toEqual([]);
      expect(await named("Raced")).toEqual([agent.id]);
    }
  });
});

describe("a save through the page naming a draft it does not finish", () => {
  it("is saved alike, and leaves every draft as it was", async () => {
    const question = await ownQuestion("Changed again and again");
    const now = world.server.clock.now();
    const someoneElses = await draftQuestion(admin, "The administrator's");
    const expired = newId();
    await world.server.services.db.insert(drafts).values({
      id: expired,
      userId: analystId,
      kind: "question",
      document: { version: 1 },
      tool: "draft_question",
      createdAt: new Date(now.getTime() - 2_000),
      expiresAt: new Date(now.getTime() - 1_000),
    });
    const ofADashboard = await draftDashboard("Not a question");
    const rows = async () =>
      (await world.server.services.db.select().from(drafts)).sort((a, b) =>
        a.id.localeCompare(b.id),
      );
    const before = await rows();

    let revision = question.revision;
    const stale = (draftId?: string) =>
      world.clients.analyst.call(questionRoutes.update, {
        params: { id: question.id },
        body: {
          revision: question.revision + 100,
          description: "Stale",
          ...(draftId ? { draftId } : {}),
        },
      });
    const ordinary = await stale();
    expect(ordinary.status).toBe(409);
    for (const draftId of [someoneElses, expired, ofADashboard, newId()]) {
      const refused = await stale(draftId);
      expect(refused.status).toBe(ordinary.status);
      expect(refused.body).toEqual(ordinary.body);
      const changed = await world.clients.analyst.ok(questionRoutes.update, {
        params: { id: question.id },
        body: { revision, description: `Saved naming ${draftId}`, draftId },
      });
      expect(changed.revision, draftId).toBe(revision + 1);
      revision = changed.revision;
    }
    expect(await rows()).toEqual(before);
    expect(
      (await world.clients.admin.ok(draftRoutes.list, {})).drafts.map((draft) => draft.id),
    ).toEqual([someoneElses]);
  });
});

describe("a save through the page naming the person's draft another save finished", () => {
  it("as another thing: refused, saying so and naming it, and saves nothing; the save that finished it, again: taken", async () => {
    const question = await ownQuestion("Not what the draft was saved as");
    const done = await draftQuestion(analyst, "Done already");
    const first = await world.clients.analyst.ok(questionRoutes.create, {
      body: { name: "Done already, saved", collectionId, query: byStatus(), draftId: done },
    });
    const refused = await world.clients.analyst.call(questionRoutes.update, {
      params: { id: question.id },
      body: { revision: question.revision, description: "Changed", draftId: done },
    });
    expect(refused).toMatchObject({
      status: 409,
      body: {
        error: {
          code: "conflict",
          message: "This draft was saved already, as another question, so nothing was saved now.",
          details: { draftSaved: true, savedAs: { kind: "question", id: first.id } },
        },
      },
    });
    const unchanged = await world.clients.analyst.ok(questionRoutes.get, {
      params: { id: question.id },
    });
    expect(unchanged).toMatchObject({ revision: question.revision, description: null });
    // The question it was saved as, saved again naming it: a retry, taken.
    const again = await world.clients.analyst.ok(questionRoutes.update, {
      params: { id: first.id },
      body: { revision: first.revision, description: "Again", draftId: done },
    });
    expect(again.revision).toBe(first.revision + 1);
    expect(await published(done)).toMatchObject({ id: first.id, revision: 1 });
  });

  it("as another thing it may no longer see: refused alike, without naming it", async () => {
    const done = await draftQuestion(analyst, "Saved where it cannot be seen");
    const first = await world.clients.analyst.ok(questionRoutes.create, {
      body: { name: "Saved, then hidden", collectionId, query: byStatus(), draftId: done },
    });
    // Moved where the analyst may not see it: the administrator's own items.
    const hidden = (await world.clients.admin.me()).user.personalCollectionId;
    await world.server.services.db
      .update(questions)
      .set({ collectionId: hidden })
      .where(eq(questions.id, first.id));
    const elsewhere = await world.clients.analyst.call(questionRoutes.create, {
      body: { name: "Again", collectionId, query: byStatus(), draftId: done },
    });
    expect(elsewhere).toMatchObject({
      status: 409,
      body: { error: { code: "conflict", details: { draftSaved: true } } },
    });
    expect(JSON.stringify(elsewhere.body)).not.toContain(first.id);
  });
});
