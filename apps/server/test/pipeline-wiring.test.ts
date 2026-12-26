import {
  call,
  col,
  collectionRoutes,
  dashboardRoutes,
  newId,
  type ParameterValues,
  type Query,
  questionRoutes,
  type RunEvent,
  resultRows,
  runRoutes,
  visitorRoutes,
} from "@novi/core";
import { sqlVariableCases } from "@novi/core/fixtures";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions } from "../src/db/schema.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import {
  buildSampleWorld,
  type Person,
  runError,
  runEvents,
  type SampleWorld,
} from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

/**
 * Dashboard filters wired to cards: what a wire must fit when it is saved,
 * who may make one, and how a card answers when its wire stops fitting or
 * its filter needs a value.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
}, 120_000);
afterAll(() => world?.stop());

interface CardSpec {
  id?: string;
  questionId: string;
  wiring: unknown[];
}

const text = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id[0]?.toUpperCase() + id.slice(1),
  slug: id,
  type: "text",
  values: { source: "targets" },
  ...extra,
});

/** Creates a dashboard in `collectionId` and saves it; returns its id, or the refusal. */
async function saveDashboard(
  client: TestClient,
  collectionId: string,
  parameters: unknown[],
  cards: CardSpec[],
): Promise<{ id: string; status: number; error?: { code: string; details?: unknown } }> {
  const created = await client.ok(dashboardRoutes.create, {
    body: { name: "Wired", collectionId },
  });
  const saved = await resave(client, created.id, parameters, cards);
  return { id: created.id, ...saved };
}

async function resave(client: TestClient, id: string, parameters: unknown[], cards: CardSpec[]) {
  const current = await client.ok(dashboardRoutes.get, { params: { id } });
  const result = await client.call(dashboardRoutes.save, {
    params: { id },
    body: {
      revision: current.revision,
      name: current.name,
      description: null,
      parameters: parameters as never,
      tabs: [],
      cards: cards.map((card, index) => ({
        id: card.id ?? newId(),
        tabId: null,
        kind: "question" as const,
        questionId: card.questionId,
        x: index * 4,
        y: 0,
        w: 4,
        h: 4,
        wiring: card.wiring as never,
      })),
    },
  });
  const body = result.body as { error?: { code: string; details?: unknown } };
  return { status: result.status, ...(body.error ? { error: body.error } : {}) };
}

