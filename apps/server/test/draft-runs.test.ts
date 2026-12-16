import {
  AUTO_VISUALIZATION,
  type CardWiring,
  call,
  col,
  collectionRoutes,
  type DraftRunCard,
  dashboardRoutes,
  lit,
  metadataRoutes,
  newId,
  type OwnedQuestion,
  type Parameter,
  type ParameterValues,
  type Query,
  type RunEvent,
  resultRows,
  runRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryExecutions } from "../src/db/schema.ts";
import {
  buildSampleWorld,
  type Person,
  runEvents,
  type SampleWorld,
} from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";
import { readField } from "./support/tables.ts";

/**
 * A run of a dashboard's draft (`runRoutes.dashboard` with `draft`): the
 * editor's cards as the draft holds them, with the draft's filters through
 * their wiring. Who may run one, how each card is judged, and that a wire
 * the draft holds is held to what saving it would be held to: its refusal
 * is the save's, in the same words, and nothing of its card runs.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
}, 120_000);
afterAll(() => world?.stop());

const text = (id: string, name: string): Parameter => ({ id, name, slug: id, type: "text" });
const dateRange = (id: string, name: string): Parameter => ({
  id,
  name,
  slug: id,
  type: "date-range",
});

const statusWire: CardWiring = {
  parameterId: "status",
  target: { type: "column", stage: 0, column: col("status") },
};
const createdWire: CardWiring = {
  parameterId: "created",
  target: { type: "column", stage: 0, column: col("created_at") },
};
const countryWire: CardWiring = {
  parameterId: "country",
  target: { type: "column", stage: 0, column: col("country", { via: ["customer_id"] }) },
};

/** A card of a draft, as the run takes it and as the save takes it. */
interface DraftCard {
  id: string;
  questionId: string;
  query?: Query;
  wiring: CardWiring[];
}

async function ownCollection(client: TestClient): Promise<string> {
  const { collections } = await client.ok(collectionRoutes.tree, {});
  const own = collections.find((collection) => collection.personalOwnerId !== null);
  if (!own) throw new Error("No personal collection.");
  return own.id;
}

/** Makes a dashboard in `collectionId` and saves `cards` on it as `saver`; returns its id. */
async function dashboardWith(
  saver: TestClient,
  collectionId: string,
  parameters: Parameter[],
  cards: DraftCard[],
  questions: OwnedQuestion[] = [],
): Promise<string> {
  const created = await saver.ok(dashboardRoutes.create, {
    body: { name: `Draft ${newId().slice(-6)}`, collectionId },
  });
  const error = await save(saver, created.id, parameters, cards, questions);
  if (error) throw new Error(`The save was refused: ${JSON.stringify(error)}`);
  return created.id;
}

/** Saves a document of these cards over the dashboard as read now; the refusal, or null. */
async function save(
  client: TestClient,
  id: string,
  parameters: Parameter[],
  cards: DraftCard[],
  questions?: OwnedQuestion[],
): Promise<unknown> {
  const read = await world.clients.admin.call(dashboardRoutes.get, { params: { id } });
  const current =
    read.status === 200
      ? (read.body as { revision: number; name: string })
      : { revision: 1, name: "Draft" };
  const result = await client.call(dashboardRoutes.save, {
    params: { id },
    body: {
      revision: current.revision,
      name: current.name,
      description: null,
      parameters,
      tabs: [],
      cards: cards.map((card, index) => ({
        id: card.id,
        tabId: null,
        kind: "question" as const,
        questionId: card.questionId,
        x: (index % 6) * 4,
        y: Math.floor(index / 6) * 4,
        w: 4,
        h: 4,
        wiring: card.wiring,
      })),
      ...(questions ? { questions } : {}),
    },
  });
  return result.status === 200 ? null : (result.body as { error: unknown }).error;
}

