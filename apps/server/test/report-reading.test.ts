import {
  call,
  col,
  dashboardRoutes,
  type HistoryTarget,
  newId,
  type ParameterValues,
  questionRoutes,
  runRoutes,
  type StructuredQuery,
  valueAt,
} from "@novi/core";
import { expect, it } from "vitest";
import { sameReportAccess } from "../src/access/report.ts";
import { queryExecutions } from "../src/db/schema.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { reportMessage } from "../src/subscriptions/message.ts";
import { type Answer, type PictureRequest, Pictures } from "../src/subscriptions/pictures.ts";
import { buildCombinedWorld } from "./support/combined-world.ts";
import "./support/drawing.ts";
import { sampleWorld } from "./support/sample-copies.ts";
import { runResult } from "./support/sample-world.ts";
import type { TestClient, TestServer } from "./support/server.ts";

async function read(
  server: TestServer,
  client: TestClient,
  item: HistoryTarget,
  parameters: ParameterValues = {},
) {
  const { services, clock } = server;
  const user = await loadUserSubject(services.db, (await client.me()).user.id, null);
  if (!user) throw new Error();
  const signal = new AbortController().signal;
  const pictures = new Pictures(signal);
  try {
    const result = await reportMessage(
      services,
      user,
      {
        version: 1,
        channel: "test",
        item,
        people: [user.userId],
        groups: [],
        tabId: null,
        schedule: { frequency: "hourly", minute: 5 },
        parameters,
        csv: item.kind === "question",
      },
      "Owner",
      newId(),
      clock.now().getTime(),
      signal,
      pictures,
    );
    if (result.kind !== "read") throw new Error(result.kind);
    expect(await sameReportAccess(services.db, user, item, result.access)).toBe(true);
    return result.report.parts;
  } finally {
    await pictures.close();
  }
}

// These fixtures have two simple columns, names and whole counts.
async function compare(server: TestServer, client: TestClient, id: string) {
  const result = await runResult(client, runRoutes.question, { params: { id }, body: {} });
  const parts = await read(server, client, { kind: "question", id });
  const rows = Array.from({ length: result.rowCount }, (_, i) =>
    result.data.map((column) => String(valueAt(column, i) ?? "")),
  );
  const csv = parts.find((part) => part.kind === "csv");
  expect(csv?.content.toString().trim().split("\r\n").slice(1).sort()).toEqual(
    rows.map((r) => r.join(",")).sort(),
  );
  const table = parts.find((part) => part.kind === "table");
  if (table)
    expect(
      table.lines.slice(1).map((row) => row.map((value) => value.replaceAll(",", ""))),
    ).toEqual(rows);
  return parts;
}

it("reads the same rows and CSV as opening a question, including saved and SQL inputs", async () => {
  const w = await sampleWorld();
  try {
    for (const name of ["byStatus", "onByStatus", "onNative"] as const)
      await compare(w.server, w.clients.viewer, w.ids.questions[name]);
  } finally {
    await w.stop();
  }
});

it("binds a saved dashboard value to its SQL variable for the recipient", async () => {
  const w = await sampleWorld();
  try {
    const { admin, viewer } = w.clients;
    const collectionId = w.ids.shared;
    const query = w.native("select count(*) as n from orders where status = {{status}}", [
      { name: "status", kind: "value", type: "text" },
    ]);
    const q = await admin.ok(questionRoutes.create, {
      body: { name: "Totals", collectionId, query, visualization: { type: "table", settings: {} } },
    });
    const d = await admin.ok(dashboardRoutes.create, { body: { name: "Orders", collectionId } });
    await admin.ok(dashboardRoutes.save, {
      params: { id: d.id },
      body: {
        name: d.name,
        revision: d.revision,
        description: null,
        tabs: [],
        questions: [],
        parameters: [{ id: "plan", name: "Order status", slug: "plan", type: "text" }],
        cards: [
          {
            id: newId(),
            kind: "question",
            tabId: null,
            x: 0,
            y: 0,
            w: 8,
            h: 6,
            questionId: q.id,
            wiring: [{ parameterId: "plan", target: { type: "tag", name: "status" } }],
          },
        ],
      },
    });
    const parts = await read(
      w.server,
      viewer,
      { kind: "dashboard", id: d.id },
      { plan: "Shipped" },
    );
    const expected = w.sample
      .prepare("select count(*) as n from orders where status = ?")
      .get("Shipped");
    expect(parts.find((p) => p.kind === "table")?.lines[1]).toEqual([String(expected?.n)]);
  } finally {
    await w.stop();
  }
});

