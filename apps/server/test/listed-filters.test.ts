import {
  call,
  col,
  custom,
  dashboardRoutes,
  lit,
  newId,
  type Parameter,
  questionRoutes,
  runRoutes,
} from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runEvents, runResult } from "./support/sample-world.ts";
import { buildWorld, type World } from "./support/world.ts";

let w: World;
let collectionId: string;
beforeAll(async () => {
  w = await buildWorld({ rows: true });
  collectionId = (await w.analyst.me()).user.personalCollectionId;
});
afterAll(async () => {
  await w?.server.stop();
});
async function boardWith(
  p: Parameter,
  questionId: string,
  column: ReturnType<typeof col> | ReturnType<typeof custom>,
) {
  const cardId = newId();
  const board = await w.analyst.ok(dashboardRoutes.create, {
    body: {
      name: `Filter ${p.name}`,
      collectionId,
      description: null,
      tabs: [],
      parameters: [p],
      cards: [
        {
          id: cardId,
          questionId,
          tabId: null,
          x: 0,
          y: 0,
          w: 6,
          h: 4,
          kind: "question",
          wiring: [{ parameterId: p.id, target: { type: "column", stage: 0, column } }],
        },
      ],
    },
  });
  return { params: { id: board.id }, cardId };
}
async function read(...of: Parameters<typeof boardWith>) {
  const { params, cardId } = await boardWith(...of);
  const result = await runResult(w.analyst, runRoutes.dashboard, {
    params,
    body: { cardIds: [cardId] },
  });
  return result.rowCount;
}
it("a Between filter with both listed limits and with only the lower bound gives different answers", async () => {
  const p: Parameter = {
    name: "Amount",
    id: "amount",
    slug: "amount",
    type: "number",
    operator: "between",
    values: { source: "list", options: [{ value: 80 }, { value: 120.5 }, { value: 300 }] },
  };
  const range = await read({ ...p, default: [80, 120.5] }, w.ids.ordersQuestion, col("total"));
  const lower = await read({ ...p, default: 80 }, w.ids.ordersQuestion, col("total"));
  expect([range, lower]).toEqual([2, 3]);
});
it("the string true from a fixed list applies the true predicate", async () => {
  const q = await w.analyst.ok(questionRoutes.create, {
    body: {
      name: "Every order",
      collectionId,
      query: {
        ...w.orders(),
        stages: [
          {
            custom: [{ name: "eligible", expr: call(">", [col("total"), lit(200)]) }],
            fields: [col("id")],
          },
        ],
      },
    },
  });
  const p: Parameter = {
    name: "Eligible",
    id: "eligible",
    slug: "eligible",
    type: "boolean",
    values: {
      source: "list",
      options: [
        { value: "true", label: "Eligible orders" },
        { value: "false", label: "Others" },
      ],
    },
  };
  const yes = await read({ ...p, default: "true" }, q.id, custom("eligible"));
  const no = await read({ ...p, default: false }, q.id, custom("eligible"));
  expect([yes, no]).toEqual([1, 3]);
});

it("a required filter cleared in a run is refused, not dropped for having a default", async () => {
  const p: Parameter = {
    name: "Amount",
    id: "amount",
    slug: "amount",
    type: "number",
    operator: "between",
    default: 80,
  };
  const run = async (filter: Parameter) => {
    const { params, cardId } = await boardWith(filter, w.ids.ordersQuestion, col("total"));
    const events = await runEvents(w.analyst, runRoutes.dashboard, {
      params,
      body: { cardIds: [cardId], parameters: { amount: null } },
    });
    return events.find((event) => event.type === "result" || event.type === "error");
  };
  expect(await run({ ...p, required: true })).toMatchObject({
    type: "error",
    error: { code: "invalid-request", message: "Amount needs a value." },
  });
  // Cleared, a filter that may go without a value filters nothing.
  expect(await run(p)).toMatchObject({ type: "result", result: { rowCount: 4 } });
});

it.each<[string, Partial<Parameter>, string]>([
  ["a condition its kind does not make", { type: "text", operator: "between" }, "operator"],
  ["several answers to yes or no", { type: "boolean", multiple: true }, "multiple"],
  ["a default it cannot use", { type: "number", default: "abc" }, "default"],
  [
    "two labels for one number",
    { type: "number", values: { source: "list", options: [{ value: "1.0" }, { value: 1 }] } },
    "values.options.1.value",
  ],
])("refuses %s at its field, on a first save and a later one", async (_, settings, at) => {
  const filter = { name: "Filter", id: "filter", slug: "filter", type: "text", ...settings };
  const document = { name: "Invalid", description: null, tabs: [], cards: [] };
  const body = { ...document, parameters: [filter as Parameter] };
  const create = await w.analyst.call(dashboardRoutes.create, { body: { ...body, collectionId } });
  const save = await w.analyst.call(dashboardRoutes.save, {
    params: { id: newId() },
    body: { ...body, revision: 1 },
  });
  for (const answer of [create, save])
    expect(answer).toMatchObject({
      status: 400,
      body: { error: { details: { issues: [{ path: `body.parameters.0.${at}` }] } } },
    });
});

it.each([
  ["number", "1x", "“1x”"],
  ["boolean", "sometimes", "“sometimes”"],
  ["date", "2026-02-31", "“2026-02-31”"],
  ["date-range", "today~tomorrow", "“today~tomorrow”"],
  ["date-range", "last-0-day", "“last-0-day”"],
  // Blanks alone are no value of a text filter's, and would show as nothing in quotes.
  ["text", " ", "A choice of Filter has no value"],
] as const)("refuses an unreadable %s choice at save and names it", async (type, value, said) => {
  const filter: Parameter = {
    name: "Filter",
    id: "filter",
    slug: "filter",
    type,
    values: { source: "list", options: [{ value, label: "Label" }] },
  };
  const document = {
    name: "Invalid",
    description: null,
    parameters: [filter],
    tabs: [],
    cards: [],
  };
  const create = await w.analyst.call(dashboardRoutes.create, {
    body: { ...document, collectionId },
  });
  const save = await w.analyst.call(dashboardRoutes.save, {
    params: { id: newId() },
    body: { ...document, revision: 1 },
  });
  for (const answer of [create, save])
    expect(answer).toMatchObject({
      status: 400,
      body: {
        error: {
          details: {
            issues: [
              {
                path: "body.parameters.0.values.options.0.value",
                message: expect.stringContaining(said),
              },
            ],
          },
        },
      },
    });
});