const save = async (name: string, query: Query) =>
  (
    await world.clients.admin.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;

const updateQuestion = async (id: string, query: Query) => {
  const current = await world.clients.admin.ok(questionRoutes.get, { params: { id } });
  await world.clients.admin.ok(questionRoutes.update, {
    params: { id },
    body: { revision: current.revision, query },
  });
};

/** The card's error, or `ok` when it answered. */
function cardOutcome(events: RunEvent[], key: string) {
  const error = events.find((event) => event.type === "error" && event.key === key);
  if (error?.type === "error") return error.error;
  return events.some((event) => event.type === "result" && event.key === key) ? "ok" : "none";
}

const runCards = (dashboardId: string, cardIds: string[], parameters = {}) =>
  runEvents(world.clients.analyst, runRoutes.dashboard, {
    params: { id: dashboardId },
    body: { cardIds, parameters },
  });

describe("wiring a filter to a column one foreign key away", () => {
  // A person's own dashboard, with a card of a question they may see, wired
  // to customers' email through the order's customer. Seeing what is saved is
  // not enough: wiring is part of a query, so it needs `query` on what it reads.
  const emailWire = {
    parameterId: "e",
    target: { type: "column", stage: 0, column: col("email", { via: ["customer_id"] }) },
  };
  const table: [Person, string][] = [
    ["admin", "ok"],
    ["analyst", "ok"],
    ["builder", "ok"],
    ["viewer", "forbidden"],
    ["contentOnly", "forbidden"],
    ["dataOnly", "forbidden"],
    ["nobody", "forbidden"],
  ];
  for (const [who, expected] of table) {
    it(`${who}: ${expected}`, async () => {
      const client = world.clients[who];
      const { collections } = await client.ok(collectionRoutes.tree, {});
      const own = collections.find((collection) => collection.personalOwnerId !== null);
      if (!own) throw new Error(`${who} has no personal collection.`);
      const saved = await saveDashboard(
        client,
        own.id,
        [text("e", { name: "Email" })],
        [{ questionId: world.ids.questions.byStatus, wiring: [emailWire] }],
      );
      expect(saved.error?.code ?? "ok").toBe(expected);
      if (expected !== "ok") return;
      const listed = await client.ok(runRoutes.parameterValues, {
        params: { id: saved.id, parameterId: "e" },
        body: { limit: 1 },
      });
      expect(listed.values).toHaveLength(1);
    });
  }

  it("names the filter it refuses", async () => {
    const { collections } = await world.clients.viewer.ok(collectionRoutes.tree, {});
    const own = collections.find((collection) => collection.personalOwnerId !== null);
    const saved = await saveDashboard(
      world.clients.viewer,
      own?.id ?? "",
      [text("e", { name: "Email" })],
      [{ questionId: world.ids.questions.byStatus, wiring: [emailWire] }],
    );
    expect(saved.error).toMatchObject({ code: "forbidden", details: { parameterId: "e" } });
  });
});

describe("a wire, when it is saved", () => {
  const refusalOf = async (questionId: string, parameter: unknown, target: unknown) =>
    (
      await saveDashboard(
        world.clients.admin,
        world.ids.shared,
        [parameter],
        [{ questionId, wiring: [{ parameterId: "status", target }] }],
      )
    ).error;

  it("must name a column the card's question has", async () => {
    expect(
      await refusalOf(world.ids.questions.byStatus, text("status"), {
        type: "column",
        stage: 0,
        column: col("no_such_column"),
      }),
    ).toMatchObject({ code: "invalid-query", details: { parameterId: "status" } });
    expect(
      await refusalOf(world.ids.questions.byStatus, text("status"), {
        type: "column",
        stage: 3,
        column: col("status"),
      }),
    ).toMatchObject({ code: "invalid-request", details: { parameterId: "status" } });
  });

  it("must fit the filter's type", async () => {
    expect(
      await refusalOf(
        world.ids.questions.byStatus,
        { ...text("status"), type: "number" },
        {
          type: "column",
          stage: 0,
          column: col("status"),
        },
      ),
    ).toMatchObject({ code: "invalid-request", details: { parameterId: "status" } });
  });

  it("must name a tag the SQL has, and a column only of a question built without SQL", async () => {
    expect(
      await refusalOf(world.ids.questions.native, text("status"), { type: "tag", name: "status" }),
    ).toMatchObject({ code: "invalid-request", details: { parameterId: "status" } });
    expect(
      await refusalOf(world.ids.questions.native, text("status"), {
        type: "column",
        stage: 0,
        column: col("status"),
      }),
    ).toMatchObject({ code: "invalid-request", details: { parameterId: "status" } });
    expect(
      await refusalOf(world.ids.questions.byStatus, text("status"), {
        type: "tag",
        name: "status",
      }),
    ).toMatchObject({ code: "invalid-request", details: { parameterId: "status" } });
  });

  it("is kept as it was when unchanged, even once it no longer fits", async () => {
    const question = await save("Statuses", world.table("orders"));
    const cardId = newId();
    const wiring = [
      { parameterId: "status", target: { type: "column", stage: 0, column: col("status") } },
    ];
    const saved = await saveDashboard(
      world.clients.admin,
      world.ids.shared,
      [text("status")],
      [{ id: cardId, questionId: question, wiring }],
    );
    expect(saved.status).toBe(200);
    await updateQuestion(question, world.table("products"));
    // Saving again with the same wire changes nothing about it.
    const again = await resave(
      world.clients.admin,
      saved.id,
      [text("status")],
      [{ id: cardId, questionId: question, wiring }],
    );
    expect(again.status).toBe(200);
    // A changed wire is judged again.
    const changed = await resave(
      world.clients.admin,
      saved.id,
      [text("status")],
      [
        {
          id: cardId,
          questionId: question,
          wiring: [
            {
              parameterId: "status",
              target: { type: "column", stage: 0, column: col("no_such_column") },
            },
          ],
        },
      ],
    );
    expect(changed.error).toMatchObject({
      code: "invalid-query",
      details: { parameterId: "status" },
    });
  });
});

describe("a card whose wire no longer fits", () => {
  /** An optional filter set, cleared, and never set. */
  const states: Record<string, ParameterValues> = {
    set: { status: "Shipped" },
    cleared: { status: null },
    "never set": {},
  };

  it("fails without its column, naming the filter, only while the filter has a value", async () => {
    const question = await save("Statuses, counted", {
      ...world.table("orders"),
      stages: [
        {
          breakouts: [{ name: "status", expr: col("status") }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
      ],
    });
    const cardId = newId();
    const { id } = await saveDashboard(
      world.clients.admin,
      world.ids.shared,
      [text("status")],
      [
        {
          id: cardId,
          questionId: question,
          wiring: [
            { parameterId: "status", target: { type: "column", stage: 0, column: col("status") } },
          ],
        },
      ],
    );
    await updateQuestion(question, {
      ...world.table("products"),
      stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
    });
    expect(cardOutcome(await runCards(id, [cardId], { status: "Shipped" }), cardId)).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/“Status” is wired to something this question no longer has/),
      details: { parameterId: "status" },
    });
    for (const state of ["cleared", "never set"]) {
      expect(cardOutcome(await runCards(id, [cardId], states[state]), cardId), state).toBe("ok");
    }
  });

  it("fails without its step, naming the filter, whether the filter has a value or not", async () => {
    const counted = {
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    };
    const question = await save("Statuses, then a step", {
      ...world.table("orders"),
      stages: [counted, { limit: 10 }],
    });
    const cardId = newId();
    const { id } = await saveDashboard(
      world.clients.admin,
      world.ids.shared,
      [text("status")],
      [
        {
          id: cardId,
          questionId: question,
          wiring: [
            { parameterId: "status", target: { type: "column", stage: 1, column: col("status") } },
          ],
        },
      ],
    );
    expect(cardOutcome(await runCards(id, [cardId], states.set), cardId)).toBe("ok");
    await updateQuestion(question, { ...world.table("orders"), stages: [counted] });
    for (const [state, values] of Object.entries(states)) {
      expect(cardOutcome(await runCards(id, [cardId], values), cardId), state).toMatchObject({
        code: "invalid-query",
        details: { parameterId: "status" },
      });
    }
  });

  it("fails without its tag, naming the filter, whether the filter has a value or not", async () => {
    const tags = [
      {
        name: "status",
        kind: "value" as const,
        type: "text" as const,
      },
    ];
    const question = await save(
      "Orders of a status",
      world.native("SELECT count(*) AS n FROM orders [[WHERE status = {{status}}]]", tags),
    );
    const cardId = newId();
    const { id } = await saveDashboard(
      world.clients.admin,
      world.ids.shared,
      [text("status")],
      [
        {
          id: cardId,
          questionId: question,
          wiring: [{ parameterId: "status", target: { type: "tag", name: "status" } }],
        },
      ],
    );
    expect(cardOutcome(await runCards(id, [cardId], states.cleared), cardId)).toBe("ok");
    await updateQuestion(question, world.native("SELECT count(*) AS n FROM orders"));
    for (const [state, values] of Object.entries(states)) {
      expect(cardOutcome(await runCards(id, [cardId], values), cardId), state).toMatchObject({
        code: "invalid-query",
        details: { parameterId: "status" },
      });
    }
  });
});

