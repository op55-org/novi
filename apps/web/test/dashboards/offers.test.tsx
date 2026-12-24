import { call, col, dashboardRoutes, lit, type Question, type StructuredQuery } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { readDraftAddress } from "../../src/features/questions/draft.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, DASHBOARD_ID, dashboard, parameter, questionCard } from "./fixtures.ts";
import {
  FakeDashboardApi,
  Gate,
  openDashboard,
  QUESTIONS,
  questionReads,
  READ_IN_ROUNDS,
  shownOf,
  tableReads,
} from "./harness.tsx";

/**
 * Everything a card offers from its answer (its drills, and the filter a
 * click sets) is built from the reading of the card's question that the
 * answer is for, by its revision. Where the page holds no reading of that
 * revision yet, what the click offers waits for it, and says so: never
 * built from another revision's query.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const CARD = "0193b000-0000-7000-8000-0000000f0101";
const status = parameter("Status", "text", {
  id: "status",
  values: { source: "targets" },
  multiple: true,
});
const before = QUESTIONS.byStatus.question;
const bigOnly = call(">", [col("total"), lit(100)]);
const after: Question = {
  ...before,
  name: "Big orders by status",
  revision: 2,
  query: {
    ...(before.query as StructuredQuery),
    stages: [{ ...(before.query as StructuredQuery).stages[0], filters: [bigOnly] }],
  } as StructuredQuery,
};

/** A dashboard of "Orders by status", wired to a Status filter. */
function shop() {
  const api = new FakeDashboardApi();
  api.board = dashboard({
    parameters: [status],
    cards: [
      questionCard(
        shownOf(before),
        { x: 0, y: 0, w: 12, h: 7 },
        {
          id: CARD,
          questionId: before.id,
          wiring: [{ parameterId: status.id, target: columnTarget("status") }],
        },
      ),
    ],
  });
  return api;
}

/** Someone saves the question as "Big orders by status", counting orders over 100 only. */
function someoneFiltersIt(api: FakeDashboardApi) {
  api.questions.set(after.id, after);
  api.board = {
    ...api.board,
    cards: api.board.cards.map((card) =>
      card.kind === "question" && card.id === CARD ? { ...card, question: shownOf(after) } : card,
    ),
  };
}

async function figureOf(name: string) {
  const card = await screen.findByRole("region", { name });
  return waitFor(() => {
    const found = card.querySelector<HTMLElement>("[role=figure]");
    if (!found) throw new Error("The bar chart is not drawn yet.");
    return found;
  });
}

