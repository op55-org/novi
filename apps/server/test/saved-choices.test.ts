import {
  AUTOMATIC_UNIT,
  call,
  col,
  dashboardRoutes,
  historyRoutes,
  lit,
  type Query,
  type QueryColumn,
  questionRoutes,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions, revisions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { addOwnedQuestion } from "./support/dashboards.ts";
import { profiled, profiledOver } from "./support/profiles.ts";
import {
  buildSampleWorld,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

/**
 * What Novi chooses for a saved question (the unit of a grouping by time,
 * the width of a number of bins) follows what its reader may know. What is
 * stored says what was asked and nothing chosen; what is read says what
 * that reader's own run says.
 */

let world: SampleWorld;
const undo: (() => Promise<void>)[] = [];

const count = { name: "count", expr: call("count", []) };
const automatic = (column: string) => call("time-bucket", [col(column)], { unit: AUTOMATIC_UNIT });
const signups = (): StructuredQuery => ({
  ...world.table("customers"),
  stages: [{ breakouts: [{ name: "at", expr: automatic("signup_date") }], aggregations: [count] }],
});
const totals = (): StructuredQuery => ({
  ...world.table("orders"),
  stages: [
    {
      breakouts: [{ name: "step", expr: call("bin", [col("total")], { count: 10 }) }],
      aggregations: [count],
    },
  ],
});

const save = async (name: string, query: Query) =>
  (
    await world.clients.admin.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;

/** What a column says Novi chose. */
const chosen = (column: Pick<QueryColumn, "displayName" | "unit" | "binning"> | undefined) => ({
  label: column?.displayName,
  unit: column?.unit,
  width: column?.binning?.width,
});
const stored = async (id: string) => {
  const [row] = await world.server.services.db.select().from(questions).where(eq(questions.id, id));
  return row?.resultColumns;
};

const BY_DAY = { label: "Signup date: Day", unit: "day", width: undefined };
const BY_MONTH = { label: "Signup date: Month", unit: "month", width: undefined };
const LEFT = { label: "Signup date: Automatic", unit: undefined, width: undefined };

beforeAll(async () => {
  world = await buildSampleWorld();
  // Someone who may see every customer is told they signed up over thirty days, which are by day;
  // Regional sees only their own country's, so nothing says how long, which is by month.
  undo.push(await profiledOver(world, "customers", "signup_date", "2025-11-01", 30));
  undo.push(await profiled(world, "orders", "total", { min: 0, max: 1000, complete: true }));
  await turnOnAgents(world.clients.admin, { results: "rows" });
}, 120_000);
afterAll(async () => {
  for (const back of undo) await back();
  await world?.stop();
});

describe("a saved question that leaves its unit to Novi", () => {
  let saved: string;
  let built: string;
  let board: { id: string; card: string; owned: string };

  beforeAll(async () => {
    const { admin } = world.clients;
    saved = await save("Signups", signups());
    built = await save("Signups, passed on", {
      ...world.table("customers"),
      source: { type: "question", questionId: saved },
      stages: [{ filters: [call(">", [col("count"), lit(0)])] }],
    });
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: "Signups", collectionId: world.ids.shared },
    });
    const own = await addOwnedQuestion(admin, made.id, { name: "Its own", query: signups() });
    board = { id: made.id, card: own.cardId, owned: own.id };
  });

  /** Each place its columns are read, and what is read there. */
  const PLACES: Record<string, (client: TestClient) => Promise<QueryColumn | undefined>> = {
    "the question": async (client) =>
      (await client.ok(questionRoutes.get, { params: { id: saved } })).resultColumns[0],
    "a question built on it": async (client) =>
      (await client.ok(questionRoutes.get, { params: { id: built } })).resultColumns[0],
    "its version": async (client) => {
      const past = await client.ok(historyRoutes.get, {
        params: { kind: "question", id: saved, version: 1 },
      });
      return past.kind === "question" ? past.question.resultColumns[0] : undefined;
    },
    "a dashboard's card": async (client) => {
      const { cards } = await client.ok(dashboardRoutes.get, { params: { id: board.id } });
      const [card] = cards;
      return card?.kind === "question" && card.question.available
        ? card.question.resultColumns[0]
        : undefined;
    },
    "a dashboard's version": async (client) => {
      const past = await client.ok(historyRoutes.get, {
        params: { kind: "dashboard", id: board.id, version: 2 },
      });
      const [card] = past.kind === "dashboard" ? past.dashboard.cards : [];
      return card?.kind === "question" && card.question.available
        ? card.question.resultColumns[0]
        : undefined;
    },
    "its run": async (client) =>
      (await runResult(client, runRoutes.question, { params: { id: saved }, body: {} })).columns[0],
  };

  it.each(Object.keys(PLACES))("says in %s the unit its reader's own run takes", async (place) => {
    const read = PLACES[place];
    if (!read) throw new Error(place);
    const { admin, regional } = world.clients;
    // One after the other and back: neither changes what the other is told.
    expect(chosen(await read(admin))).toEqual(BY_DAY);
    expect(chosen(await read(regional))).toEqual(BY_MONTH);
    expect(chosen(await read(admin))).toEqual(BY_DAY);
  });

  it("says the same to an agent, by the access of the person it acts for", async () => {
    const calls = [
      ["read_question", { questionId: saved }],
      ["read_version", { kind: "question", id: saved, revision: 1 }],
      ["check_query", { query: signups() }],
    ] as const;
    for (const [person, expected] of [
      ["admin", BY_DAY],
      ["regional", BY_MONTH],
    ] as const) {
      const token = await makeToken(world.clients[person], ["content:read", "data:read"]);
      const client = await connect(world.server, token.secret);
      try {
        for (const [name, args] of calls) {
          const { data } = structured(await client.callTool({ name, arguments: args })) as {
            data: { question?: { columns: QueryColumn[] }; columns?: QueryColumn[] };
          };
          const [column] = data.question?.columns ?? data.columns ?? [];
          expect([name, chosen(column)]).toEqual([name, expected]);
        }
      } finally {
        await client.close();
      }
    }
  });

  it("is not told to someone who may not see its data", async () => {
    const { ordersOnly } = world.clients;
    await ordersOnly.fails(questionRoutes.get, { params: { id: saved } }, "forbidden");
    await ordersOnly.fails(
      historyRoutes.get,
      { params: { kind: "question", id: saved, version: 1 } },
      "not-found",
    );
  });

  it("is stored with nothing chosen, and no run changes what is stored", async () => {
    const { admin, regional } = world.clients;
    const db = world.server.services.db;
    for (const id of [saved, built, board.owned]) {
      const before = await stored(id);
      expect(chosen((before as QueryColumn[])[0])).toEqual(LEFT);
      for (const client of [regional, admin, regional]) {
        if (id === board.owned) {
          await runEvents(client, runRoutes.dashboard, {
            params: { id: board.id },
            body: { cardIds: [board.card], parameters: {} },
          });
        } else await runResult(client, runRoutes.question, { params: { id }, body: {} });
        expect(await stored(id)).toEqual(before);
      }
      const [revision] = await db.select().from(revisions).where(eq(revisions.entityId, id));
      expect((revision?.snapshot as { resultColumns: unknown }).resultColumns).toEqual(before);
    }
  });

  it("is stored so when an edit first leaves the unit to Novi", async () => {
    const { admin, regional } = world.clients;
    const id = await save("Signups by month", {
      ...signups(),
      stages: [
        {
          breakouts: [
            { name: "at", expr: call("time-bucket", [col("signup_date")], { unit: "month" }) },
          ],
          aggregations: [count],
        },
      ],
    });
    // A unit someone chose is the question's own, the same for everyone.
    expect(chosen(((await stored(id)) as QueryColumn[])[0])).toEqual(BY_MONTH);
    const answered = await admin.ok(questionRoutes.update, {
      params: { id },
      body: { revision: 1, query: signups() },
    });
    expect("resultColumns" in answered && chosen(answered.resultColumns[0])).toEqual(BY_DAY);
    expect(chosen(((await stored(id)) as QueryColumn[])[0])).toEqual(LEFT);
    const read = await regional.ok(questionRoutes.get, { params: { id } });
    expect(chosen(read.resultColumns[0])).toEqual(BY_MONTH);
  });
});