describe("the variable of a card's SQL", () => {
  // The web app's tests hold the API in memory to the same cases (`apps/web/test/sql-variables.test.ts`).
  it.each(sqlVariableCases())("$name", async ({ name, text: sql, tag, unset, zero, cleared }) => {
    const question = await save(`A variable ${name}`, world.native(sql, [tag]));
    const cardId = newId();
    const { id } = await saveDashboard(
      world.clients.admin,
      world.ids.shared,
      [{ id: "order", name: "Order", slug: "order", type: "number" }],
      [
        {
          id: cardId,
          questionId: question,
          wiring: [{ parameterId: "order", target: { type: "tag", name: "x" } }],
        },
      ],
    );
    const states = [
      { values: {}, expected: unset },
      { values: { order: 0 }, expected: zero },
      { values: { order: null }, expected: cleared },
    ];
    for (const { values, expected } of states) {
      const events = await runCards(id, [cardId], values);
      const answer = events.find((event) => event.type === "result" && event.key === cardId);
      const outcome =
        answer?.type === "result"
          ? { answer: Number(resultRows(answer.result)[0]?.n) }
          : cardOutcome(events, cardId);
      expect(outcome, JSON.stringify(values)).toMatchObject(
        "refused" in expected
          ? { code: "invalid-query", message: expected.refused }
          : { answer: expected.answer },
      );
    }
  });
});

