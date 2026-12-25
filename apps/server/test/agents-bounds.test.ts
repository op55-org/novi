import type { Client } from "@modelcontextprotocol/client";
import {
  AUTO_VISUALIZATION,
  call,
  col,
  custom,
  type Dashboard,
  dashboardRoutes,
  holds,
  lit,
  MAX_DASHBOARD_BYTES,
  NoviError,
  newId,
  type StructuredQuery,
  toolNoteSchema,
} from "@novi/core";
import { eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ANSWER_BYTES_PER_CALL,
  ROW_BYTES_PER_CALL,
  WHOLE_BYTES_PER_CALL,
} from "../src/agents/answers.ts";
import { builtinTools } from "../src/agents/builtin.ts";
import { createToolRegistry, defineTool, refuse } from "../src/agents/registry.ts";
import { type CallAnswer, runForCall } from "../src/agents/runs.ts";
import { agentUsage, fields, tables } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { documentOf } from "./support/dashboards.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";

/**
 * What one call may answer with, held by the registry and by the one way a
 * tool reads: one allowance of rows and bytes however many reads the call
 * makes, and an answer no larger than a call may hold, whoever wrote the
 * tool. What a person may save is not refused for its size.
 */

const ROWS_PER_CALL = 50;

/** What each read of the tool below was given, as its reader saw it. */
let given: CallAnswer[] = [];
let world: SampleWorld;

/** Every order, with a text of `length` characters beside each. */
const ordersWith = (length: number): StructuredQuery => ({
  ...world.table("orders"),
  stages: [
    {
      custom: [{ name: "text", expr: call("concat", [lit("a".repeat(length)), col("status")]) }],
      fields: [col("id"), custom("text")],
    },
  ],
});

/** Reads orders as many times as it is asked to, one after another or at once. */
const readOrders = defineTool({
  name: "read_orders",
  title: "Read orders",
  description: "Reads orders, several times.",
  scope: "data:read",
  discloses: "rows",
  effects: { readOnly: true, idempotent: true },
  input: z.strictObject({
    limits: z.array(z.number().int().nullable()),
    atOnce: z.boolean(),
    length: z.number().int(),
  }),
  output: z.strictObject({
    data: z.strictObject({ rows: holds("rows", z.array(z.array(z.unknown()))) }),
    note: toolNoteSchema,
  }),
  async handler(context, { limits, atOnce, length }) {
    const read = (limit: number | null) =>
      runForCall(context, { query: ordersWith(length), limit: limit ?? undefined }, (answer) => {
        given.push(answer);
        return answer.rows;
      });
    const parts = atOnce ? await Promise.all(limits.map(read)) : [];
    if (!atOnce) for (const limit of limits) parts.push(await read(limit));
    return { data: { rows: parts.flat() }, note: "" };
  },
});

/** Answers with as many kilobytes of text as it is asked for. */
const writeLetters = defineTool({
  name: "write_letters",
  title: "Write letters",
  description: "Writes letters.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  input: z.strictObject({ kilobytes: z.number() }),
  output: z.strictObject({ data: holds("content", z.string().nullable()), note: toolNoteSchema }),
  askForLess: "Ask for fewer `kilobytes`.",
  handler: async (_context, { kilobytes }) => ({ data: "a".repeat(kilobytes * 1024), note: "" }),
});

/** Refuses with as many kilobytes of words as it is asked for: its own, a query's problems, or Novi's. */
const refuseAtLength = defineTool({
  name: "refuse_at_length",
  title: "Refuse at length",
  description: "Refuses.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  input: z.strictObject({
    kilobytes: z.number(),
    as: z.enum(["reason", "problems", "own"]),
  }),
  output: z.strictObject({ note: toolNoteSchema }),
  async handler(_context, { kilobytes, as }) {
    const words = "é".repeat(kilobytes * 512);
    if (as === "own") throw refuse("unavailable", words, { retryAfterSeconds: 7 });
    throw new NoviError(
      "unavailable",
      as === "reason" ? words : "Not valid.",
      as === "reason" ? {} : { details: { issues: [{ path: "here", message: words }] } },
    );
  },
});

