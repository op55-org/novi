import type { Client } from "@modelcontextprotocol/client";
import {
  collectionRoutes,
  dashboardRoutes,
  newId,
  type Query,
  questionRoutes,
  tokenRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessTokens } from "../src/db/schema.ts";
import {
  connect,
  initializeMessage,
  makeToken,
  rawMcp,
  structured,
  turnOnAgents,
} from "./support/agents.ts";
import { deleteForGood, type Kind, showOn, trash } from "./support/deletions.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What an agent finds of something deleted for good while it was at work:
 * a token limited to nothing else is refused at its next request, one with
 * a limit left sees that and no more than it did, and no tool names what is
 * gone to a token with no limit at all.
 */

let world: World;
const open: Client[] = [];

beforeAll(async () => {
  world = await buildWorld();
  await turnOnAgents(world.admin, { results: "rows" });
}, 60_000);
afterAll(async () => {
  for (const client of open) await client.close().catch(() => undefined);
  await world?.server.stop();
});

const collection = async (name: string, parentId = world.ids.shared) =>
  (await world.analyst.ok(collectionRoutes.create, { body: { name, parentId } })).id;
const question = async (name: string, collectionId: string, query: Query = world.orders()) =>
  (await world.analyst.ok(questionRoutes.create, { body: { name, collectionId, query } })).id;
const dashboard = async (name: string, collectionId: string) =>
  (await world.analyst.ok(dashboardRoutes.create, { body: { name, collectionId } })).id;

/** Puts something in the trash and deletes it for good, as its person does in the app. */
async function deleted(kind: Kind, id: string): Promise<void> {
  await trash(world.server, world.analyst, kind, id);
  await deleteForGood(world.analyst, kind, id);
}

/** An agent of the analyst's, limited to these collections, or to none in particular. */
async function agent(collectionIds?: string[]) {
  const token = await makeToken(world.analyst, ["data:read", "drafts:write", "content:publish"], {
    name: `Limited to ${collectionIds?.length ?? "nothing"}`,
    ...(collectionIds ? { collectionIds } : {}),
  });
  const client = await connect(world.server, token.secret);
  open.push(client);
  return { ...token, client };
}

/** What a tool answers: its data, or the refusal's code. */
async function ask(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const value = structured(result);
  return result.isError
    ? { refused: (value as { error: { code: string } }).error.code }
    : { data: value.data as Record<string, unknown> };
}

/** The names a search gives, every page of it. */
async function found(client: Client, words?: string): Promise<string[]> {
  const answer = await ask(client, "find_content", { limit: 25, ...(words ? { words } : {}) });
  const items = (answer.data?.items ?? []) as { name: string }[];
  return items.map((item) => item.name).sort();
}

/** What the endpoint answers a first message with this token. */
const answers = async (secret: string) =>
  (
    await rawMcp(world.server, {
      headers: { authorization: `Bearer ${secret}` },
      body: initializeMessage(),
    })
  ).status;

describe("a token limited to a collection deleted for good", () => {
  it("is refused at its next request, connected or not, and never becomes one without a limit", async () => {
    const only = await collection("Agent's corner");
    const inside = await question("Corner question", only);
    const { client, secret, id } = await agent([only]);
    expect(await found(client)).toEqual(["Agent's corner", "Corner question"]);
    expect(await ask(client, "read_question", { questionId: inside })).toHaveProperty("data");
    // In the trash it shows nothing, and still stands: a restore gives back what it had.
    await trash(world.server, world.analyst, "collection", only);
    expect(await found(client)).toEqual([]);
    expect(await answers(secret)).toBe(200);

    await deleteForGood(world.analyst, "collection", only);
    expect(await answers(secret)).toBe(401);
    await expect(client.callTool({ name: "find_content", arguments: {} })).rejects.toThrow();
    // Gone from its person's list too, and from the table: nothing is left to widen.
    const { tokens } = await world.analyst.ok(tokenRoutes.list, {});
    expect(tokens.map((token) => token.id)).not.toContain(id);
    expect(
      await world.server.services.db.select().from(accessTokens).where(eq(accessTokens.id, id)),
    ).toEqual([]);
  });

  it("keeps to what else it was limited to, and no more", async () => {
    const goes = await collection("Goes away");
    const stays = await collection("Stays put");
    const gone = await question("Gone question", goes);
    await question("Kept question", stays);
    const { client, id } = await agent([goes, stays]);
    expect(await found(client)).toEqual([
      "Goes away",
      "Gone question",
      "Kept question",
      "Stays put",
    ]);
    await deleted("collection", goes);
    expect(await found(client)).toEqual(["Kept question", "Stays put"]);
    expect(await ask(client, "read_question", { questionId: gone })).toEqual({
      refused: "not-found",
    });
    // What its person may see besides was never this token's, and is not now.
    expect(await ask(client, "read_question", { questionId: world.ids.ordersQuestion })).toEqual({
      refused: "not-found",
    });
    const { tokens } = await world.analyst.ok(tokenRoutes.list, {});
    expect(tokens.find((token) => token.id === id)?.collections).toEqual([
      { id: stays, name: "Stays put" },
    ]);
  });

  it("ends with the collection above the one it is limited to", async () => {
    const outer = await collection("Outer");
    const inner = await collection("Inner", outer);
    const { secret } = await agent([inner]);
    expect(await answers(secret)).toBe(200);
    await deleted("collection", outer);
    expect(await answers(secret)).toBe(401);
  });
});

