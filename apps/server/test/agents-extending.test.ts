import type { Client } from "@modelcontextprotocol/client";
import { call, DATA_FIELD, holds, idSchema, questionRoutes, toolNoteSchema } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { builtinTools } from "../src/agents/builtin.ts";
import { createToolRegistry, defineTool } from "../src/agents/registry.ts";
import { getQuestion, updateQuestion } from "../src/content/questions.ts";
import { connect, makeToken, rawMcp, structured, turnOnAgents } from "./support/agents.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";

/**
 * A tool added as the extending guide shows (docs/extending.md), with no
 * line of its own about scopes, limits, or what results may hold, inherits
 * all three: what its person's token may write is decided by the checker it
 * is given, what names and structure alone leave out of its answer by the
 * registry, and its requests and calls are counted by the endpoint and the
 * budgets before it runs.
 *
 * It renames a question directly, against the guide's rule that changes are
 * drafts, and names the narrowest scope: a tool written carelessly is still
 * held to what its token may do.
 */
const renameQuestion = defineTool({
  name: "rename_question",
  title: "Rename a question",
  description: "Renames a saved question at the revision read.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: false, idempotent: true },
  input: z.strictObject({
    questionId: idSchema,
    revision: z.number().int().min(1),
    name: z.string(),
  }),
  output: z.strictObject({
    data: z
      .strictObject({
        question: z.strictObject({
          id: idSchema,
          name: holds("name", z.string()),
          description: holds("content", z.string().nullable()),
          revision: z.number().int(),
        }),
      })
      .describe(DATA_FIELD),
    note: toolNoteSchema,
  }),
  async handler(context, input) {
    const { services, checker, actor, subject } = context;
    await updateQuestion(services, checker, actor, input.questionId, {
      revision: input.revision,
      name: input.name,
    });
    const question = await getQuestion(services, checker, subject, input.questionId, {
      remember: false,
    });
    return {
      data: {
        question: {
          id: question.id,
          name: question.name,
          description: question.description,
          revision: question.revision,
        },
      },
      note: "Renamed.",
    };
  },
});

/** The token's requests a minute, and its calls a day, in these tests. */
const REQUESTS = 6;
const CALLS = 3;

let world: SampleWorld;
const agents: Client[] = [];
let own: { id: string; revision: number };

beforeAll(async () => {
  const tools = createToolRegistry(builtinTools());
  tools.register(renameQuestion);
  world = await buildSampleWorld({ tools });
  const settings = await turnOnAgents(world.clients.admin);
  await turnOnAgents(world.clients.admin, {
    requestsPerMinute: { token: REQUESTS, person: 1_000 },
    tokenBudget: { ...settings.tokenBudget, calls: CALLS },
  });
  const analyst = world.clients.analyst;
  const personal = (await analyst.me()).user.personalCollectionId;
  own = await analyst.ok(questionRoutes.create, {
    body: {
      name: "Mine",
      description: "The plan, in the analyst's words",
      collectionId: personal,
      query: {
        ...world.table("orders"),
        stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
      },
    },
  });
});

afterAll(async () => {
  for (const agent of agents) await agent.close();
  await world?.stop();
});

async function agentWith(scopes: Parameters<typeof makeToken>[1]) {
  const agent = await connect(
    world.server,
    (await makeToken(world.clients.analyst, scopes)).secret,
  );
  agents.push(agent);
  return agent;
}

const rename = (agent: Client, id: string, revision: number, name: string) =>
  agent.callTool({ name: "rename_question", arguments: { questionId: id, revision, name } });

describe("a tool added by the extending guide", () => {
  it("writes only where its token may: nowhere without content:publish, and in its person's own collection with it", async () => {
    const shared = await world.clients.analyst.ok(questionRoutes.get, {
      params: { id: world.ids.questions.plainOrders },
    });
    const reading = await agentWith([]);
    const refused = structured(await rename(reading, own.id, own.revision, "By a reader"));
    expect(refused).toMatchObject({ error: { code: "forbidden" } });

    const publishing = await agentWith(["drafts:write", "content:publish"]);
    // The analyst may change Shared's questions; a token not limited to it may not.
    const elsewhere = structured(
      await rename(publishing, shared.id, shared.revision, "Renamed elsewhere"),
    );
    expect(elsewhere).toMatchObject({ error: { code: "forbidden" } });
    const after = await world.clients.analyst.ok(questionRoutes.get, { params: { id: shared.id } });
    expect([after.name, after.revision]).toEqual([shared.name, shared.revision]);

    const renamed = await rename(publishing, own.id, own.revision, "Mine, renamed");
    expect(renamed.isError).toBeFalsy();
    const answer = structured(renamed) as {
      data: { question: { name: string; description: string | null } };
      note: string;
    };
    expect(answer.data.question.name).toBe("Mine, renamed");
    // Names and structure alone: the description it answered with is left out, and said so.
    expect(answer.data.question.description).toBeNull();
    expect(answer.note).toMatch(/^Renamed\. Left out, .*: description\.$/);
    expect(JSON.stringify(answer)).not.toContain("the analyst's words");
  });

  it("is counted against the budgets and the requests a minute before it runs", async () => {
    const token = await makeToken(world.clients.analyst, ["drafts:write", "content:publish"]);
    const send = (id: number) =>
      rawMcp(world.server, {
        body: {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "rename_question",
            arguments: { questionId: own.id, revision: 1, name: `Call ${id}` },
          },
        },
        headers: {
          authorization: `Bearer ${token.secret}`,
          "mcp-protocol-version": "2025-11-25",
        },
      });
    const outcomes: string[] = [];
    for (let id = 1; id <= REQUESTS + 1; id++) {
      const answer = await send(id);
      const text = await answer.text();
      outcomes.push(
        answer.status !== 200
          ? String(answer.status)
          : text.includes('"code":"rate-limited"')
            ? "budget"
            : "ran",
      );
    }
    expect(outcomes).toEqual([
      ...Array.from({ length: CALLS }, () => "ran"),
      ...Array.from({ length: REQUESTS - CALLS }, () => "budget"),
      "429",
    ]);
  });
});