/** Runs cards of a draft; the events. */
function draftRun(
  client: TestClient,
  id: string,
  parameters: Parameter[],
  cards: DraftCard[],
  values: ParameterValues = {},
  cardIds = cards.map((card) => card.id),
): Promise<RunEvent[]> {
  const sent: DraftRunCard[] = cards.map((card) => ({
    id: card.id,
    questionId: card.questionId,
    ...(card.query ? { query: card.query } : {}),
    wiring: card.wiring,
  }));
  return runEvents(client, runRoutes.dashboard, {
    params: { id },
    body: { cardIds, parameters: values, draft: { parameters, cards: sent } },
  });
}

/** A card's outcome: its rows, or its error. */
function outcome(events: RunEvent[], key: string) {
  const error = events.find((event) => event.type === "error" && event.key === key);
  if (error?.type === "error") return { error: error.error };
  const result = events.find((event) => event.type === "result" && event.key === key);
  if (result?.type === "result") {
    return { rows: resultRows(result.result).map((row) => Object.values(row)) };
  }
  return { none: true };
}

/** The refusal of the whole run: an error with no card's key. */
function wholeRefusal(events: RunEvent[]) {
  const error = events.find((event) => event.type === "error" && event.key === undefined);
  return error?.type === "error" ? error.error : null;
}

/** Orders by status in the sample, of customers in `countries` when given. */
function ordersByStatus(where: { status?: string; countries?: string[] } = {}) {
  const clauses: string[] = [];
  const args: string[] = [];
  if (where.status !== undefined) {
    clauses.push("o.status = ?");
    args.push(where.status);
  }
  if (where.countries) {
    clauses.push(`c.country IN (${where.countries.map(() => "?").join(", ")})`);
    args.push(...where.countries);
  }
  const sql = `SELECT o.status AS status, count(*) AS count FROM orders o LEFT JOIN customers c ON c.id = o.customer_id ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""} GROUP BY o.status ORDER BY o.status`;
  return world.sample
    .prepare(sql)
    .all(...args)
    .map((row) => {
      const { status, count } = row as { status: string; count: number };
      return [status, Number(count)];
    });
}

const sortedRows = (rows: unknown[][]) =>
  rows
    .map((row) => [row[0], Number(row[1])])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));

/** How many runs were recorded for a dashboard. */
async function recordedRuns(dashboardId: string): Promise<number> {
  const rows = await world.server.services.db
    .select({ id: queryExecutions.id })
    .from(queryExecutions)
    .where(eq(queryExecutions.dashboardId, dashboardId));
  return rows.length;
}

describe("who may run a draft", () => {
  // The shared dashboard: viewers may see it, analysts may edit it.
  const parameters = [text("status", "Status"), dateRange("created", "Created")];
  const cards = (): DraftCard[] => [
    {
      id: world.ids.cards.byStatus,
      questionId: world.ids.questions.byStatus,
      wiring: [statusWire],
    },
  ];
  const table: [Person, string][] = [
    ["admin", "ok"],
    ["analyst", "ok"],
    ["builder", "forbidden"],
    ["viewer", "forbidden"],
    ["contentOnly", "forbidden"],
    ["dataOnly", "not-found"],
    ["nobody", "not-found"],
  ];
  for (const [who, expected] of table) {
    it(`${who}: ${expected}, as saving the draft is`, async () => {
      const client = world.clients[who];
      const events = await draftRun(client, world.ids.dashboard, parameters, cards());
      const refused = wholeRefusal(events);
      expect(refused?.code ?? "ok").toBe(expected);
      if (refused) {
        // The save of the same draft is refused alike, in the same words.
        const saved = await save(client, world.ids.dashboard, parameters, cards());
        expect(saved).toEqual(refused);
        expect(events.filter((event) => event.type === "result")).toEqual([]);
      } else {
        expect(outcome(events, world.ids.cards.byStatus)).toMatchObject({
          rows: expect.anything(),
        });
      }
    });
  }

  it("a draft of a dashboard not saved yet: one that does not exist, as for the save", async () => {
    const id = newId();
    const events = await draftRun(world.clients.analyst, id, parameters, cards());
    const refused = wholeRefusal(events);
    expect(refused).toMatchObject({ code: "not-found" });
    expect(await save(world.clients.analyst, id, parameters, cards())).toEqual(refused);
    // Alike for a dashboard that is there and that the person may not see.
    const hidden = await dashboardWith(world.clients.admin, world.ids.finance, parameters, []);
    const unseen = wholeRefusal(await draftRun(world.clients.builder, hidden, parameters, cards()));
    expect(unseen).toEqual(refused);
  });
});