describe("a card whose SQL compares otherwise than its filter", () => {
  it("runs while nothing is compared, and never as its own comparison under the filter's name", async () => {
    const status = (operator?: "not-equals") => ({
      name: "status",
      kind: "field-filter" as const,
      type: "text" as const,
      ...(operator ? { operator } : {}),
      field: { schema: null, table: "orders", column: "status" },
    });
    const sql = "SELECT count(*) AS n FROM orders WHERE {{status}}";
    const question = await save("Orders by SQL", world.native(sql, [status()]));
    const cardId = newId();
    const card = {
      id: cardId,
      questionId: question,
      wiring: [{ parameterId: "status", target: { type: "tag", name: "status" } }],
    };
    const { id } = await saveDashboard(
      world.clients.admin,
      world.ids.shared,
      [text("status")],
      [card],
    );
    await updateQuestion(question, world.native(sql, [status("not-equals")]));

    const count = async (parameters = {}) => {
      const events = await runCards(id, [cardId], parameters);
      const result = events.find((event) => event.type === "result")?.result;
      return result ? Number(resultRows(result)[0]?.n) : cardOutcome(events, cardId);
    };
    const all = Number(world.sample.prepare("select count(*) as n from orders").get()?.n);
    // Untouched, and cleared.
    expect(await count()).toBe(all);
    expect(await count({ status: null })).toBe(all);
    expect(await count({ status: "Shipped" })).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/“Status” does not fit this card.*ask the dashboard's owner/),
      details: { parameterId: "status" },
    });
    // The wire as it was is kept by a save; one made anew is refused.
    expect((await resave(world.clients.admin, id, [text("status")], [card])).error).toBeUndefined();
    const anew = { ...card, id: newId() };
    expect((await resave(world.clients.admin, id, [text("status")], [anew])).error).toMatchObject({
      code: "invalid-request",
      details: { parameterId: "status" },
    });
  });

  it("keeps a wire a later change made unfit, runs it where a value fits, and holds a change of it to the rule", async () => {
    const { admin } = world.clients;
    const status = (extra = {}) => ({
      name: "status",
      kind: "field-filter" as const,
      type: "text" as const,
      field: { schema: null, table: "orders", column: "status" },
      ...extra,
    });
    const sql = "SELECT count(*) AS n FROM orders WHERE {{status}}";
    const question = await save("Statuses", world.native(sql, [status({ multiple: true })]));
    const cardId = newId();
    const wire = { parameterId: "status", target: { type: "tag", name: "status" } };
    const card = { id: cardId, questionId: question, wiring: [wire] };
    const several = text("status", { multiple: true });
    const { id } = await saveDashboard(admin, world.ids.shared, [several], [card]);
    await updateQuestion(question, world.native(sql, [status()]));

    const run = async (status: string[]) =>
      cardOutcome(await runCards(id, [cardId], { status }), cardId);
    // A save of something else about the same dashboard, the filter's name included.
    const renamed = { ...several, name: "Order status" };
    expect((await resave(admin, id, [renamed], [card])).error).toBeUndefined();
    expect(await run(["Shipped"])).toBe("ok");
    expect(await run(["Shipped", "Completed"])).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/^This card takes one value of the filter “Order status”/),
      details: { parameterId: "status" },
    });
    for (const [parameters, cards] of [
      // Made again, on a card of its own; and changed in what it asks.
      [[renamed], [{ ...card, id: newId() }]],
      [[{ ...renamed, operator: "contains" }], [card]],
    ] as const) {
      expect((await resave(admin, id, [...parameters], [...cards])).error).toMatchObject({
        code: "invalid-request",
        details: { parameterId: "status" },
      });
    }
    // Let it take one value, and the wire fits again.
    expect((await resave(admin, id, [text("status")], [{ ...card, id: newId() }])).error).toBe(
      undefined,
    );
  });
});