it("says which filter a scheduled card could not take, and reads the card without a value", async () => {
  const w = await sampleWorld();
  try {
    const { admin, viewer } = w.clients;
    const collectionId = w.ids.shared;
    const status = (operator?: "not-equals") =>
      w.native("select count(*) as n from orders where {{status}}", [
        {
          name: "status",
          kind: "field-filter",
          type: "text",
          ...(operator ? { operator } : {}),
          field: { schema: null, table: "orders", column: "status" },
        },
      ]);
    const visualization = { type: "table", settings: {} };
    const make = (name: string, query: ReturnType<typeof status>) =>
      admin.ok(questionRoutes.create, { body: { name, collectionId, query, visualization } });
    const wired = await make("Wired", status());
    const apart = await make("Apart", w.native("select 7 as n"));
    const d = await admin.ok(dashboardRoutes.create, { body: { name: "Orders", collectionId } });
    await admin.ok(dashboardRoutes.save, {
      params: { id: d.id },
      body: {
        name: d.name,
        revision: d.revision,
        description: null,
        tabs: [],
        questions: [],
        parameters: [{ id: "plan", name: "Order status", slug: "plan", type: "text" }],
        cards: [wired, apart].map((question, y) => ({
          id: newId(),
          kind: "question" as const,
          tabId: null,
          x: 0,
          y: y * 6,
          w: 8,
          h: 6,
          questionId: question.id,
          wiring:
            question === wired
              ? [{ parameterId: "plan", target: { type: "tag" as const, name: "status" } }]
              : [],
        })),
      },
    });
    // The SQL turned its comparison round since the wire was made.
    await admin.ok(questionRoutes.update, {
      params: { id: wired.id },
      body: { revision: wired.revision, query: status("not-equals") },
    });
    const item = { kind: "dashboard" as const, id: d.id };
    // A report writes its numbers as the page does, in groups of three digits.
    const all = w.sample.prepare("select printf('%,d', count(*)) as n from orders").get();
    const tables = (parts: Awaited<ReturnType<typeof read>>) =>
      parts.flatMap((part) => (part.kind === "table" ? [part.lines[1]] : []));
    expect(tables(await read(w.server, viewer, item))).toEqual([[String(all?.n)], ["7"]]);
    const parts = await read(w.server, viewer, item, { plan: "Shipped" });
    expect(tables(parts)).toEqual([["7"]]);
    expect(parts).toContainEqual({
      kind: "text",
      text: "The filter “Order status” could not be applied to this question, so it did not run. The dashboard's owner can mend it.",
    });
  } finally {
    await w.stop();
  }
});

