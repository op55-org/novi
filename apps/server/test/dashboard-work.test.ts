import {
  type CardInput,
  col,
  dashboardRoutes,
  newId,
  type OwnedQuestion,
  publicLinkRoutes,
  questionRoutes,
  runRoutes,
  type StructuredQuery,
  visitorRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";
import { documentOf } from "./support/dashboards.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { runEvents } from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What a dashboard asks of the application database: opening it costs the
 * same statements however many cards it has, and a run of its cards reads
 * their questions together and writes to none that is as it was.
 */

const CARDS = 12;

let counted: CountedDatabase;
let world: World;

beforeAll(async () => {
  counted = await openCountedDatabase();
  world = await buildWorld({ database: counted.database, rows: true });
});
afterAll(() => world.server.stop());

/** The first `n` orders, each its own query so that no card's statement is another's. */
const firstOrders = (n: number): StructuredQuery => ({
  ...world.orders(),
  stages: [{ limit: n }],
});

/** A dashboard in Shared of `count` cards, each on a question of a collection's or of the dashboard's own. */
async function board(count: number, kind: "saved" | "own") {
  const made = await world.analyst.ok(dashboardRoutes.create, {
    body: { name: `${count} ${kind}`, collectionId: world.ids.shared },
  });
  const cards: CardInput[] = [];
  const questions: OwnedQuestion[] = [];
  for (let index = 0; index < count; index++) {
    const name = `First ${index + 1} of ${count}, ${kind}`;
    const query = firstOrders(index + 1);
    let questionId = newId();
    if (kind === "own") {
      questions.push({
        id: questionId,
        name,
        description: null,
        query,
        visualization: { type: "table", settings: {} },
      });
    } else {
      const saved = await world.analyst.ok(questionRoutes.create, {
        body: { name, collectionId: world.ids.shared, query },
      });
      questionId = saved.id;
    }
    const place = { x: 0, y: index * 4, w: 6, h: 4 };
    cards.push({ id: newId(), tabId: null, kind: "question", questionId, ...place });
  }
  return world.analyst.ok(dashboardRoutes.save, {
    params: { id: made.id },
    body: { ...documentOf(made), cards, questions },
  });
}

/** Such a dashboard with a filter by region on every card, which lists the regions there are. */
async function filtered(count: number, kind: "saved" | "own") {
  const dashboard = await board(count, kind);
  const document = documentOf(dashboard);
  const target = { type: "column" as const, stage: 0, column: col("region") };
  const values = { source: "targets" as const };
  return world.analyst.ok(dashboardRoutes.save, {
    params: { id: dashboard.id },
    body: {
      ...document,
      parameters: [{ id: "region", name: "Region", slug: "region", type: "text", values }],
      cards: document.cards.map(
        (card): CardInput =>
          card.kind === "question"
            ? { ...card, wiring: [{ parameterId: "region", target }] }
            : card,
      ),
    },
  });
}

const run = (person: TestClient, id: string, cardIds: string[]) =>
  runEvents(person, runRoutes.dashboard, { params: { id }, body: { cardIds } });

describe("what a dashboard asks of the application database", () => {
  it.each(["saved", "own"] as const)(
    "is the same to open with many cards of %s questions as with one",
    async (kind) => {
      const one = await board(1, kind);
      const many = await board(CARDS, kind);
      for (const person of [world.viewer, world.analyst, world.admin]) {
        const open = (id: string) =>
          counted.measure(() => person.ok(dashboardRoutes.get, { params: { id } }));
        const few = await open(one.id);
        const all = await open(many.id);
        expect(all.value.cards).toHaveLength(CARDS);
        expect(
          all.value.cards.every((card) => card.kind === "question" && card.question.available),
        ).toBe(true);
        expect(all.statements).toBeLessThanOrEqual(few.statements);
      }
    },
  );

  it.each(["saved", "own"] as const)(
    "is the same to say who could see it elsewhere with many cards of %s questions as with one",
    async (kind) => {
      const one = await board(1, kind);
      const many = await board(CARDS, kind);
      const preview = (id: string) =>
        counted.measure(() =>
          world.admin.ok(dashboardRoutes.movePreview, {
            params: { id },
            query: { to: world.ids.finance },
          }),
        );
      const few = await preview(one.id);
      const all = await preview(many.id);
      expect(all.value.allowed).toBe(true);
      // Those its cards show, and those of them in someone's own items.
      expect(all.byTable.questions?.statements).toBe(2);
      expect(all.statements).toBeLessThanOrEqual(few.statements);
    },
  );

  it("writes its tabs together and its cards together, however many there are", async () => {
    const dashboard = await board(CARDS, "saved");
    const tabs = ["First", "Second", "Third"].map((name) => ({ id: newId(), name }));
    const cards = documentOf(dashboard).cards.map((card, index) => ({
      ...card,
      tabId: tabs[index % tabs.length]?.id ?? null,
      h: 3 + index,
    }));
    const saved = await counted.measure(() =>
      world.analyst.ok(dashboardRoutes.save, {
        params: { id: dashboard.id },
        body: { ...documentOf(dashboard), tabs, cards },
      }),
    );
    const writes = (table: string) =>
      saved.queries.filter((query) => query.text.startsWith(`insert into "${table}"`)).length;
    expect(writes("dashboard_tabs")).toBe(1);
    expect(writes("dashboard_cards")).toBe(1);
    // Each is as it was sent, those there before included.
    expect(saved.value.tabs).toEqual(tabs);
    expect(documentOf(saved.value).cards).toEqual(cards);

    // Tabs put in another order, and one card moved, among the rest as they are.
    const turned = tabs.toReversed();
    const moved = cards.map((card, index) => (index === 4 ? { ...card, x: 6, w: 9 } : card));
    const again = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: dashboard.id },
      body: { ...documentOf(saved.value), tabs: turned, cards: moved },
    });
    expect(again.tabs).toEqual(turned);
    expect(documentOf(again).cards).toEqual(moved);
  });

  it("reads the questions of a run's cards together", async () => {
    const dashboard = await board(CARDS, "saved");
    const cardIds = dashboard.cards.map((card) => card.id);
    const ran = await counted.measure(() => run(world.viewer, dashboard.id, cardIds));
    const rows = ran.value.flatMap((event) =>
      event.type === "result" ? [event.result.rowCount] : [],
    );
    // The world's four orders, cut at each card's limit.
    expect(rows.toSorted((a, b) => a - b)).toEqual(
      Array.from({ length: CARDS }, (_, index) => Math.min(index + 1, 4)),
    );
    // Beside the record of each card's run, which looks its question up as it is written.
    const reads = ran.queries.filter(({ text }) => /^select .* from "questions"/s.test(text));
    expect(reads).toHaveLength(1);
    expect(ran.byTable.tables?.statements).toBe(1);
  });

  it("reads the questions a filter's values come from together", async () => {
    const dashboard = await filtered(CARDS, "saved");
    const read = await counted.measure(() =>
      world.viewer.ok(runRoutes.parameterValues, {
        params: { id: dashboard.id, parameterId: "region" },
        body: {},
      }),
    );
    expect(read.value.values.length).toBeGreaterThan(0);
    expect(read.byTable.questions?.statements).toBe(1);
    // Once to decide every card, and once for each list that is run.
    const sources = read.queries.filter(({ text }) =>
      /"statement_limit".* from "data_sources"/s.test(text),
    );
    const lists = read.queries.filter(({ text }) => /^insert into "query_executions"/.test(text));
    expect(sources).toHaveLength(1 + lists.length);
  });

  it("reads them together for a visitor of its public page too", async () => {
    await sharing(world.admin);
    const { id } = await filtered(CARDS, "saved");
    const { options } = await makeLink(world.admin, { kind: "dashboard", id });
    const guest = world.server.client();
    const { publicationId } = await guest.ok(visitorRoutes.page, {}, options);
    const body = { publicationId, filterId: "region", parameters: {} };
    const read = await counted.measure(() => guest.ok(visitorRoutes.values, { body }, options));
    expect(read.value.values.length).toBeGreaterThan(0);
    // Beside what tells, as the visit begins and with its body there, whether the link still works.
    const whole = read.queries.filter(({ text }) => /"query".* from "questions"/s.test(text));
    expect(whole.map(({ rows }) => rows)).toEqual([CARDS]);
  });

  it.each(["saved", "own"] as const)(
    "is the same to share with many cards of %s questions as with one",
    async (kind) => {
      const { admin } = world;
      await sharing(admin);
      const asked = async (count: number) => {
        const target = { kind: "dashboard" as const, id: (await filtered(count, kind)).id };
        const review = await counted.measure(() =>
          admin.ok(publicLinkRoutes.preview, { body: target }),
        );
        const { seal, revision, cards } = review.value;
        expect(cards).toBe(count);
        const body = { target, seal, revision, label: "Site", lifetime: 60 as const, ends: null };
        const made = await counted.measure(() => admin.ok(publicLinkRoutes.make, { body }));
        return { review: review.statements, made: made.statements };
      };
      expect(await asked(CARDS)).toEqual(await asked(1));
    },
  );

  it("writes to a question when its columns changed, and not when a run finds them as they were", async () => {
    const dashboard = await board(3, "saved");
    const cardIds = dashboard.cards.map((card) => card.id);
    const writes = async () => {
      const ran = await counted.measure(() => run(world.viewer, dashboard.id, cardIds));
      expect(ran.value.filter((event) => event.type === "result")).toHaveLength(3);
      return ran.queries.filter((query) => /^update "questions"/.test(query.text)).length;
    };
    await writes();
    expect(await writes()).toBe(0);

    // Someone changes one: what its columns are is learned again, once.
    const [card] = dashboard.cards;
    if (card?.kind !== "question") throw new Error("The card is not a question's.");
    await counted.client.query(
      `update questions set result_columns = '[]'::jsonb where id = $1::uuid`,
      [card.questionId],
    );
    expect(await writes()).toBe(1);
    const learned = await world.viewer.ok(questionRoutes.get, { params: { id: card.questionId } });
    expect(learned.resultColumns.map((column) => column.name)).toEqual([
      "id",
      "customer_id",
      "region",
      "total",
    ]);
    expect(await writes()).toBe(0);
  });
});