/**
 * No deletion leaves one so, and a limit to collections says nothing of
 * data. Were one there all the same, it is no token.
 */
describe("a token limited to what is gone", () => {
  it("reaches nothing: no content, and no data either", async () => {
    const stays = await collection("Still here");
    await question("Here still", stays);
    const { client, secret, id } = await agent([stays]);
    const { db } = world.server.services;
    const limitTo = (collectionIds: string[]) =>
      db.update(accessTokens).set({ collectionIds }).where(eq(accessTokens.id, id));
    expect(await ask(client, "list_data_sources")).toHaveProperty("data");
    await limitTo([newId(), newId()]);
    expect(await answers(secret)).toBe(401);
    for (const name of ["find_content", "list_data_sources"]) {
      await expect(client.callTool({ name, arguments: {} })).rejects.toThrow();
    }
    // With one of them there, it reaches that and nothing for the other.
    await limitTo([newId(), stays]);
    expect(await found(client)).toEqual(["Here still", "Still here"]);
  });

  it("is not made: a collection deleted, never there, or out of sight is answered alike", async () => {
    const gone = await collection("Gone already");
    await deleted("collection", gone);
    const { personalCollectionId: unseen } = (await world.admin.me()).user;
    const stays = await collection("Beside it");
    const answered = [];
    for (const each of [gone, newId(), unseen]) {
      const answer = await world.analyst.call(tokenRoutes.create, {
        body: {
          name: "Limited to nothing",
          scopes: ["content:read"],
          password: "a good password",
          collectionIds: [stays, each],
        },
      });
      expect(answer.status).toBe(400);
      answered.push((answer.body as { error: { message: string } }).error.message);
    }
    expect(answered[1]).toEqual(answered[0]);
    expect(answered[2]).toEqual(answered[0]);
  });
});

describe("a token with no limit", () => {
  it("is told of nothing deleted by any tool: not by a search, a dashboard, or a history", async () => {
    const place = await collection("Vanishing place");
    const lost = await question("Vanishing question", world.ids.shared);
    const inPlace = await question("Vanishing within", place);
    const board = await dashboard("Vanishing board", world.ids.shared);
    const keeps = await dashboard("Board that stays", world.ids.shared);
    await showOn(world.analyst, keeps, lost);
    await showOn(world.analyst, keeps, inPlace);
    const { client } = await agent();
    expect(await found(client, "Vanishing")).toHaveLength(4);
    const gone = [place, lost, inPlace, board];

    await deleted("question", lost);
    await deleted("dashboard", board);
    await deleted("collection", place);

    expect(await found(client, "Vanishing")).toEqual([]);
    // Everything a tool answers about what stays, whichever way it is asked.
    const said: string[] = [];
    const keep = async (name: string, args: Record<string, unknown>) => {
      const answer = await ask(client, name, args);
      expect({ name, answer }).toHaveProperty("answer.data");
      said.push(JSON.stringify(answer));
    };
    for (const kind of [undefined, "question", "dashboard", "collection"]) {
      await keep("find_content", { limit: 25, ...(kind ? { kind } : {}) });
    }
    await keep("list_data_sources", {});
    await keep("list_tables", { dataSourceId: world.ids.source });
    await keep("read_dashboard", { dashboardId: keeps });
    await keep("read_history", { kind: "dashboard", id: keeps });
    expect(said.filter((text) => /Vanishing/.test(text))).toEqual([]);
    expect(said.filter((text) => gone.some((id) => text.includes(id)))).toEqual([]);
    // Asked for by the id it knew, each is what never was.
    for (const [name, args] of [
      ["read_question", { questionId: lost }],
      ["read_question", { questionId: inPlace }],
      ["read_dashboard", { dashboardId: board }],
      ["read_history", { kind: "question", id: lost }],
      ["run_query", { questionId: lost }],
    ] as const) {
      expect({ name, ...(await ask(client, name, args)) }).toEqual({ name, refused: "not-found" });
    }
    // An older version of what stays keeps its shape, and no name of what it showed.
    const version = await ask(client, "read_version", {
      kind: "dashboard",
      id: keeps,
      revision: 3,
    });
    expect(JSON.stringify(version)).not.toMatch(/Vanishing/);
  });
});