describe("a SQL variable no value fits", () => {
  const period = "2025-01-01~2025-01-31";
  const created = { schema: null, table: "orders", column: "created_at" };
  const when = { name: "x", type: "date-range" as const, default: [period] };
  const cases: [string, Extract<Query, { type: "native" }>["tags"][number], string, RegExp][] = [
    [
      "numbers with a comparison of text",
      {
        name: "x",
        kind: "field-filter",
        type: "number",
        operator: "contains",
        default: 1,
        field: { ...created, column: "id" },
      },
      "operator",
      /^X cannot compare values this way/,
    ],
    [
      "a period with less than",
      { ...when, kind: "field-filter", operator: "less-than", field: created },
      "operator",
      /^X cannot compare values this way/,
    ],
    [
      "a period as a plain value",
      { ...when, kind: "value" },
      "type",
      /^X cannot take a range of dates as a value/,
    ],
  ];

  it.each(cases)("is refused by a save, a wire, and a run: %s", async (_, tag, place, said) => {
    const { admin, analyst } = world.clients;
    const sql = "SELECT count(*) AS n FROM orders WHERE {{x}}";
    const query = world.native(sql, [tag]);
    const body = { name: "Unfit", collectionId: world.ids.shared, query };
    const refusal = await admin.fails(questionRoutes.create, { body }, "invalid-request");
    expect(refusal.details).toMatchObject({
      issues: [{ path: `body.query.tags.0.${place}`, message: expect.stringMatching(said) }],
    });

    // One stored before opens, and says the same at its first run and to a filter.
    const plain = { name: "x", kind: "value" as const, type: "text" as const };
    const id = await save("Stored unfit", world.native(sql, [plain]));
    await world.server.services.db.update(questions).set({ query }).where(eq(questions.id, id));
    expect((await analyst.ok(questionRoutes.get, { params: { id } })).query).toEqual(query);
    expect(await runError(analyst, runRoutes.question, { params: { id }, body: {} })).toMatchObject(
      { message: expect.stringMatching(said) },
    );
    const filter = { id: "f", name: "Filter", slug: "f", type: tag.type };
    const card = {
      questionId: id,
      wiring: [{ parameterId: "f", target: { type: "tag", name: "x" } }],
    };
    expect((await saveDashboard(admin, world.ids.shared, [filter], [card])).error).toMatchObject({
      code: "invalid-request",
      details: { parameterId: "f" },
    });
  });
});