describe("what a card's answer offers", () => {
  useBoxes(1200, 800);

  it("waits for the reading of the revision its answer is for, then offers that one's drills", async () => {
    const api = shop();
    const tab = openDashboard(api);
    await figureOf("Orders by status");
    // The page has read the question, at revision 1, for what clicks mean.
    await waitFor(() => expect(tableReads(api)).toEqual(READ_IN_ROUNDS));

    // Someone filters it; the dashboard is read again, the page's reading of the question is held.
    someoneFiltersIt(api);
    api.questionReadsGate.close();
    await act(() =>
      tab.queryClient.invalidateQueries({
        queryKey: apiKey(dashboardRoutes.get, { params: { id: DASHBOARD_ID } }),
      }),
    );
    await figureOf("Big orders by status");
    await waitFor(() => expect(api.runs).toHaveLength(2));
    const card = screen.getByRole("region", { name: "Big orders by status" });
    await waitFor(() => expect(card.querySelector("[data-stale], [aria-busy=true]")).toBeNull());
    (await figureOf("Big orders by status")).focus();
    const user = userEvent.setup();
    await user.keyboard("{ArrowRight}{Enter}");
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    // Nothing built from revision 1: the menu waits, and says so.
    expect(within(menu).getByText("Loading the choices")).toBeDefined();
    expect(menu.getAttribute("aria-busy")).toBe("true");
    expect(within(menu).queryAllByRole("menuitem")).toEqual([]);

    api.questionReadsGate.release();
    const see = await within(menu).findByRole("menuitem", { name: "See these Orders" });
    expect(menu.getAttribute("aria-busy")).toBeNull();
    expect(
      within(menu).getByRole("menuitem", { name: "Filter this dashboard by Status is Paid" }),
    ).toBeDefined();
    await user.click(see);

    // The rows it opens are the rows the number counted: revision 2's filter, and the bar's.
    await waitFor(() => expect(tab.router.state.location.pathname).toBe("/question/new"));
    const q = (tab.router.state.location.search as { q?: string }).q ?? "";
    const opened = readDraftAddress(tab.keep, q);
    if (opened.kind !== "draft") throw new Error(`The drill opened ${opened.kind}.`);
    const drilled = opened.draft.query;
    if (drilled.type !== "structured") throw new Error("The drill opened SQL.");
    const filters = JSON.stringify(drilled.stages.flatMap((stage) => stage.filters));
    expect(filters).toContain(JSON.stringify(bigOnly));
    expect(filters).toContain('"Paid"');
  });

  it("goes on when the reading arrives for a newer revision than the answer, instead of waiting on", async () => {
    const api = shop();
    // The page's reading of the question is held from the start.
    api.questionReadsGate.close();
    const tab = openDashboard(api);
    await figureOf("Orders by status");
    await waitFor(() => expect(api.runs).toHaveLength(1));
    // Someone saves revision 2 while the card shows revision 1's answer.
    someoneFiltersIt(api);
    (await figureOf("Orders by status")).focus();
    const user = userEvent.setup();
    await user.keyboard("{ArrowRight}{Enter}");
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    expect(within(menu).getByText("Loading the choices")).toBeDefined();

    // The reading arrives, of revision 2: the dashboard is read again and the card answered for
    // it, and the menu opened on the old answer goes with it.
    api.questionReadsGate.release();
    await figureOf("Big orders by status");
    await waitFor(() => expect(screen.queryByText("Loading the choices")).toBeNull());
    await waitFor(() => expect(api.runs).toHaveLength(2));
    const card = screen.getByRole("region", { name: "Big orders by status" });
    await waitFor(() => expect(card.querySelector("[data-stale], [aria-busy=true]")).toBeNull());
    (await figureOf("Big orders by status")).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    const again = await screen.findByRole("menu", { name: "Explore this value" });
    expect(await within(again).findByRole("menuitem", { name: "See these Orders" })).toBeDefined();
    expect(tab.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
  });

  it("draws the card from its answer while its tables are read late, round after round", async () => {
    const api = shop();
    api.fieldReadsGate.close();
    openDashboard(api);
    const figure = await figureOf("Orders by status");
    // The first round is asked for and held: the card is drawn all the same.
    await waitFor(() => expect(tableReads(api)).toEqual([["orders"]]));
    figure.focus();
    const user = userEvent.setup();
    await user.keyboard("{ArrowRight}{Enter}");
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    expect(within(menu).getByText("Loading the choices")).toBeDefined();
    expect(menu.getAttribute("aria-busy")).toBe("true");

    // The first round answers; the second, for the table a key leads to, is held in turn.
    api.fieldReadsGate.release();
    api.fieldReadsGate.close();
    await waitFor(() => expect(tableReads(api)).toEqual(READ_IN_ROUNDS));
    expect(figure.isConnected).toBe(true);
    expect(within(menu).getByText("Loading the choices")).toBeDefined();
    expect(within(menu).queryAllByRole("menuitem")).toEqual([]);

    api.fieldReadsGate.release();
    expect(await within(menu).findByRole("menuitem", { name: "See these Orders" })).toBeDefined();
    expect(menu.getAttribute("aria-busy")).toBeNull();
    expect(figure.isConnected).toBe(true);
  });

  it("reads the questions of every card in one request, each refused or read on its own", async () => {
    const api = shop();
    const { orders, customers } = QUESTIONS;
    api.answer = () => QUESTIONS.byStatus.answer();
    for (const [index, { question }] of [orders, customers].entries()) {
      const shown = { ...question, visualization: before.visualization };
      api.board.cards.push(
        questionCard(
          shownOf(shown),
          { x: 0, y: 7 * (index + 1), w: 12, h: 7 },
          { questionId: question.id },
        ),
      );
    }
    // Taken from the person since the dashboard was read.
    api.questions.delete(orders.question.id);
    openDashboard(api);
    await waitFor(() => expect(questionReads(api)).toHaveLength(1));
    expect(questionReads(api)[0]?.toSorted()).toEqual(
      [before.id, orders.question.id, customers.question.id].toSorted(),
    );

    const user = userEvent.setup();
    (await figureOf("Orders")).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    const refused = await screen.findByRole("menu", { name: "Explore this value" });
    expect(
      await within(refused).findByText(
        "There is no such question, or you do not have access to it.",
      ),
    ).toBeDefined();
    await user.keyboard("{Escape}");
    (await figureOf("Orders by status")).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    expect(await screen.findByRole("menuitem", { name: "See these Orders" })).toBeDefined();
  });

  it("reads the saved questions the cards are built on in one request, each once", async () => {
    const api = shop();
    const { orders, customers } = QUESTIONS;
    api.answer = () => QUESTIONS.byStatus.answer();
    // Three cards: two built on "Orders", one on "Customers".
    const built = [orders.question, orders.question, customers.question].map((source, index) => ({
      ...before,
      id: `0193b000-0000-7000-8000-0000000f020${index}`,
      name: `Built on another ${index}`,
      query: {
        ...(before.query as StructuredQuery),
        source: { type: "question" as const, questionId: source.id },
      },
    }));
    for (const [index, question] of built.entries()) {
      api.questions.set(question.id, question);
      api.board.cards.push(
        questionCard(
          shownOf(question),
          { x: 0, y: 7 * (index + 1), w: 12, h: 7 },
          { questionId: question.id },
        ),
      );
    }
    openDashboard(api);
    await waitFor(() => expect(questionReads(api)).toHaveLength(2));
    expect(questionReads(api).map((ids) => ids.toSorted())).toEqual([
      [before.id, ...built.map((question) => question.id)].toSorted(),
      [orders.question.id, customers.question.id].toSorted(),
    ]);
  });

  it("keeps unrelated choices live and retries only the failed saved input", async () => {
    const api = shop();
    const source = QUESTIONS.customers.question;
    const held = {
      gate: new Gate(),
      failure: {
        status: 503,
        body: { error: { code: "unavailable", message: "This input failed." } },
      },
    };
    held.gate.close();
    api.inputs.set(source.id, held);
    const other = { ...before, id: QUESTIONS.orders.question.id, name: "Nested status" };
    api.answer = () => QUESTIONS.byStatus.answer();
    api.questions.set(other.id, {
      ...other,
      query: {
        ...(other.query as StructuredQuery),
        source: { type: "question", questionId: source.id },
      },
    });
    api.board.cards.push(
      questionCard(shownOf(other), { x: 12, y: 0, w: 12, h: 7 }, { questionId: other.id }),
    );
    openDashboard(api);
    const count = (id: string) => questionReads(api).filter((ids) => ids.includes(id)).length;
    await waitFor(() => expect(count(source.id)).toBe(1));
    const user = userEvent.setup();
    (await figureOf("Orders by status")).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    await screen.findByRole("menuitem", { name: "See these Orders" });
    await user.keyboard("{Escape}");
    held.gate.release();
    (await figureOf("Nested status")).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    await screen.findByText("This input failed.");
    api.inputs.delete(source.id);
    await user.click(screen.getByRole("menuitem", { name: "Retry" }));
    await waitFor(() => expect(count(source.id)).toBe(2));
    await waitFor(() => expect(screen.queryByText("Loading the choices")).toBeNull());
    expect(screen.queryByText("This input failed.")).toBeNull();
    expect(count(before.id)).toBe(1);
    expect(count(other.id)).toBe(1);
  });

  it("retries failed fields without reading the healthy question again", async () => {
    const api = shop();
    api.refuseFieldReads = {
      status: 503,
      body: { error: { code: "unavailable", message: "These fields failed." } },
    };
    openDashboard(api);
    const user = userEvent.setup();
    (await figureOf("Orders by status")).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    await screen.findByText("These fields failed.");
    api.refuseFieldReads = null;
    await user.click(screen.getByRole("menuitem", { name: "Retry" }));
    await screen.findByRole("menuitem", { name: "See these Orders" });
    expect(questionReads(api)).toEqual([[before.id]]);
    expect(tableReads(api)).toEqual([READ_IN_ROUNDS[0], ...READ_IN_ROUNDS]);
  });

  it("says a reading that failed, with Retry in the menu's place", async () => {
    const api = shop();
    api.refuseQuestionReads = {
      status: 503,
      body: { error: { code: "unavailable", message: "Novi's server is restarting. Try again." } },
    };
    openDashboard(api);
    await figureOf("Orders by status");
    await waitFor(() => expect(questionReads(api).length).toBeGreaterThan(0));
    (await figureOf("Orders by status")).focus();
    const user = userEvent.setup();
    await user.keyboard("{ArrowRight}{Enter}");
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    expect(await within(menu).findByText("Novi's server is restarting. Try again.")).toBeDefined();
    expect(within(menu).queryByText("Loading the choices")).toBeNull();

    api.refuseQuestionReads = null;
    // Retry from the keyboard: the item goes while the reading comes, and the keyboard stays in
    // the menu, on its first choice once the choices come, where the arrow keys go on.
    within(menu).getByRole("menuitem", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(await within(menu).findByRole("menuitem", { name: "See these Orders" })).toBeDefined();
    const choices = within(menu).getAllByRole("menuitem");
    await waitFor(() => expect(document.activeElement).toBe(choices[0]));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(choices[1]);
  });

  it("says where a filter would be wired that the card's question could not be read, with Retry", async () => {
    const api = shop();
    api.refuseQuestionReads = {
      status: 503,
      body: { error: { code: "unavailable", message: "Novi's server is restarting. Try again." } },
    };
    openDashboard(api);
    await figureOf("Orders by status");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Add a filter" }));
    await user.click(screen.getByRole("menuitem", { name: "Date range" }));
    const drawer = await screen.findByRole("dialog");
    expect(
      await within(drawer).findByText("Novi's server is restarting. Try again."),
    ).toBeDefined();
    expect(within(drawer).queryByText("Loading…")).toBeNull();
    api.refuseQuestionReads = null;
    await user.click(within(drawer).getByRole("button", { name: "Retry" }));
    // The message goes as the reading starts again, and the choice opens once it has come.
    await waitFor(() =>
      expect(
        within(drawer).getByRole("combobox", { name: "Orders by status" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(within(drawer).queryByText("Novi's server is restarting. Try again.")).toBeNull();
  });

  it("offers no download or picture of an answer that is out of date", async () => {
    const api = shop();
    openDashboard(api);
    await figureOf("Orders by status");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Options for Orders by status" }));
    expect(await screen.findByRole("menuitem", { name: "CSV" })).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "SVG" })).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "PNG" })).toBeDefined();
    await user.keyboard("{Escape}");

    // The question changed and the dashboard is not read again yet: the answer, for revision 2,
    // is not the answer to the card as the page shows it.
    api.questions.set(after.id, after);
    api.readsGate.close();
    api.questionReadsGate.close();
    await user.click(screen.getByRole("button", { name: "Options for Orders by status" }));
    await user.click(await screen.findByRole("menuitem", { name: "Refresh" }));
    const card = screen.getByRole("region", { name: "Orders by status" });
    await waitFor(() => expect(card.querySelector("[data-stale]")).not.toBeNull());
    await user.click(screen.getByRole("button", { name: "Options for Orders by status" }));
    await screen.findByRole("menuitem", { name: "Open saved question" });
    expect(screen.queryByRole("menuitem", { name: "CSV" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "JSON lines" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "SVG" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "PNG" })).toBeNull();
    api.readsGate.release();
    api.questionReadsGate.release();
  });
});