it("says under a card's title which filter a value is missing for, runs nothing for it, and names no variable", async () => {
  const w = await sampleWorld();
  try {
    const { admin, viewer } = w.clients;
    const collectionId = w.ids.shared;
    const q = await admin.ok(questionRoutes.create, {
      body: {
        name: "Totals",
        collectionId,
        query: w.native("select count(*) as n from orders where status = {{order_state}}", [
          { name: "order_state", kind: "value", type: "text" },
        ]),
        visualization: { type: "table", settings: {} },
      },
    });
    const d = await admin.ok(dashboardRoutes.create, { body: { name: "Orders", collectionId } });
    const card = (title: string, y: number, questionId: string, wired: boolean) => ({
      id: newId(),
      kind: "question" as const,
      tabId: null,
      x: 0,
      y,
      w: 8,
      h: 6,
      questionId,
      overrides: { title },
      wiring: wired
        ? [{ parameterId: "plan", target: { type: "tag" as const, name: "order_state" } }]
        : [],
    });
    await admin.ok(dashboardRoutes.save, {
      params: { id: d.id },
      body: {
        name: d.name,
        revision: d.revision,
        description: null,
        tabs: [],
        questions: [],
        parameters: [{ id: "plan", name: "Plan", slug: "plan", type: "text" }],
        cards: [
          card("Wired", 0, q.id, true),
          card("Alone", 6, q.id, false),
          card("Whole", 12, w.ids.questions.byStatus, false),
        ],
      },
    });
    const runs = async () =>
      (await w.server.services.db.select().from(queryExecutions)).filter(
        (row) => row.questionId === q.id,
      ).length;
    const item = { kind: "dashboard" as const, id: d.id };
    const parts = await read(w.server, viewer, item);
    expect(parts.slice(0, 4)).toEqual([
      { kind: "heading", text: "Wired" },
      { kind: "text", text: "“Plan” needs a value for this question to run." },
      { kind: "heading", text: "Alone" },
      { kind: "text", text: "This question needs a value nobody set here." },
    ]);
    expect(parts.length).toBeGreaterThan(4);
    expect(JSON.stringify(parts)).not.toMatch(/order.state/i);
    expect(await runs()).toBe(0);
    await read(w.server, viewer, item, { plan: "Shipped" });
    expect(await runs()).toBe(1);
  } finally {
    await w.stop();
  }
});

it("keeps the same per-person totals and CSV across two data sources", async () => {
  const w = await buildCombinedWorld();
  try {
    const query: StructuredQuery = {
      ...w.table("shop", "orders"),
      stages: [
        {
          joins: [
            {
              alias: "c",
              strategy: "left",
              source: w.joined("copy", "customers"),
              on: call("=", [col("customer_id"), col("id", { join: "c" })]),
            },
          ],
          breakouts: [{ name: "country", expr: col("country", { join: "c" }) }],
          aggregations: [{ name: "count", expr: call("count", []) }],
          orderBy: [{ by: { type: "output", name: "country" }, direction: "asc" }],
        },
      ],
    };
    const q = await w.clients.admin.ok(questionRoutes.create, {
      body: {
        name: "Combined",
        collectionId: w.ids.shared,
        query,
        visualization: { type: "table", settings: {} },
      },
    });
    for (const client of [w.clients.viewer, w.clients.regional])
      expect((await compare(w.server, client, q.id))[0]?.kind).toBe("table");
  } finally {
    await w.stop();
  }
});

it("finishes a matching run for every reader before looking up a shared picture", async () => {
  const w = await sampleWorld();
  const { services, clock } = w.server;
  const id = w.ids.questions.byStatus;
  const signal = new AbortController().signal;
  const sending = newId();
  const answers: Answer[] = [];
  const observations: boolean[] = [];
  let userId = "";
  class Observed extends Pictures {
    override async answer(input: PictureRequest) {
      const rows = (await services.db.select().from(queryExecutions)).filter(
        (row) => row.context === "subscription" && row.userId === userId && row.questionId === id,
      );
      const [run] = rows;
      observations.push(
        rows.length === 1 && run?.id === input.result.runId && run?.errorCode === null,
      );
      const part = await super.answer(input);
      answers.push(part);
      return part;
    }
  }
  const pictures = new Observed(signal);
  try {
    for (const client of [
      w.clients.builder,
      w.clients.regionalLifted,
      w.clients.regional,
      w.clients.regionalUnion,
    ]) {
      userId = (await client.me()).user.id;
      const person = await loadUserSubject(services.db, userId, null);
      if (!person) throw new Error();
      const result = await reportMessage(
        services,
        person,
        {
          version: 1,
          item: { kind: "question", id },
          channel: "test",
          people: [userId],
          groups: [],
          parameters: {},
          csv: false,
          tabId: null,
          schedule: { frequency: "hourly", minute: 5 },
        },
        "Owner",
        sending,
        clock.now().getTime(),
        signal,
        pictures,
      );
      expect(result.report?.parts[0]?.kind).toBe("picture");
    }
    expect(observations).toEqual([true, true, true, true]);
    expect(answers[0]).toBe(answers[1]);
    expect(answers[0]).not.toBe(answers[2]);
    expect(answers[2]).not.toBe(answers[3]);
  } finally {
    await pictures.close();
    await w.stop();
  }
});
