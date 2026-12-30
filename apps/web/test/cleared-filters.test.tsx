import {
  AUTO_VISUALIZATION,
  type NativeQuery,
  newId,
  type Parameter,
  type ParameterValues,
  type PublicPage,
  visitorRoutes as visit,
} from "@novi/core";
import { visitorMayAsk } from "@novi/query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PublicView } from "../src/features/public/PublicView.tsx";
import { DASHBOARD_ID, dashboard, questionCard } from "./dashboards/fixtures.ts";
import {
  column,
  FakeDashboardApi,
  openDashboard,
  question,
  resultOf,
  shownOf,
} from "./dashboards/harness.tsx";
import { DATASOURCE } from "./questions/fixtures.tsx";
import { boundVariables, needsIn } from "./sql-variables.ts";
import { useBoxes } from "./visualization/harness.tsx";
import { ok, refuse, Wire } from "./wire.ts";

/**
 * A filter the person cleared is not one never set. A card's SQL may have a
 * default of its own: it stands for a filter nothing was given for, at the
 * start and after Reset, and never comes back by itself for one cleared.
 */

const order: Parameter = {
  id: "order",
  slug: "order",
  name: "Order",
  type: "number",
  values: {
    source: "list",
    options: [
      { value: 0, label: "Zero" },
      { value: 2, label: "Two" },
    ],
  },
};
const wiring = [{ parameterId: order.id, target: { type: "tag" as const, name: "x" } }];
const sql = (text: string, required?: true): NativeQuery => ({
  type: "native",
  version: 1,
  language: "sql",
  datasourceId: DATASOURCE,
  text,
  tags: [
    { name: "x", kind: "value", type: "number", default: 2, ...(required ? { required } : {}) },
  ],
});
const cards = [
  {
    id: newId(),
    name: "Matching",
    query: sql("SELECT count(*) AS n FROM orders WHERE TRUE [[AND id = {{x}}]]"),
    /** No order has the id 0, one has 2, and there are 29,920. */
    count: (x: unknown) => (x === null ? 29920 : x === 2 ? 1 : 0),
  },
  { id: newId(), name: "Chosen", query: sql("SELECT {{x}} AS n", true), count: (x: unknown) => x },
];
const answered = (count: unknown) =>
  resultOf([column("n", "N", "aggregation", "integer")], [[count as number]]);

/** What a card's run answers under the filters' values, or why it is refused. */
function answerOf(card: (typeof cards)[number], values: ParameterValues) {
  const variables = boundVariables(card.query, wiring, [order], values);
  return "refused" in variables
    ? { code: "invalid-query" as const, message: variables.refused }
    : answered(card.count(variables.bound.get("x")));
}

/** What the cards show, also under a sheet: a number, over its column's name, or why there is none. */
const card = (name: string) =>
  screen.getByRole("region", { name, hidden: true }).textContent?.slice(name.length);
const shows = (matching: string, chosen: RegExp | string) =>
  waitFor(() => {
    expect(card("Matching")).toBe(`${matching}N`);
    expect(card("Chosen")).toMatch(typeof chosen === "string" ? `${chosen}N` : chosen);
  });

interface Page {
  /** The values each run asked with, in order. */
  asked: () => ParameterValues[];
  /** Opens the page again where it is, as a reload does. */
  reload?: () => void;
  /** What a card with no answer says. */
  none: RegExp;
}

function onDashboard(search = ""): Page {
  const api = new FakeDashboardApi();
  const questions = cards.map(({ name, query }) => question(newId(), name, query));
  for (const each of questions) api.questions.set(each.id, each);
  api.answer = (id, values) => {
    const at = cards[questions.findIndex((each) => each.id === id)];
    if (!at) throw new Error("No such question.");
    return answerOf(at, values);
  };
  api.board = dashboard({
    parameters: [order],
    cards: questions.map((each, i) =>
      questionCard(
        shownOf(each),
        { x: i * 8, y: 0, w: 8, h: 4 },
        { id: cards[i]?.id, questionId: each.id, wiring },
      ),
    ),
  });
  let app = openDashboard(api, `/dashboard/${DASHBOARD_ID}${search}`);
  return {
    asked: () => api.runs.map((run) => run.parameters),
    reload: () => {
      const { href } = app.router.state.location;
      cleanup();
      app = openDashboard(api, href, undefined, { reload: true });
    },
    none: /Order needs a value/,
  };
}

