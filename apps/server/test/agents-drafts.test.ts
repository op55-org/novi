import type { Client } from "@modelcontextprotocol/client";
import {
  AUTO_VISUALIZATION,
  call,
  col,
  dashboardRoutes,
  draftRoutes,
  newId,
  questionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pruneDrafts, readDraft } from "../src/agents/drafts.ts";
import { agentUsage, drafts, revisions } from "../src/db/schema.ts";
import { loadUserSubject, type UserSubject } from "../src/identity/subject.ts";
import {
  changeAgentSettings,
  connect,
  makeToken,
  structured,
  turnOnAgents,
} from "./support/agents.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";
import { ORIGIN } from "./support/server.ts";

/**
 * Drafts: saved for their person alone, opened by their link as unsaved
 * changes, published only by the token that made them, once, at the
 * revision they were made from, with the change's description recorded.
 */

let world: SampleWorld;
let analyst: Client;
let analystToken: { secret: string; id: string };
let analystSubject: UserSubject;

beforeAll(async () => {
  world = await buildSampleWorld();
  await turnOnAgents(world.clients.admin);
  analystToken = await makeToken(world.clients.analyst, ["drafts:write", "content:publish"]);
  analyst = await connect(world.server, analystToken.secret);
  const analystId = (await world.clients.analyst.me()).user.id;
  const subject = await loadUserSubject(world.server.services.db, analystId, null);
  if (!subject) throw new Error("The analyst cannot be loaded.");
  analystSubject = subject;
});

afterAll(async () => {
  await analyst?.close();
  await world?.stop();
});