describe("a picture of a card's chart", () => {
  useBoxes(1200, 800);

  it("is saved under the card's title, made in the browser", async () => {
    URL.createObjectURL = vi.fn(() => "blob:novi");
    URL.revokeObjectURL = vi.fn();
    const saved: string[] = [];
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    try {
      const api = shop();
      openDashboard(api);
      await figureOf("Orders by status");
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Options for Orders by status" }));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getByText("Picture of the chart")).toBeDefined();
      await user.click(within(menu).getByRole("menuitem", { name: "SVG" }));
      await waitFor(() => expect(saved).toEqual(["Orders by status.svg"]));
      const file = vi.mocked(URL.createObjectURL).mock.calls.at(-1)?.[0];
      expect(file instanceof Blob ? file.type : undefined).toBe("image/svg+xml");
      expect(api.callsTo("POST", /download$/)).toEqual([]);
    } finally {
      clicked.mockRestore();
    }
  });
});

describe("a card whose question someone took away", () => {
  useBoxes(1200, 800);

  // As the server answers: a card's run of a question the person may no longer see is refused; one
  // in the trash runs for no one, so it is not found. The dashboard read again then says why, in
  // its own words, to whoever may see the question, and to anyone else only that it is not theirs.
  it.each([
    {
      what: "moved out of the person's sight",
      run: { code: "forbidden", message: "You do not have access to this question." },
      card: { available: false as const },
      shown: "A question you don't have access to",
      says: "You don't have access to this question",
    },
    {
      what: "put in the trash",
      run: {
        code: "not-found",
        message: "There is no such question, or you do not have access to it.",
      },
      card: { available: false as const, message: "This question is in the trash." },
      shown: "A question that cannot be shown",
      says: "This question is in the trash.",
    },
  ])("$what: says what the dashboard says of it now, at the next run", async (taken) => {
    const api = shop();
    openDashboard(api);
    await figureOf("Orders by status");

    // Someone takes it away: its runs are refused, and the dashboard no longer shows it.
    api.answer = () => taken.run;
    api.board = {
      ...api.board,
      cards: api.board.cards.map((card) =>
        card.kind === "question" ? { ...card, question: taken.card } : card,
      ),
    };
    const reads = api.callsTo("GET", new RegExp(`/dashboards/${DASHBOARD_ID}$`)).length;
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Refresh" }));

    await waitFor(() =>
      expect(api.callsTo("GET", new RegExp(`/dashboards/${DASHBOARD_ID}$`)).length).toBe(reads + 1),
    );
    const card = await screen.findByRole("region", { name: taken.shown });
    expect(card.textContent).toContain(taken.says);
    expect(screen.queryByRole("region", { name: "Orders by status" })).toBeNull();
    expect(screen.queryByText("Orders by status")).toBeNull();
    expect(screen.queryByRole("button", { name: "Options for Orders by status" })).toBeNull();
  });
});
