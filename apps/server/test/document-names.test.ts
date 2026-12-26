import {
  type DashboardDocument,
  dashboardRoutes,
  metadataRoutes,
  newId,
  type Parameter,
  questionRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboards } from "../src/db/schema.ts";
import { documentOf } from "./support/dashboards.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Names written inside documents keep the rule every name keeps
 * (`core/names.ts`): a filter's label, a card's title, a heading, a tab's
 * name, the names a chart's settings give columns and series, a table's
 * and a field's name. A refusal names the place. What is stored is read
 * as it is.
 *
 * | Where | Written as | Refused saying |
 * | --- | --- | --- |
 * | a dashboard's filter | its label | The filter's label |
 * | a question card | its title | The card's title |
 * | a link card | its title | The card's title |
 * | a heading card | its text | The heading |
 * | a tab | its name | The tab's name |
 * | a dashboard's own question | a column's name in its chart | A column's name |
 * | a card's chart | a column's name | A column's name |
 * | a question, made or changed | a column's or a series' name in its chart | A column's name, A series' name |
 * | a table, a field | its name | The table's name, The field's name |
 */

/** A right-to-left override: shows the text after it backwards. */
const OVERRIDE = "‮";
const PROBLEM = "cannot hold line breaks, tabs, or characters that are not shown";

let world: World;
let board: DashboardDocument;
let boardId: string;

beforeAll(async () => {
  world = await buildWorld();
  boardId = world.ids.dashboard;
  board = documentOf(await world.analyst.ok(dashboardRoutes.get, { params: { id: boardId } }));
});
afterAll(() => world.server.stop());

const filter = (name: string): Parameter => ({
  id: "place",
  name,
  slug: "place",
  type: "text",
});

/** The refusal of a request, as the person reads it and where it points. */
async function refusal(answer: Promise<{ status: number; body: unknown }>) {
  const { status, body } = await answer;
  const error = (body as { error?: { message?: string; details?: { issues?: unknown } } }).error;
  return { status, message: error?.message ?? "", issues: error?.details?.issues };
}

describe("a dashboard's save", () => {
  const cases: [string, (document: DashboardDocument) => DashboardDocument, string, string][] = [
    [
      "a filter's label",
      (document) => ({
        ...document,
        parameters: [...document.parameters, filter(`Place${OVERRIDE}`)],
      }),
      "The filter's label",
      ".name",
    ],
    [
      "a question card's title",
      (document) => ({
        ...document,
        cards: document.cards.map((card) =>
          card.kind === "question" ? { ...card, overrides: { title: `Orders${OVERRIDE}` } } : card,
        ),
      }),
      "The card's title",
      "overrides.title",
    ],
    [
      "a link card's title",
      (document) => ({
        ...document,
        cards: [
          ...document.cards,
          {
            id: newId(),
            tabId: null,
            kind: "link",
            url: "https://example.com",
            title: `Docs${OVERRIDE}`,
            x: 0,
            y: 40,
            w: 4,
            h: 2,
          },
        ],
      }),
      "The card's title",
      "title",
    ],
    [
      "a heading",
      (document) => ({
        ...document,
        cards: [
          ...document.cards,
          {
            id: newId(),
            tabId: null,
            kind: "heading",
            text: `Sales​`,
            x: 0,
            y: 40,
            w: 24,
            h: 1,
          },
        ],
      }),
      "The heading",
      "text",
    ],
    [
      "a tab's name",
      (document) => {
        const tab = { id: newId(), name: `Overview${OVERRIDE}` };
        return {
          ...document,
          tabs: [tab],
          cards: document.cards.map((card) => ({ ...card, tabId: tab.id })),
        };
      },
      "The tab's name",
      "body.tabs.0.name",
    ],
    [
      "a column's name in a card's chart",
      (document) => ({
        ...document,
        cards: document.cards.map((card) =>
          card.kind === "question"
            ? {
                ...card,
                overrides: {
                  visualization: {
                    type: "table",
                    settings: { columns: { total: { title: `Total${OVERRIDE}` } } },
                  },
                },
              }
            : card,
        ),
      }),
      "A column's name",
      "overrides.visualization.settings.columns.total.title",
    ],
    [
      "a column's name in the chart of a question of its own",
      (document) => {
        const id = newId();
        return {
          ...document,
          cards: [
            ...document.cards,
            {
              id: newId(),
              tabId: document.tabs[0]?.id ?? null,
              kind: "question",
              questionId: id,
              x: 0,
              y: 40,
              w: 6,
              h: 4,
            },
          ],
          questions: [
            {
              id,
              name: "Own",
              description: null,
              query: world.orders(),
              visualization: {
                type: "bar",
                settings: { columns: { total: { title: `Total⁦` } } },
              },
            },
          ],
        };
      },
      "A column's name",
      "body.questions.0.visualization.settings.columns.total.title",
    ],
  ];

  it.each(cases)(
    "refuses %s with a character a name cannot hold, naming it",
    async (_, change, what, path) => {
      const answer = await refusal(
        world.analyst.call(dashboardRoutes.save, {
          params: { id: boardId },
          body: change(board),
        }),
      );
      expect(answer.status).toBe(400);
      expect(answer.message).toContain(`${what} ${PROBLEM}`);
      expect(JSON.stringify(answer.issues)).toContain(path);
      // The same without the character is saved.
      const plain = JSON.parse(
        JSON.stringify(change(board)).replaceAll(/[\u202E\u200B\u2066]/g, ""),
      ) as DashboardDocument;
      const saved = await world.analyst.ok(dashboardRoutes.save, {
        params: { id: boardId },
        body: plain,
      });
      board = documentOf(saved);
    },
  );

  it("reads what is stored as it is, and holds it to the rule only when it is written again", async () => {
    const [row] = await world.server.services.db
      .select({ parameters: dashboards.parameters })
      .from(dashboards)
      .where(eq(dashboards.id, boardId));
    const stored = [filter(`Kept${OVERRIDE} from before`)];
    await world.server.services.db
      .update(dashboards)
      .set({ parameters: stored })
      .where(eq(dashboards.id, boardId));
    try {
      const read = await world.analyst.ok(dashboardRoutes.get, { params: { id: boardId } });
      expect(read.parameters.map((parameter) => parameter.name)).toEqual([
        `Kept${OVERRIDE} from before`,
      ]);
      const answer = await refusal(
        world.analyst.call(dashboardRoutes.save, {
          params: { id: boardId },
          body: documentOf(read),
        }),
      );
      expect(answer.status).toBe(400);
      expect(answer.message).toContain(`The filter's label ${PROBLEM}`);
    } finally {
      await world.server.services.db
        .update(dashboards)
        .set({ parameters: row?.parameters ?? [] })
        .where(eq(dashboards.id, boardId));
    }
  });
});