describe("a filter that needs a value", () => {
  it("fails the cards wired to it, naming it, until it has one; others run", async () => {
    const wired = newId();
    const other = newId();
    const { id } = await saveDashboard(
      world.clients.admin,
      world.ids.shared,
      [text("status", { required: true })],
      [
        {
          id: wired,
          questionId: world.ids.questions.byStatus,
          wiring: [
            { parameterId: "status", target: { type: "column", stage: 0, column: col("status") } },
          ],
        },
        { id: other, questionId: world.ids.questions.plainOrders, wiring: [] },
      ],
    );
    // Blanks are no value either, one by itself or a list of them.
    for (const values of [{}, { status: null }, { status: " " }, { status: ["", " "] }]) {
      const events = await runCards(id, [wired, other], values);
      expect(cardOutcome(events, wired), JSON.stringify(values)).toMatchObject({
        code: "invalid-request",
        message: "Status needs a value.",
        details: { parameterId: "status" },
      });
      expect(cardOutcome(events, other)).toBe("ok");
    }
    expect(cardOutcome(await runCards(id, [wired], { status: "Shipped" }), wired)).toBe("ok");
  });

  it("is not opened by a range with neither end, asked by someone signed in or a visitor", async () => {
    const { admin } = world.clients;
    const cardId = newId();
    const range = (from: string | null, to: string | null) => ({
      type: "absolute" as const,
      from,
      to,
    });
    const { id } = await saveDashboard(
      admin,
      world.ids.shared,
      [
        {
          id: "period",
          name: "Period",
          slug: "period",
          type: "date-range",
          required: true,
          default: range("2000-01-01", null),
        },
      ],
      [
        {
          id: cardId,
          questionId: world.ids.questions.plainOrders,
          wiring: [
            {
              parameterId: "period",
              target: { type: "column", stage: 0, column: col("created_at") },
            },
          ],
        },
      ],
    );
    await sharing(admin);
    const link = await makeLink(admin, { kind: "dashboard", id });
    const visitor = world.server.client();
    const page = await visitor.ok(visitorRoutes.page, {}, link.options);
    const visited = (period: ReturnType<typeof range>) =>
      visitor.call(
        visitorRoutes.run,
        {
          body: {
            publicationId: page.publicationId,
            cardId: page.cards[0]?.id ?? "",
            parameters: { period },
          },
        },
        link.options,
      );

    for (const period of [range(null, null), range("", " ")]) {
      expect(cardOutcome(await runCards(id, [cardId], { period }), cardId)).toMatchObject({
        code: "invalid-query",
        message: "Period: Choose at least one end of the range.",
        details: { parameterId: "period" },
      });
      expect(await visited(period)).toMatchObject({
        status: 400,
        body: {
          error: {
            code: "invalid-request",
            message: "Choose a question and filter values from this page.",
          },
        },
      });
    }
    const since = range("2001-01-01", null);
    expect(cardOutcome(await runCards(id, [cardId], { period: since }), cardId)).toBe("ok");
    expect((await visited(since)).status).toBe(200);
  });

  it("of a SQL question's tag fails the question, naming the tag, unless it has a default", async () => {
    const tag = {
      name: "status",
      displayName: "Status",
      kind: "field-filter" as const,
      type: "text" as const,
      required: true,
      field: { schema: null, table: "orders", column: "status" },
    };
    const question = await save(
      "Orders of a required status",
      world.native("SELECT count(*) AS n FROM orders WHERE {{status}}", [tag]),
    );
    for (const body of [{}, { parameters: { status: [""] } }]) {
      expect(
        await runError(world.clients.analyst, runRoutes.question, {
          params: { id: question },
          body,
        }),
      ).toMatchObject({
        code: "invalid-request",
        message: "Status needs a value.",
        details: { tag: "status" },
      });
    }
    // Wired to a dashboard filter, the refusal names the filter too.
    const cardId = newId();
    const { id } = await saveDashboard(
      world.clients.admin,
      world.ids.shared,
      [text("status")],
      [
        {
          id: cardId,
          questionId: question,
          wiring: [{ parameterId: "status", target: { type: "tag", name: "status" } }],
        },
      ],
    );
    expect(cardOutcome(await runCards(id, [cardId]), cardId)).toMatchObject({
      details: { tag: "status", parameterId: "status" },
    });
    await updateQuestion(
      question,
      world.native("SELECT count(*) AS n FROM orders WHERE {{status}}", [
        { ...tag, default: "Shipped" },
      ]),
    );
    expect(cardOutcome(await runCards(id, [cardId]), cardId)).toBe("ok");
  });
});