describe("a saved question in a number of bins", () => {
  const WIDTH = { label: "Total: about 10 bins", unit: undefined, width: 100 };
  const NONE = { ...WIDTH, width: undefined };

  it("says their width to whoever may know the column's range, and to no one else", async () => {
    const { admin, regional } = world.clients;
    const id = await save("Orders by total", totals());
    const read = async (client: TestClient) =>
      chosen((await client.ok(questionRoutes.get, { params: { id } })).resultColumns[0]);
    expect(chosen(((await stored(id)) as QueryColumn[])[0])).toEqual(NONE);
    expect(await read(admin)).toEqual(WIDTH);
    // Their own run says what it needs: nothing tells them the range.
    expect(await read(regional)).toEqual(NONE);
    const events = await runEvents(regional, runRoutes.question, { params: { id }, body: {} });
    expect(events.some((event) => event.type === "error")).toBe(true);
    await runResult(admin, runRoutes.question, { params: { id }, body: {} });
    expect(await read(regional)).toEqual(NONE);
  });

  it("does so where its row and its history hold a width from when it was saved", async () => {
    const { admin, regional } = world.clients;
    const { db } = world.server.services;
    const id = await save("Orders by total, before", totals());
    const [column, ...rest] = (await stored(id)) as QueryColumn[];
    if (!column) throw new Error("It has no columns.");
    const old = [{ ...column, binning: { width: 250, origin: 0 } }, ...rest];
    await db.update(questions).set({ resultColumns: old }).where(eq(questions.id, id));
    const [revision] = await db.select().from(revisions).where(eq(revisions.entityId, id));
    await db
      .update(revisions)
      .set({ snapshot: { ...(revision?.snapshot as object), resultColumns: old } })
      .where(eq(revisions.entityId, id));
    for (const [client, expected] of [
      [admin, WIDTH],
      [regional, NONE],
    ] as const) {
      const now = await client.ok(questionRoutes.get, { params: { id } });
      expect(chosen(now.resultColumns[0])).toEqual(expected);
      const past = await client.ok(historyRoutes.get, {
        params: { kind: "question", id, version: 1 },
      });
      expect(past.kind === "question" && chosen(past.question.resultColumns[0])).toEqual(expected);
    }
  });
});
