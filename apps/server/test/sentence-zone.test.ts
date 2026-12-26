import type { Client } from "@modelcontextprotocol/client";
import {
  call,
  col,
  historyRoutes,
  lit,
  questionRoutes,
  runRoutes,
  type StructuredQuery,
  settingsRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataSources } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { buildSampleWorld, runResult, type SampleWorld } from "./support/sample-world.ts";

/**
 * A question's sentence says its times on the clock its answer is in,
 * whoever it is told to: an agent, someone reading its history, and an
 * administrator reviewing what a public link would show. That zone is the
 * one the question names, else its data source's, else the report's.
 */

let world: SampleWorld;
let agent: Client;

/** Orders since a moment that is 14:30 in UTC and 09:30 in New York. */
const since = (options?: StructuredQuery["options"]): StructuredQuery => ({
  ...world.table("orders"),
  stages: [
    {
      filters: [call(">=", [col("created_at"), lit("2026-02-20T14:30:00.000Z", "datetime")])],
      aggregations: [{ name: "count", expr: call("count", []) }],
    },
  ],
  ...(options ? { options } : {}),
});
const NEW_YORK = "February 20, 2026 at 09:30";

beforeAll(async () => {
  world = await buildSampleWorld();
  const { admin, analyst } = world.clients;
  const { revision } = await admin.ok(settingsRoutes.get, {});
  await admin.ok(settingsRoutes.update, {
    body: { revision, reportTimeZone: "America/New_York" },
  });
  // A saved question's sentence says the values it compares with, which an agent reads with rows.
  await turnOnAgents(admin, { results: "rows" });
  await sharing(admin);
  const { secret } = await makeToken(analyst, ["drafts:write"]);
  agent = await connect(world.server, secret);
}, 60_000);

afterAll(async () => {
  await agent?.close();
  await world?.stop();
});

async function tool(name: string, args: Record<string, unknown>) {
  const result = await agent.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} refused: ${JSON.stringify(result.content)}`);
  return structured(result) as { data: Record<string, unknown> };
}

const save = async (name: string, query: StructuredQuery) =>
  world.clients.analyst.ok(questionRoutes.create, {
    body: { name, collectionId: world.ids.shared, query },
  });

describe("a time in a question's sentence", () => {
  it("is on the report's clock for an agent that checks, drafts, or reads the question", async () => {
    const checked = await tool("check_query", { query: since() });
    expect(checked.data.sentence).toContain(NEW_YORK);
    const drafted = await tool("draft_question", { name: "Lately", query: since() });
    expect(drafted.data.sentence).toContain(NEW_YORK);
    const { id } = await save("Orders lately", since());
    const read = await tool("read_question", { questionId: id });
    expect(read.data.question).toMatchObject({ sentence: expect.stringContaining(NEW_YORK) });
  });

  it("is on that clock in the history of the question", async () => {
    const { id, revision } = await save("Orders since", world.table("orders"));
    await world.clients.analyst.ok(questionRoutes.update, {
      params: { id },
      body: { revision, query: since() },
    });
    const { entries } = await world.clients.analyst.ok(historyRoutes.list, {
      params: { kind: "question", id },
    });
    expect(entries[0]?.query?.after).toContain(NEW_YORK);
    const version = await world.clients.analyst.ok(historyRoutes.get, {
      params: { kind: "question", id, version: entries[0]?.revision ?? 0 },
    });
    expect(version).toMatchObject({ sentence: expect.stringContaining(NEW_YORK) });
  });

  it("is on that clock in the review of what a public link would show", async () => {
    const { id } = await save("Orders to share", since());
    const link = await makeLink(world.clients.admin, { kind: "question", id });
    expect(link.preview.queries[0]?.after).toContain(NEW_YORK);
  });

  it("is on the clock the answer is in, where the question or its data source has one", async () => {
    const said = async (query: StructuredQuery) => {
      const { timeZone } = await runResult(world.clients.analyst, runRoutes.adHoc, {
        body: { query },
      });
      return { timeZone, sentence: (await tool("check_query", { query })).data.sentence };
    };
    const db = world.server.services.db;
    const source = eq(dataSources.id, world.ids.source);
    await db.update(dataSources).set({ timeZone: "Asia/Kolkata" }).where(source);
    try {
      expect(await said(since())).toEqual({
        timeZone: "Asia/Kolkata",
        sentence: expect.stringContaining("February 20, 2026 at 20:00"),
      });
      expect(await said(since({ timeZone: "Asia/Tokyo" }))).toEqual({
        timeZone: "Asia/Tokyo",
        sentence: expect.stringContaining("February 20, 2026 at 23:30"),
      });
    } finally {
      await db.update(dataSources).set({ timeZone: null }).where(source);
    }
    expect(await said(since())).toEqual({
      timeZone: "America/New_York",
      sentence: expect.stringContaining(NEW_YORK),
    });
  });
});