let agent: Client;
beforeAll(async () => {
  const tools = createToolRegistry([...builtinTools(), readOrders, writeLetters, refuseAtLength]);
  world = await buildSampleWorld({ tools });
  const { admin } = world.clients;
  await turnOnAgents(admin, { results: "rows", rowsPerCall: ROWS_PER_CALL });
  const token = await makeToken(admin, ["content:read", "data:read"]);
  agent = await connect(world.server, token.secret);
}, 60_000);
afterAll(async () => {
  await agent?.close();
  await world?.stop();
});

/** Calls a tool; its answer or its refusal, and how large it was. */
async function answerOf(name: string, args: Record<string, unknown>) {
  given = [];
  const answer = structured(await agent.callTool({ name, arguments: args })) as {
    data?: { rows?: unknown[][] };
    error?: { code: string; message: string };
  };
  return { answer, bytes: Buffer.byteLength(JSON.stringify(answer)) };
}

/** The bytes of answers the token's day has counted. */
async function bytesAnswered(): Promise<number> {
  const [counted] = await world.server.services.db
    .select({ bytes: agentUsage.bytes })
    .from(agentUsage)
    .where(like(agentUsage.key, "token:%"));
  return counted?.bytes ?? 0;
}

/** What `describe_table` answers with, as far as it is read here. */
interface DescribedTable {
  data: { table: { fields: { name: string; description: string | null }[] } };
  part?: { fieldsFrom: number; fieldCount: number; nextFieldsFrom: number | null };
  note: string;
}

describe("the rows of one call", () => {
  it.each([false, true])("are one allowance for all its reads (at once: %s)", async (atOnce) => {
    const { answer } = await answerOf("read_orders", { limits: [30, null], atOnce, length: 1 });
    expect(answer.data?.rows).toHaveLength(ROWS_PER_CALL);
    expect(given.map(({ rows }) => rows.length).reduce((sum, rows) => sum + rows)).toBe(
      ROWS_PER_CALL,
    );
    expect(given.some(({ truncated }) => truncated)).toBe(true);
  });

  it("are refused before a read runs, once none are left", async () => {
    const { answer } = await answerOf("read_orders", {
      limits: [null, null],
      atOnce: false,
      length: 1,
    });
    expect(given).toHaveLength(1);
    expect(answer.error).toEqual({
      code: "invalid-request",
      message: `This needs more than one call may answer with: ${ROWS_PER_CALL} rows, and 64 KB of them. This tool has no smaller part to ask for.`,
    });
  });

  it("take no more bytes over several reads than over one", async () => {
    await turnOnAgents(world.clients.admin, { rowsPerCall: 2_000 });
    try {
      const { answer } = await answerOf("read_orders", {
        limits: [40, 40, 40],
        atOnce: false,
        length: 800,
      });
      const bytes = Buffer.byteLength(JSON.stringify(answer.data?.rows));
      expect(bytes).toBeGreaterThan(ROW_BYTES_PER_CALL / 2);
      expect(bytes).toBeLessThanOrEqual(ROW_BYTES_PER_CALL);
    } finally {
      await turnOnAgents(world.clients.admin, { rowsPerCall: ROWS_PER_CALL });
    }
  });

  it("are all a tool is given of a result, beside what the result is", async () => {
    await answerOf("read_orders", { limits: [3], atOnce: false, length: 1 });
    const [read] = given;
    expect(read?.rows).toHaveLength(3);
    expect(read?.result).not.toHaveProperty("data");
    expect(read?.result.columns.map((column) => column.name)).toEqual(["id", "text"]);
  });
});