const byCountry = () => ({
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

async function callRefused(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, `${name} should be refused`).toBe(true);
  return structured(result) as { error: { code: string; message: string } };
}

type DraftAnswer = { draft: { id: string; link: string } };

describe("a question drafted and published", () => {
  it("is saved for its person alone and opens by its link", async () => {
    const answer = (await callOk(analyst, "draft_question", {
      name: "Orders by status",
      query: byCountry(),
    })) as DraftAnswer & { data: { columns: { name: string }[] } };
    expect(answer.draft.link).toBe(`${ORIGIN}/drafts/${answer.draft.id}`);
    expect(answer.data.columns.map((column) => column.name)).toEqual(["status", "count"]);

    const draft = await world.clients.analyst.ok(draftRoutes.get, {
      params: { id: answer.draft.id },
    });
    expect(draft).toMatchObject({ kind: "question", name: "Orders by status", replaces: null });

    // Nobody else's, not even an administrator's.
    await world.clients.admin.fails(
      draftRoutes.get,
      { params: { id: answer.draft.id } },
      "not-found",
    );
  });

  it("keeps a measure’s own axis through the tools and names the choices on refusal", async () => {
    const input = {
      name: "Orders and totals by status",
      query: {
        ...world.table("orders"),
        stages: [
          {
            breakouts: [{ name: "status", expr: col("status") }],
            aggregations: [
              { name: "count", expr: call("count", []) },
              { name: "total", expr: call("sum", [col("total")]) },
            ],
          },
        ],
      },
    };
    const chart = (axis: string) => ({
      type: "combo",
      settings: { seriesSettings: { count: { axis } } },
    });
    const drafted = (await callOk(analyst, "draft_question", {
      ...input,
      visualization: chart("own"),
    })) as DraftAnswer;
    const { published } = (await callOk(analyst, "publish_draft", {
      draftId: drafted.draft.id,
      change: "Shows the count on its own axis.",
    })) as { published: { id: string } };
    const read = () => callOk(analyst, "read_question", { questionId: published.id });
    expect(await read()).toMatchObject({
      data: { question: { visualization: "combo", drawing: null } },
    });
    await changeAgentSettings(world.clients.admin, { results: "rows" });
    try {
      expect(await read()).toMatchObject({
        data: { question: { visualization: "combo", drawing: chart("own") } },
      });
    } finally {
      await changeAgentSettings(world.clients.admin, { results: "metadata" });
    }
    expect(
      await callRefused(analyst, "draft_question", {
        ...input,
        visualization: chart("fourth"),
      }),
    ).toMatchObject({
      error: { code: "invalid-request" },
      data: {
        problems: [
          {
            path: "visualization.settings.seriesSettings.count.axis",
            message: expect.stringContaining("left, right, or own"),
          },
        ],
      },
    });
  });

  it("publishes once, however often it is called, and records the change", async () => {
    const drafted = (await callOk(analyst, "draft_question", {
      name: "Status counts",
      query: byCountry(),
    })) as DraftAnswer;
    const args = { draftId: drafted.draft.id, change: "Adds status counts." };
    const [first, second] = await Promise.all([
      callOk(analyst, "publish_draft", args),
      callOk(analyst, "publish_draft", args),
    ]);
    expect(first.published).toEqual(second.published);
    const published = first.published as { id: string; revision: number };
    const again = await callOk(analyst, "publish_draft", args);
    expect(again.published).toEqual(first.published);
    expect(again.note).toMatch(/already/);

    const question = await world.clients.analyst.ok(questionRoutes.get, {
      params: { id: published.id },
    });
    expect(question).toMatchObject({ name: "Status counts", revision: 1 });
    const [row] = await world.server.services.db
      .select()
      .from(revisions)
      .where(and(eq(revisions.entityType, "question"), eq(revisions.entityId, published.id)));
    expect(row).toMatchObject({ note: "Adds status counts.", agentTokenId: analystToken.id });

    // Published, it no longer opens as a draft.
    await world.clients.analyst.fails(
      draftRoutes.get,
      { params: { id: drafted.draft.id } },
      "not-found",
    );
  });

  it("replaces a question only at the revision it was drafted from", async () => {
    // Shared is not the analyst's own: a token limited to it may publish there.
    const token = await makeToken(world.clients.analyst, ["drafts:write", "content:publish"], {
      collectionIds: [world.ids.shared],
    });
    const agent = await connect(world.server, token.secret);
    const id = world.ids.questions.byStatus;
    const read = (await callOk(agent, "read_question", { questionId: id })) as {
      data: { question: { revision: number } };
    };
    const revision = read.data.question.revision;
    const drafted = (await callOk(agent, "draft_question", {
      name: "Orders by status, drafted",
      query: byCountry(),
      replaces: { questionId: id, revision },
    })) as DraftAnswer;

    // Someone changes it meanwhile.
    await world.clients.analyst.ok(questionRoutes.update, {
      params: { id },
      body: { revision, name: "Orders by status, renamed" },
    });
    const missing = await callRefused(agent, "publish_draft", {
      draftId: drafted.draft.id,
      change: "Renames it.",
    });
    expect(missing.error.code).toBe("invalid-request");
    const stale = await callRefused(agent, "publish_draft", {
      draftId: drafted.draft.id,
      revision,
      change: "Renames it.",
    });
    expect(stale.error.code).toBe("conflict");
    const now = await world.clients.analyst.ok(questionRoutes.get, { params: { id } });
    expect(now.name).toBe("Orders by status, renamed");

    // Drafted again from what is there now, it publishes.
    const fresh = (await callOk(agent, "draft_question", {
      name: "Orders by status, drafted",
      query: byCountry(),
      replaces: { questionId: id, revision: now.revision },
    })) as DraftAnswer;
    const done = await callOk(agent, "publish_draft", {
      draftId: fresh.draft.id,
      revision: now.revision,
      change: "Counts by status.",
    });
    expect(done.published).toMatchObject({ id, revision: now.revision + 1 });
    await agent.close();
  });

  it("publishes only into the person's own collection, or where its token is limited to", async () => {
    // The analyst may edit Shared, but this token is not limited to it.
    const id = world.ids.questions.plainOrders;
    const read = (await callOk(analyst, "read_question", { questionId: id })) as {
      data: { question: { revision: number } };
    };
    const replacing = (await callOk(analyst, "draft_question", {
      name: "Orders, changed",
      query: byCountry(),
      replaces: { questionId: id, revision: read.data.question.revision },
    })) as DraftAnswer;
    const refused = await callRefused(analyst, "publish_draft", {
      draftId: replacing.draft.id,
      revision: read.data.question.revision,
      change: "Changes it.",
    });
    expect(refused.error).toMatchObject({ code: "forbidden" });
    expect(refused.error.message).toMatch(/own collection/);
    const elsewhere = (await callOk(analyst, "draft_question", {
      name: "New in Shared",
      query: byCountry(),
      collectionId: world.ids.shared,
    })) as DraftAnswer;
    for (const args of [
      { draftId: elsewhere.draft.id, change: "Adds it." },
      { draftId: elsewhere.draft.id, change: "Adds it.", collectionId: ROOT_COLLECTION_ID },
    ]) {
      expect((await callRefused(analyst, "publish_draft", args)).error.code).toBe("forbidden");
    }
    // Nothing was saved; the person can still open the draft and save it themselves.
    expect((await world.clients.analyst.ok(questionRoutes.get, { params: { id } })).revision).toBe(
      read.data.question.revision,
    );
    await world.clients.analyst.ok(draftRoutes.get, { params: { id: elsewhere.draft.id } });
  });

  it("is published only by the token that made it", async () => {
    const drafted = (await callOk(analyst, "draft_question", {
      name: "Another",
      query: byCountry(),
    })) as DraftAnswer;
    const other = await makeToken(world.clients.analyst, ["drafts:write", "content:publish"]);
    const client = await connect(world.server, other.secret);
    const refused = await callRefused(client, "publish_draft", {
      draftId: drafted.draft.id,
      change: "Tries.",
    });
    expect(refused.error.code).toBe("not-found");
    await client.close();
  });

  it("is not published with a name the app does not save, kept from before the rule on names", async () => {
    const drafted = (await callOk(analyst, "draft_question", {
      name: "Kept from before",
      query: byCountry(),
    })) as DraftAnswer;
    const [row] = await world.server.services.db
      .select()
      .from(drafts)
      .where(eq(drafts.id, drafted.draft.id));
    // A name with a right-to-left override, as a draft saved before the rule could hold.
    await world.server.services.db
      .update(drafts)
      .set({ document: { ...(row?.document as object), name: "Kept \u202Efrom before" } })
      .where(eq(drafts.id, drafted.draft.id));
    const refused = await callRefused(analyst, "publish_draft", {
      draftId: drafted.draft.id,
      change: "Publishes.",
    });
    expect(refused.error.code).toBe("invalid-request");
    expect(JSON.stringify(refused)).toMatch(/right-to-left override/);
  });

  it("is removed when nobody opened it for 30 days, and kept 30 days from each opening", async () => {
    const DAY = 24 * 60 * 60_000;
    // A token that outlives the draft, to be told it is gone.
    const lasting = await connect(
      world.server,
      (
        await makeToken(world.clients.analyst, ["drafts:write", "content:publish"], {
          expiresInDays: 90,
        })
      ).secret,
    );
    const drafted = (await callOk(lasting, "draft_question", {
      name: "Short-lived",
      query: byCountry(),
    })) as DraftAnswer & { draft: { expiresAt: string } };
    const opened = (await callOk(lasting, "draft_question", {
      name: "Opened",
      query: byCountry(),
    })) as DraftAnswer & { draft: { expiresAt: string } };
    const made = world.server.clock.now().getTime();
    expect(Date.parse(drafted.draft.expiresAt)).toBe(made + 30 * DAY);
    let moved = 0;
    const advance = (ms: number) => {
      world.server.clock.advance(ms);
      moved += ms;
    };
    try {
      // Opened on its 29th day: kept 30 days from then. Read without the route, as the
      // person's session would have ended in that time.
      advance(29 * DAY);
      const reopened = await readDraft(world.server.services, analystSubject, opened.draft.id);
      expect(Date.parse(reopened.expiresAt)).toBe(made + 59 * DAY);
      advance(DAY + 1);
      await expect(
        readDraft(world.server.services, analystSubject, drafted.draft.id),
      ).rejects.toMatchObject({ code: "not-found" });
      const refused = await callRefused(lasting, "publish_draft", {
        draftId: drafted.draft.id,
        change: "Late.",
      });
      expect(refused.error.code).toBe("not-found");
      await pruneDrafts(world.server.services);
      const kept = await world.server.services.db
        .select({ id: drafts.id })
        .from(drafts)
        .where(inArray(drafts.id, [drafted.draft.id, opened.draft.id]));
      expect(kept.map((row) => row.id)).toEqual([opened.draft.id]);
      // 30 days after its opening, it goes too.
      advance(29 * DAY);
      await pruneDrafts(world.server.services);
      const left = await world.server.services.db
        .select({ id: drafts.id })
        .from(drafts)
        .where(eq(drafts.id, opened.draft.id));
      expect(left).toEqual([]);
    } finally {
      world.server.clock.advance(-moved);
      await lasting.close();
    }
  });

  it("counts what it keeps against the budgets of bytes, as an answer's bytes", async () => {
    const usage = async () => {
      const [row] = await world.server.services.db
        .select({ bytes: agentUsage.bytes })
        .from(agentUsage)
        .where(eq(agentUsage.key, `token:${analystToken.id}`));
      return row?.bytes ?? 0;
    };
    const before = await usage();
    const cards = Array.from({ length: 10 }, (_, index) => ({
      id: newId(),
      tabId: null,
      kind: "text",
      text: "x".repeat(20_000),
      x: 0,
      y: index * 2,
      w: 6,
      h: 2,
    }));
    await callOk(analyst, "draft_dashboard", { name: "Heavy", cards });
    // The answer is small; what is kept is the cards' text and the rest.
    expect((await usage()) - before).toBeGreaterThan(200_000);
  });
});

describe("a question drafted in SQL", () => {
  it("is saved with its tags by a token that may send SQL, for someone who may write it", async () => {
    const written = world.native(
      "SELECT status, count(*) AS orders FROM orders [[WHERE status = {{status}}]] GROUP BY status",
      [{ name: "status", kind: "value", type: "text", displayName: "Order status" }],
    );
    const draftWith = async (client: Client) =>
      client.callTool({
        name: "draft_question",
        arguments: { name: "Orders by status in SQL", query: written },
      });

    const sqlToken = await makeToken(world.clients.analyst, [
      "drafts:write",
      "data:read",
      "data:sql",
    ]);
    const withSql = await connect(world.server, sqlToken.secret);
    const answer = structured(await draftWith(withSql)) as DraftAnswer;
    const draft = await world.clients.analyst.ok(draftRoutes.get, {
      params: { id: answer.draft.id },
    });
    expect(draft).toMatchObject({ kind: "question", query: written });
    await withSql.close();

    // Without data:sql the token may not send SQL, though its person may write it.
    const refused = structured(await draftWith(analyst)) as { error: { code: string } };
    expect(refused.error.code).toBe("forbidden");

    // A builder may build questions on the source, but not write SQL on it.
    const builderToken = await makeToken(world.clients.builder, [
      "drafts:write",
      "data:read",
      "data:sql",
    ]);
    const builder = await connect(world.server, builderToken.secret);
    expect((structured(await draftWith(builder)) as { error: { code: string } }).error.code).toBe(
      "forbidden",
    );
    await builder.close();
  });
});

describe("what a draft may propose", () => {
  it("refuses to replace a question the person may not change", async () => {
    const token = await makeToken(world.clients.viewer, ["drafts:write"]);
    const client = await connect(world.server, token.secret);
    const id = world.ids.questions.plainOrders;
    const refused = await callRefused(client, "draft_question", {
      name: "Changed",
      query: byCountry(),
      replaces: { questionId: id, revision: 1 },
    });
    // The viewer may not query the source, so the query is refused before the question is read.
    expect(["forbidden", "not-found"]).toContain(refused.error.code);
    await client.close();
  });

  it("refuses a place the token may not write, though its person may", async () => {
    const token = await makeToken(world.clients.analyst, ["drafts:write"], {
      collectionIds: [world.ids.finance],
    });
    const client = await connect(world.server, token.secret);
    const refused = await callRefused(client, "draft_question", {
      name: "In Shared",
      query: byCountry(),
      collectionId: world.ids.shared,
    });
    expect(refused.error.code).toBe("not-found");
    await client.close();
  });

  it("is not offered to publish without content:publish", async () => {
    const token = await makeToken(world.clients.analyst, ["drafts:write"]);
    const client = await connect(world.server, token.secret);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("draft_question");
    expect(names).not.toContain("publish_draft");
    await client.close();
  });
});

describe("a dashboard drafted and published", () => {
  it("is made with its cards and its own questions", async () => {
    const questionId = newId();
    const drafted = (await callOk(analyst, "draft_dashboard", {
      name: "Drafted overview",
      description: `Read beside ${newId()}`,
      cards: [
        { id: newId(), tabId: null, kind: "heading", text: "Orders", x: 0, y: 0, w: 12, h: 1 },
        { id: newId(), tabId: null, kind: "question", questionId, x: 0, y: 1, w: 6, h: 4 },
        {
          id: newId(),
          tabId: null,
          kind: "question",
          questionId: world.ids.questions.plainOrders,
          x: 6,
          y: 1,
          w: 6,
          h: 4,
        },
      ],
      questions: [
        {
          id: questionId,
          name: "By status",
          description: null,
          query: byCountry(),
          visualization: AUTO_VISUALIZATION,
        },
      ],
    })) as DraftAnswer;
    const draft = await world.clients.analyst.ok(draftRoutes.get, {
      params: { id: drafted.draft.id },
    });
    expect(draft).toMatchObject({ kind: "dashboard", name: "Drafted overview" });
    // What it depends on is what it shows: not its own question, nor an id its description writes.
    const [saved] = await world.server.services.db
      .select({ uses: drafts.uses })
      .from(drafts)
      .where(eq(drafts.id, drafted.draft.id));
    expect(saved?.uses).toEqual([world.ids.questions.plainOrders]);
    if (draft.kind !== "dashboard") throw new Error("Not a dashboard's draft.");
    // Each card comes with its question as the dashboard's page shows it.
    expect(
      draft.cards.flatMap((card) => (card.kind === "question" ? [card.question] : [])),
    ).toMatchObject([
      { available: true, name: "By status", ownedByDashboard: true, resultColumns: [{}, {}] },
      { available: true, name: "Orders", ownedByDashboard: false },
    ]);

    const done = (await callOk(analyst, "publish_draft", {
      draftId: drafted.draft.id,
      change: "An overview of orders.",
    })) as { published: { id: string; kind: string } };
    expect(done.published.kind).toBe("dashboard");
    const dashboard = await world.clients.analyst.ok(dashboardRoutes.get, {
      params: { id: done.published.id },
    });
    expect(dashboard.name).toBe("Drafted overview");
    expect(dashboard.cards).toHaveLength(3);
    expect(dashboard.questions.map((question) => question.name)).toEqual(["By status"]);
    const again = await callOk(analyst, "publish_draft", {
      draftId: drafted.draft.id,
      change: "An overview of orders.",
    });
    expect(again.published).toEqual(done.published);
  });
});