describe("a question's chart", () => {
  it("refuses a column's or a series' name a name could not be, made or changed", async () => {
    const made = await refusal(
      world.analyst.call(questionRoutes.create, {
        body: {
          name: "By region",
          collectionId: world.ids.shared,
          query: world.orders(),
          visualization: {
            type: "bar",
            settings: { seriesSettings: { total: { title: `Total${OVERRIDE}` } } },
          },
        },
      }),
    );
    expect(made.status).toBe(400);
    expect(made.message).toContain(`A series' name ${PROBLEM}`);
    expect(JSON.stringify(made.issues)).toContain(
      "body.visualization.settings.seriesSettings.total.title",
    );

    const question = await world.analyst.ok(questionRoutes.get, {
      params: { id: world.ids.ordersQuestion },
    });
    const changed = await refusal(
      world.analyst.call(questionRoutes.update, {
        params: { id: question.id },
        body: {
          revision: question.revision,
          visualization: {
            type: "table",
            settings: { columns: { total: { title: `Total‏` } } },
          },
        },
      }),
    );
    expect(changed.status).toBe(400);
    expect(changed.message).toContain(`A column's name ${PROBLEM}`);
    // A name that keeps the rule is saved; joiners that scripts and emoji need are kept.
    const ok = await world.analyst.ok(questionRoutes.update, {
      params: { id: question.id },
      body: {
        revision: question.revision,
        visualization: {
          type: "table",
          settings: { columns: { total: { title: "Total 👩‍💻" } } },
        },
      },
    });
    expect(ok).toMatchObject({ revision: question.revision + 1 });
  });
});

describe("a table's and a field's name", () => {
  it("refuses a character a name cannot hold, naming which", async () => {
    const tables = await world.admin.ok(metadataRoutes.table, {
      params: { id: world.ids.orders },
    });
    const field = tables.fields.find((each) => each.name === "total");
    if (!field) throw new Error("No total field.");
    const table = await refusal(
      world.admin.call(metadataRoutes.updateTable, {
        params: { id: world.ids.orders },
        body: { expected: tables, displayName: `Or${OVERRIDE}ders` },
      }),
    );
    expect(table.status).toBe(400);
    expect(table.message).toContain(`The table's name ${PROBLEM}`);
    const named = await refusal(
      world.admin.call(metadataRoutes.updateField, {
        params: { id: field.id },
        body: { expected: field, displayName: `To\ttal` },
      }),
    );
    expect(named.status).toBe(400);
    expect(named.message).toContain(`The field's name ${PROBLEM}`);
  });
});