describe("an answer larger than one call may hold", () => {
  it("is refused in words that say what to ask for", async () => {
    const fits = await answerOf("write_letters", { kilobytes: 500 });
    expect(fits.answer.error).toBeUndefined();
    const { answer, bytes } = await answerOf("write_letters", { kilobytes: 513 });
    expect(answer.error).toEqual({
      code: "invalid-request",
      message:
        "The answer takes 514 KB, and one call may answer with 512 KB. Ask for fewer `kilobytes`.",
    });
    expect(bytes).toBeLessThan(1024);
  });

  it("is told to ask for less only in ways the tool has", () => {
    for (const tool of builtinTools()) {
      const { properties = {} } = createToolRegistry([tool]).jsonSchemas(tool).input as {
        properties?: object;
      };
      const named = [...(tool.askForLess ?? "").matchAll(/`(\w+)`/g)].map(([, name]) => name);
      expect(Object.keys(properties), tool.name).toEqual(expect.arrayContaining(named));
      // One that takes a part of what it answers with says so.
      if ("limit" in properties) expect(named, tool.name).toContain("limit");
      expect(tool.askForLess === undefined || named.length > 0, tool.name).toBe(true);
    }
  });

  it.each(["reason", "problems", "own"] as const)(
    "is a refusal too, told in fewer words: %s",
    async (as) => {
      const fits = await answerOf("refuse_at_length", { kilobytes: 500, as });
      expect(fits.bytes).toBeGreaterThan(500 * 1024);
      const before = await bytesAnswered();
      const { answer, bytes } = await answerOf("refuse_at_length", { kilobytes: 513, as });
      expect(answer).toEqual({
        error: {
          code: "unavailable",
          message: expect.stringMatching(
            /^This was refused, and why takes 51\d KB, more than one call may answer with\./,
          ),
          ...(as === "own" ? { retryAfterSeconds: 7 } : {}),
        },
      });
      // What was sent is what the day's budgets count.
      expect(await bytesAnswered()).toBe(before + bytes);
    },
  );

  it("is counted as it is sent, answered or refused", async () => {
    for (const args of [
      { kilobytes: 3 },
      { kilobytes: 513 },
      { kilobytes: "none" },
      { kilobytes: 1, more: 2 },
    ]) {
      const before = await bytesAnswered();
      const { bytes } = await answerOf("write_letters", args);
      expect(await bytesAnswered(), JSON.stringify(args)).toBe(before + bytes);
    }
  });

  it("is a table's description in parts, which hold every field of it", async () => {
    const { admin } = world.clients;
    const { services } = world.server;
    const [orders] = await services.db.select().from(tables).where(eq(tables.name, "orders"));
    if (orders === undefined) throw new Error("No orders");
    const described = async (fieldsFrom?: number) => {
      const { answer, bytes } = await answerOf("describe_table", {
        tableId: orders.id,
        ...(fieldsFrom === undefined ? {} : { fieldsFrom }),
      });
      expect(answer.error).toBeUndefined();
      return { ...(answer as unknown as DescribedTable), bytes };
    };
    // One that fits is described whole, and says nothing of parts.
    const small = await described();
    expect(small).not.toHaveProperty("part");
    expect(small.note).toBe("");

    const now = new Date();
    const wide = Array.from({ length: 600 }, (_, index) => ({
      id: newId(),
      tableId: orders.id,
      name: `wide_${index}`,
      displayName: `Wide ${index}`,
      description: "a".repeat(9_000),
      databaseType: "TEXT",
      baseType: "string" as const,
      position: 1_000 + index,
      nullable: true,
      primaryKey: false,
      edited: [],
      createdAt: now,
      updatedAt: now,
    }));
    const fieldCount = small.data.table.fields.length + wide.length;
    await services.db.insert(fields).values(wide);
    try {
      const names: string[] = [];
      let parts = 0;
      for (let from: number | null | undefined; from !== null; parts++) {
        const { data, part, bytes, note } = await described(from);
        expect(bytes).toBeLessThanOrEqual(WHOLE_BYTES_PER_CALL);
        expect(part).toMatchObject({ fieldsFrom: names.length, fieldCount });
        names.push(...data.table.fields.map((field) => field.name));
        expect(note).toContain(`to ${names.length} of ${fieldCount}.`);
        for (const field of data.table.fields.filter(({ name }) => name.startsWith("wide_"))) {
          expect(field.description).toHaveLength(9_000);
        }
        from = part?.nextFieldsFrom ?? null;
      }
      expect(parts).toBe(2);
      expect(names).toEqual([
        ...small.data.table.fields.map((field) => field.name),
        ...wide.map((field) => field.name),
      ]);
      const past = await answerOf("describe_table", { tableId: orders.id, fieldsFrom: 5_000 });
      expect(past.answer.error?.message).toMatch(/^The table has \d+ fields, counted from 0: /);

      // Where results hold names and structure alone, what is left out takes no room: it is whole.
      await turnOnAgents(admin, { results: "metadata" });
      const named = await described();
      expect(named).not.toHaveProperty("part");
      expect(named.data.table.fields).toHaveLength(names.length);
    } finally {
      await turnOnAgents(admin, { results: "rows" });
      await services.db.delete(fields).where(
        inArray(
          fields.id,
          wide.map((field) => field.id),
        ),
      );
    }
  });

  it("is not a dashboard as large as one may be saved", async () => {
    const board = await handbook("Handbook");
    // Just within `MAX_DASHBOARD_BYTES`, and more than any other tool may answer with.
    const pages = Math.floor(MAX_DASHBOARD_BYTES / 21_000);
    const text = "a".repeat(20_000);
    await world.clients.admin.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: {
        ...documentOf(board),
        cards: Array.from({ length: pages }, (_, index) => ({
          ...at(index),
          kind: "text" as const,
          text,
        })),
      },
    });
    const { answer, bytes } = await answerOf("read_dashboard", { dashboardId: board.id });
    expect(answer).toMatchObject({ note: "" });
    expect(bytes).toBeGreaterThan(ANSWER_BYTES_PER_CALL);
    const { cards } = (answer.data as { dashboard: { cards: { text: string }[] } }).dashboard;
    expect(cards.map((card) => card.text === text)).toEqual(Array(pages).fill(true));
  });

  it("is read a question at a time of a dashboard saved a part at a time", async () => {
    const { admin } = world.clients;
    const letters = "a".repeat(95_000);
    const query: StructuredQuery = {
      ...world.table("orders"),
      stages: [
        {
          custom: [
            { name: "text", expr: call("concat", [lit(letters), lit(letters), col("status")]) },
          ],
          fields: [col("id"), custom("text")],
        },
      ],
    };
    const own = Array.from({ length: 28 }, (_, index) => ({
      id: newId(),
      name: `Letters ${index + 1}`,
      description: "Many letters",
      query,
      visualization: AUTO_VISUALIZATION,
    }));
    const shown = own.map((question, index) => ({
      ...at(index),
      kind: "question" as const,
      questionId: question.id,
      overrides: {},
      wiring: [],
    }));
    const save = async (board: Dashboard, cards: typeof shown, questions: typeof own) =>
      admin.ok(dashboardRoutes.save, {
        params: { id: board.id },
        body: { ...documentOf(board), cards, questions },
      });
    const half = own.length / 2;
    const first = await save(await handbook("Letters"), shown.slice(0, half), own.slice(0, half));
    const board = await save(first, shown, own.slice(half));
    expect(Buffer.byteLength(JSON.stringify(board.questions))).toBeGreaterThan(
      WHOLE_BYTES_PER_CALL,
    );

    /** Every one of its questions by name, in whatever order, and none with its document. */
    const listed = {
      data: {
        dashboard: {
          questions: expect.toSatisfy(
            (questions: Record<string, unknown>[]) =>
              questions.length === own.length &&
              own.every(({ id, name }) =>
                questions.some((each) => each.id === id && each.name === name),
              ) &&
              questions.every(
                (each) => each.query === null && each.description === null && each.drawing === null,
              ),
          ),
        },
      },
    };
    const now = await answerOf("read_dashboard", { dashboardId: board.id });
    expect(now.answer).toMatchObject({
      ...listed,
      note: expect.stringMatching(/left out\. Read each with read_question\.$/),
    });
    const one = await answerOf("read_question", { questionId: own[20]?.id });
    expect(one.answer).toMatchObject({ data: { question: { query } } });

    const past = await answerOf("read_version", {
      kind: "dashboard",
      id: board.id,
      revision: board.revision,
    });
    expect(past.answer).toMatchObject({
      ...listed,
      note: expect.stringMatching(
        /left out\. Read each with read_version, by its id and revision\.$/,
      ),
    });
    const version = await answerOf("read_version", {
      kind: "question",
      id: own[20]?.id,
      revision: 1,
    });
    expect(version.answer).toMatchObject({ data: { question: { query } } });
  });
});

/** A dashboard with nothing on it, in the administrator's own collection. */
async function handbook(name: string): Promise<Dashboard> {
  const { admin } = world.clients;
  const { user } = await admin.me();
  return admin.ok(dashboardRoutes.create, {
    body: { name, collectionId: user.personalCollectionId },
  });
}

/** The nth card's id and place, each under the one before it. */
const at = (index: number) => ({ id: newId(), tabId: null, x: 0, y: 4 * index, w: 12, h: 4 });