describe("the draft's filters reach every card through its wiring", () => {
  it("a new filter, a new wire, and a changed wire on a saved card filter it before the save", async () => {
    const analyst = world.clients.analyst;
    const byStatus = world.ids.questions.byStatus;
    const id = await dashboardWith(
      analyst,
      world.ids.shared,
      [text("status", "Status")],
      [{ id: newId(), questionId: byStatus, wiring: [statusWire] }],
    );
    const stored = await analyst.ok(dashboardRoutes.get, { params: { id } });
    const cardId = stored.cards[0]?.id ?? "";
    // The draft adds a country filter, wires it to the saved card, and adds a card of another
    // question wired to both.
    const parameters = [text("status", "Status"), text("country", "Country")];
    const added = newId();
    const draft: DraftCard[] = [
      { id: cardId, questionId: byStatus, wiring: [statusWire, countryWire] },
      { id: added, questionId: world.ids.questions.byCountryVia, wiring: [countryWire] },
    ];
    const events = await draftRun(analyst, id, parameters, draft, {
      status: "Shipped",
      country: "Sweden",
    });
    expect(sortedRows(outcome(events, cardId).rows ?? [])).toEqual(
      ordersByStatus({ status: "Shipped", countries: ["Sweden"] }),
    );
    const byCountry = outcome(events, added).rows ?? [];
    expect(byCountry.map((row) => row[0])).toEqual(["Sweden"]);

    // Nothing was saved: the dashboard's own run has no country filter.
    const saved = await runEvents(analyst, runRoutes.dashboard, {
      params: { id },
      body: { cardIds: [cardId], parameters: { country: "Sweden" } },
    });
    expect(wholeRefusal(saved)).toMatchObject({ code: "invalid-request" });
  });

  it("a question of the draft runs its query as the person composed it, with its wiring", async () => {
    const analyst = world.clients.analyst;
    const ownId = newId();
    const query: Query = {
      ...world.table("orders"),
      stages: [
        {
          breakouts: [{ name: "status", expr: col("status") }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
      ],
    };
    const own: OwnedQuestion = {
      id: ownId,
      name: "Own orders",
      description: null,
      query,
      visualization: AUTO_VISUALIZATION,
    };
    const cardId = newId();
    const id = await dashboardWith(
      analyst,
      world.ids.shared,
      [text("status", "Status")],
      [{ id: cardId, questionId: ownId, wiring: [statusWire] }],
      [own],
    );
    // The draft changes the question's query to count orders by status of one country.
    const changed: Query = {
      ...query,
      stages: [
        {
          ...query.stages[0],
          filters: [call("=", [col("country", { via: ["customer_id"] }), lit("India")])],
        },
      ],
    } as Query;
    const events = await draftRun(
      analyst,
      id,
      [text("status", "Status")],
      [{ id: cardId, questionId: ownId, query: changed, wiring: [statusWire] }],
      { status: "Shipped" },
    );
    expect(sortedRows(outcome(events, cardId).rows ?? [])).toEqual(
      ordersByStatus({ status: "Shipped", countries: ["India"] }),
    );
    // Someone who may only see data may not run a query of the draft: it is composed.
    const viewersOwn = await ownCollection(world.clients.viewer);
    const theirs = await dashboardWith(world.clients.admin, viewersOwn, [], []);
    const composed = newId();
    const refused = await draftRun(
      world.clients.viewer,
      theirs,
      [],
      [{ id: composed, questionId: newId(), query: changed, wiring: [] }],
    );
    expect(outcome(refused, composed)).toMatchObject({ error: { code: "forbidden" } });
  });
});

describe("each wire the draft holds that is not the stored card's own", () => {
  it("someone who may see a question but not query it: the stored wire runs, a new one is refused as the save refuses it", async () => {
    const viewer = world.clients.viewer;
    const cardId = newId();
    const parameters = [text("status", "Status"), dateRange("created", "Created")];
    // An administrator wired the card; the viewer's own dashboard.
    const id = await dashboardWith(world.clients.admin, await ownCollection(viewer), parameters, [
      { id: cardId, questionId: world.ids.questions.byStatus, wiring: [statusWire] },
    ]);
    const kept = await draftRun(
      viewer,
      id,
      parameters,
      [{ id: cardId, questionId: world.ids.questions.byStatus, wiring: [statusWire] }],
      { status: "Shipped" },
    );
    expect(sortedRows(outcome(kept, cardId).rows ?? [])).toEqual(
      ordersByStatus({ status: "Shipped" }),
    );

    const draft: DraftCard[] = [
      { id: cardId, questionId: world.ids.questions.byStatus, wiring: [statusWire, createdWire] },
    ];
    const refused = outcome(await draftRun(viewer, id, parameters, draft), cardId);
    expect(refused).toMatchObject({
      error: { code: "forbidden", details: { parameterId: "created" } },
    });
    expect(await save(viewer, id, parameters, draft)).toEqual(refused.error);

    // The same wire on another card of the same question is not the stored card's own.
    const moved: DraftCard[] = [
      { id: newId(), questionId: world.ids.questions.byStatus, wiring: [statusWire] },
    ];
    const other = outcome(await draftRun(viewer, id, parameters, moved), moved[0]?.id ?? "");
    expect(other).toMatchObject({
      error: { code: "forbidden", details: { parameterId: "status" } },
    });
    expect(await save(viewer, id, parameters, moved)).toEqual(other.error);

    // A filter's type changed in the draft makes its wires new.
    const retyped = [{ ...dateRange("status", "Status") }, dateRange("created", "Created")];
    const changed = outcome(
      await draftRun(viewer, id, retyped, [
        { id: cardId, questionId: world.ids.questions.byStatus, wiring: [statusWire] },
      ]),
      cardId,
    );
    expect(changed).toMatchObject({ error: { details: { parameterId: "status" } } });
  });

  it("a wire to a column of a table the person may not see: refused as the save refuses it, the same whether the column is there or not", async () => {
    const who = world.clients.ordersOnly;
    const cardId = newId();
    const parameters = [text("country", "Country")];
    const id = await dashboardWith(world.clients.admin, await ownCollection(who), parameters, [
      { id: cardId, questionId: world.ids.questions.byStatus, wiring: [] },
    ]);
    const draft: DraftCard[] = [
      { id: cardId, questionId: world.ids.questions.byStatus, wiring: [countryWire] },
    ];
    const refused = outcome(
      await draftRun(who, id, parameters, draft, { country: "Sweden" }),
      cardId,
    );
    expect(refused).toMatchObject({ error: { details: { parameterId: "country" } } });
    expect(await save(who, id, parameters, draft)).toEqual(refused.error);

    const nowhere: CardWiring = {
      parameterId: "country",
      target: { type: "column", stage: 0, column: col("no_such_column", { via: ["customer_id"] }) },
    };
    const missing = outcome(
      await draftRun(who, id, parameters, [
        { id: cardId, questionId: world.ids.questions.byStatus, wiring: [nowhere] },
      ]),
      cardId,
    );
    expect(missing).toEqual(refused);
  });

  it("a question of the dashboard's own whose query the draft changes: each of its wires is judged with the new query, by the run and the save alike", async () => {
    const analyst = world.clients.analyst;
    const ownId = newId();
    const byStatus: Query = {
      ...world.table("orders"),
      stages: [
        {
          breakouts: [{ name: "status", expr: col("status") }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
      ],
    };
    const own: OwnedQuestion = {
      id: ownId,
      name: "Own orders",
      description: null,
      query: byStatus,
      visualization: AUTO_VISUALIZATION,
    };
    const cardId = newId();
    const parameters = [text("status", "Status")];
    const id = await dashboardWith(
      analyst,
      world.ids.shared,
      parameters,
      [{ id: cardId, questionId: ownId, wiring: [statusWire] }],
      [own],
    );
    // The draft makes it a question of customers, which have no status: the stored wire no
    // longer fits what the card runs, and is not kept unjudged by either.
    const byPlan: Query = {
      ...world.table("customers"),
      stages: [
        {
          breakouts: [{ name: "plan", expr: col("plan") }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
      ],
    };
    const draft: DraftCard[] = [
      { id: cardId, questionId: ownId, query: byPlan, wiring: [statusWire] },
    ];
    const refused = outcome(await draftRun(analyst, id, parameters, draft), cardId);
    expect(refused).toMatchObject({
      error: { code: "invalid-query", details: { parameterId: "status" } },
    });
    expect(
      await save(
        analyst,
        id,
        parameters,
        [{ id: cardId, questionId: ownId, wiring: [statusWire] }],
        [{ ...own, query: byPlan, revision: 1 }],
      ),
    ).toEqual(refused.error);
  });

  it("a wire to a column a row policy covers runs within the person's rows", async () => {
    const who = world.clients.regional;
    const cardId = newId();
    const parameters = [text("country", "Country")];
    const id = await dashboardWith(world.clients.admin, await ownCollection(who), parameters, [
      { id: cardId, questionId: world.ids.questions.byStatus, wiring: [] },
    ]);
    const draft: DraftCard[] = [
      { id: cardId, questionId: world.ids.questions.byStatus, wiring: [countryWire] },
    ];
    const theirs = outcome(
      await draftRun(who, id, parameters, draft, { country: world.country }),
      cardId,
    );
    expect(sortedRows(theirs.rows ?? [])).toEqual(ordersByStatus({ countries: [world.country] }));
    const elsewhere = outcome(
      await draftRun(who, id, parameters, draft, { country: "India" }),
      cardId,
    );
    expect(elsewhere.rows).toEqual([]);
    // The save takes the wire, as the run did.
    expect(await save(who, id, parameters, draft)).toBeNull();
  });

  it("a wire to a hidden field: refused as the save refuses it", async () => {
    const analyst = world.clients.analyst;
    const email = world.ids.fields["customers.email"] ?? "";
    await world.clients.admin.ok(metadataRoutes.updateField, {
      params: { id: email },
      body: {
        expected: await readField(world.clients.admin, world.ids.source, email),
        visibility: "hidden",
      },
    });
    try {
      const cardId = newId();
      const parameters = [text("email", "Email")];
      const id = await dashboardWith(analyst, world.ids.shared, parameters, [
        { id: cardId, questionId: world.ids.questions.byStatus, wiring: [] },
      ]);
      const emailWire: CardWiring = {
        parameterId: "email",
        target: { type: "column", stage: 0, column: col("email", { via: ["customer_id"] }) },
      };
      const draft: DraftCard[] = [
        { id: cardId, questionId: world.ids.questions.byStatus, wiring: [emailWire] },
      ];
      const refused = outcome(
        await draftRun(analyst, id, parameters, draft, { email: "a@example.com" }),
        cardId,
      );
      expect(refused).toMatchObject({ error: { details: { parameterId: "email" } } });
      expect(await save(analyst, id, parameters, draft)).toEqual(refused.error);
    } finally {
      await world.clients.admin.ok(metadataRoutes.updateField, {
        params: { id: email },
        body: {
          expected: await readField(world.clients.admin, world.ids.source, email),
          visibility: "visible",
        },
      });
    }
  });

  it("a refused wire fails its card alone, before anything of it runs: its answer is the save's, and nothing is recorded", async () => {
    const viewer = world.clients.viewer;
    const refusedCard = newId();
    const fine = newId();
    const parameters = [text("status", "Status"), dateRange("created", "Created")];
    const id = await dashboardWith(world.clients.admin, await ownCollection(viewer), parameters, [
      { id: refusedCard, questionId: world.ids.questions.byStatus, wiring: [] },
      { id: fine, questionId: world.ids.questions.plainOrders, wiring: [] },
    ]);
    const draft: DraftCard[] = [
      { id: refusedCard, questionId: world.ids.questions.byStatus, wiring: [createdWire] },
      { id: fine, questionId: world.ids.questions.plainOrders, wiring: [] },
    ];
    const before = await recordedRuns(id);
    const events = await draftRun(viewer, id, parameters, draft, {
      created: { type: "absolute", from: "2025-01-01", to: "2025-02-01" },
    });
    const refused = outcome(events, refusedCard);
    expect(refused).toMatchObject({
      error: { code: "forbidden", details: { parameterId: "created" } },
    });
    expect(outcome(events, fine)).toMatchObject({ rows: expect.anything() });
    // The refused card never started: no run of it is announced or recorded.
    expect(events.some((event) => event.type === "started" && event.key === refusedCard)).toBe(
      false,
    );
    expect(await recordedRuns(id)).toBe(before + 1);
    // Its words are the save's, whatever the filter's value: a value is never read for it.
    expect(await save(viewer, id, parameters, draft)).toEqual(refused.error);
    const without = outcome(await draftRun(viewer, id, parameters, draft), refusedCard);
    expect(without).toEqual(refused);
  });
});

describe("a stored wire whose filter asks something else", () => {
  // Each filter as an administrator stored it, its wire to the card, a value for it, the filter
  // changed in what it asks of the column, and a value for that.
  const kinds: [
    string,
    Parameter,
    CardWiring,
    ParameterValues[string],
    Parameter,
    ParameterValues[string]?,
  ][] = [
    [
      "text, from is to starts with",
      text("status", "Status"),
      statusWire,
      "S",
      { ...text("status", "Status"), operator: "starts-with" },
    ],
    [
      "text, from one value to several",
      text("status", "Status"),
      statusWire,
      "Shipped",
      { ...text("status", "Status"), multiple: true },
      ["Shipped", "Pending"],
    ],
    [
      "text, from values of its own to the column's",
      { ...text("status", "Status"), values: { source: "list", options: [{ value: "Shipped" }] } },
      statusWire,
      "Shipped",
      { ...text("status", "Status"), values: { source: "targets" } },
    ],
    [
      "text, from a free-form input to the column's values",
      text("status", "Status"),
      statusWire,
      "Shipped",
      { ...text("status", "Status"), values: { source: "targets" } },
    ],
    [
      "number, from is to more than",
      { id: "total", name: "Total", slug: "total", type: "number" },
      { parameterId: "total", target: { type: "column", stage: 0, column: col("total") } },
      100,
      { id: "total", name: "Total", slug: "total", type: "number", operator: "greater-than" },
    ],
    [
      "date, from on to before",
      { id: "day", name: "Day", slug: "day", type: "date" },
      { parameterId: "day", target: { type: "column", stage: 0, column: col("created_at") } },
      "2025-06-01",
      { id: "day", name: "Day", slug: "day", type: "date", operator: "less-than" },
    ],
  ];
  // Who changes it, and the answer: someone who may see the card's question and not query its
  // table is making the wire anew, and is refused it; someone who may query it is not.
  const people: [Person, "refused" | "ok"][] = [
    ["viewer", "refused"],
    ["analyst", "ok"],
  ];

  for (const [kind, stored, wire, value, changed, changedValue = value] of kinds) {
    for (const [who, expected] of people) {
      it(`${kind}, by the ${who}: ${expected}, in the run of the draft and in its save alike`, async () => {
        const client = world.clients[who];
        const collectionId = who === "viewer" ? await ownCollection(client) : world.ids.shared;
        const cardId = newId();
        const card = { id: cardId, questionId: world.ids.questions.byStatus, wiring: [wire] };
        const id = await dashboardWith(world.clients.admin, collectionId, [stored], [card]);
        // As stored, the wire runs for both: it was judged when the administrator saved it.
        const kept = outcome(
          await draftRun(client, id, [stored], [card], { [stored.id]: value }),
          cardId,
        );
        expect(kept).toMatchObject({ rows: expect.anything() });
        // Renamed, it asks the same, and is kept as it was judged.
        const renamed = { ...stored, name: `${stored.name} again` };
        expect(
          outcome(await draftRun(client, id, [renamed], [card], { [stored.id]: value }), cardId),
        ).toMatchObject({ rows: expect.anything() });

        const ran = outcome(
          await draftRun(client, id, [changed], [card], { [stored.id]: changedValue }),
          cardId,
        );
        const saved = await save(client, id, [changed], [card]);
        if (expected === "refused") {
          expect(ran).toMatchObject({
            error: { code: "forbidden", details: { parameterId: stored.id } },
          });
          expect(saved).toEqual(ran.error);
        } else {
          expect(ran).toMatchObject({ rows: expect.anything() });
          expect(saved).toBeNull();
        }
      });
    }
  }
});

describe("each card is judged as what it is", () => {
  it("a saved question the person may not see: refused where the dashboard shows it, one that does not exist where it does not", async () => {
    const builder = world.clients.builder;
    const shownCard = newId();
    const id = await dashboardWith(
      world.clients.admin,
      await ownCollection(builder),
      [],
      [{ id: shownCard, questionId: world.ids.questions.finance, wiring: [] }],
    );
    const shown = outcome(
      await draftRun(
        builder,
        id,
        [],
        [{ id: shownCard, questionId: world.ids.questions.finance, wiring: [] }],
      ),
      shownCard,
    );
    expect(shown).toMatchObject({ error: { code: "forbidden" } });

    const elsewhere = await dashboardWith(
      world.clients.admin,
      await ownCollection(builder),
      [],
      [],
    );
    const added = newId();
    const unseen = outcome(
      await draftRun(
        builder,
        elsewhere,
        [text("status", "Status")],
        [{ id: added, questionId: world.ids.questions.finance, wiring: [statusWire] }],
        { status: "Shipped" },
      ),
      added,
    );
    const nothing = outcome(
      await draftRun(
        builder,
        elsewhere,
        [text("status", "Status")],
        [{ id: added, questionId: newId(), wiring: [statusWire] }],
        { status: "Shipped" },
      ),
      added,
    );
    expect(unseen).toMatchObject({ error: { code: "not-found" } });
    expect(unseen).toEqual(nothing);
  });

  it("refuses a value for a filter the draft does not have, and a wire to one, whole", async () => {
    const analyst = world.clients.analyst;
    const cardId = world.ids.cards.byStatus;
    const events = await draftRun(
      analyst,
      world.ids.dashboard,
      [text("status", "Status")],
      [{ id: cardId, questionId: world.ids.questions.byStatus, wiring: [statusWire] }],
      { nowhere: "x" },
    );
    expect(wholeRefusal(events)).toMatchObject({ code: "invalid-request" });
    // A wire to one is a draft the save would refuse whole, and the run refuses it so, before
    // any card is judged or run.
    const wired = [{ id: cardId, questionId: world.ids.questions.byStatus, wiring: [createdWire] }];
    const wiredEvents = await draftRun(
      analyst,
      world.ids.dashboard,
      [text("status", "Status")],
      wired,
    );
    const refused = wholeRefusal(wiredEvents);
    expect(refused).toMatchObject({ code: "invalid-request" });
    expect(wiredEvents.some((event) => event.type === "started")).toBe(false);
    expect(await save(analyst, world.ids.dashboard, [text("status", "Status")], wired)).toEqual(
      refused,
    );
  });
});