function onPublicLink(): Page {
  vi.stubGlobal("IntersectionObserver", undefined);
  const page: PublicPage = {
    publicationId: newId(),
    kind: "dashboard",
    timeZone: "UTC",
    name: "Orders",
    tabs: [],
    parameters: [order],
    cards: cards.map(({ id, name, query }, i) => ({
      id,
      kind: "question",
      title: name,
      visualization: AUTO_VISUALIZATION,
      x: i * 8,
      y: 0,
      w: 8,
      h: 4,
      tabId: null,
      filters: [order.id],
      // As the server: what its SQL cannot do without, by the filter that gives it.
      ...(needsIn(query).needs ? { needs: [{ filters: [order.id], hasDefault: true }] } : {}),
    })),
  };
  const wire = new Wire(({ path, body }) => {
    if (path === visit.page.path) return ok(page);
    const values = (body?.parameters ?? {}) as ParameterValues;
    if (
      Object.entries(values).some(([id, value]) => id !== order.id || !visitorMayAsk(order, value))
    )
      return refuse(400, "invalid-request", "Choose filter values from this page.");
    const at = cards.find(({ id }) => id === body?.cardId);
    if (path !== visit.run.path || !at) return refuse(404, "not-found", "No such card.");
    const result = answerOf(at, values);
    // Why is the publisher's to know.
    return ok(
      "code" in result
        ? {
            type: "error",
            error: { code: "unavailable", message: "This question cannot be shown." },
          }
        : { type: "result", result },
    );
  });
  vi.stubGlobal("fetch", wire.fetch);
  render(<PublicView token={`novi_pub_${"a".repeat(43)}`} />);
  return {
    asked: () =>
      wire.callsTo("POST", /run$/).map((call) => (call.body?.parameters ?? {}) as ParameterValues),
    none: /Order needs a value/,
  };
}

describe("a card opened large", () => {
  useBoxes(1200, 800);
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["with a filter cleared", "order=&", "29,920N"],
    ["with one left alone", "", "1N"],
  ])("at an address %s, answers as the dashboard does", async (_, filters, shown) => {
    onDashboard(`?${filters}~expand=${cards[0]?.id}`);
    const large = await screen.findByRole("dialog", { name: "Matching" });
    await waitFor(() => expect(large.textContent).toContain(shown));
  });
});

type Happy = Window & {
  happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
};

describe.each([
  ["at a desk", { width: 1200, height: 800 }],
  ["on a phone, in the sheet", { width: 390, height: 844 }],
] as const)("a filter whose cards' SQL has a default, %s", (_, size) => {
  useBoxes(size.width, size.height);
  beforeEach(() => (window as Happy).happyDOM?.setViewport(size));
  afterEach(() => {
    (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    vi.unstubAllGlobals();
  });
  const phone = size.width < 600;

  /** Opens the filter's control. */
  async function control(user: ReturnType<typeof userEvent.setup>) {
    if (phone && !screen.queryByRole("dialog"))
      await user.click(screen.getByRole("button", { name: /^Filters/ }));
    const place = phone ? within(screen.getByRole("dialog")) : screen;
    await user.click(place.getByRole("button", { name: /^Order/ }));
    return within(await screen.findByRole("dialog", { name: "Order" }));
  }

  it.each([
    ["a dashboard", onDashboard],
    ["a public link", onPublicLink],
  ])("on %s, is cleared when it is cleared, and has the default back on Reset", async (_, open) => {
    const user = userEvent.setup();
    const { asked, reload, none } = open();
    await screen.findByRole("region", { name: "Matching" });
    // Nothing was given for it.
    await shows("1", "2");
    expect(screen.queryByRole("button", { name: "Reset filters" })).toBeNull();

    const choices = await control(user);
    await user.click(await choices.findByRole("radio", { name: "Zero" }));
    const apply = choices.queryByRole("button", { name: "Apply" });
    if (apply) await user.click(apply);
    await shows("0", "0");

    await user.click((await control(user)).getByRole("button", { name: "Clear" }));
    await shows("29,920", none);
    expect(asked().at(-1)).toEqual({ order: null });

    if (reload) {
      reload();
      await screen.findByRole("region", { name: "Matching" });
      await shows("29,920", none);
    }
    if (phone && !screen.queryByRole("dialog"))
      await user.click(screen.getByRole("button", { name: /^Filters/ }));
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    await shows("1", "2");
    expect(asked().at(-1)).toEqual({});
  });
});
