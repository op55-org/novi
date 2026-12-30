import type { CardWiring, Parameter, Question, TemplateTag } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, dashboard, parameter, questionCard } from "./fixtures.ts";
import {
  addFilter,
  FakeDashboardApi,
  filterQuestions,
  openDashboard,
  QUESTIONS,
  question,
  shownOf,
} from "./harness.tsx";

/** A filter made and changed by choosing a column, on the dashboard's page. */

const status = parameter("Status", "text", {
  id: "status",
  multiple: true,
  values: { source: "targets" },
});
const { orders, byStatus, customers } = QUESTIONS;
const wired = (name: string): CardWiring[] => [
  { parameterId: status.id, target: columnTarget(name) },
];

/** A question in SQL whose variable is a filter on a field of the orders. */
const inSql = (tag: Partial<TemplateTag> = {}): Question =>
  question("0193b000-0000-7000-8000-00000000a020", "Orders in SQL", {
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: orders.question.datasourceId,
    text: "select count(*) from orders where {{state}}",
    tags: [
      {
        name: "state",
        type: "text",
        kind: "field-filter",
        multiple: true,
        field: { schema: null, table: "orders", column: "status" },
        ...tag,
      },
    ],
  });

type Shown = { question: Question; wiring?: CardWiring[] };

function board(shown: (Shown | "hidden")[], parameters: Parameter[] = []) {
  const api = new FakeDashboardApi();
  api.board = dashboard({
    parameters,
    cards: shown.map((each, index) => {
      const at = { x: 0, y: index * 4, w: 12, h: 4 };
      if (each === "hidden") return questionCard({ available: false }, at);
      api.questions.set(each.question.id, each.question);
      const { question, wiring } = each;
      return questionCard(shownOf(question), at, {
        questionId: question.id,
        ...(wiring && { wiring }),
      });
    }),
  });
  return api;
}

async function editing(api: FakeDashboardApi) {
  openDashboard(api);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  await screen.findByRole("button", { name: "Save" });
  const settings = async (name = "Status") => {
    await user.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));
    return screen.findByRole("dialog", { name });
  };
  const column = (drawer: HTMLElement) => within(drawer).getByRole("combobox", { name: "Column" });
  const choose = async (drawer: HTMLElement, name: string) => {
    await user.click(column(drawer));
    await user.click(await screen.findByRole("option", { name: new RegExp(`^${name}`) }));
  };
  const save = async () => {
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    return api.board;
  };
  return { user, settings, column, choose, save };
}

const wiresOf = (api: FakeDashboardApi) =>
  api.board.cards.map((card) => (card.kind === "question" ? card.wiring : []));

describe("a filter's column", () => {
  useBoxes(1200, 800);

  it("is chosen from the questions' columns by keyboard, and is one step of Undo", async () => {
    const api = board([orders, byStatus, customers]);
    const { user } = await editing(api);
    const add = await screen.findByRole("button", { name: "Add a filter" });
    add.focus();
    await user.keyboard("{Enter}");
    const list = await screen.findByRole("listbox", { name: "Columns" });
    const ofCustomers = await within(list).findByRole("group", { name: "Customers" });
    expect(within(list).getAllByRole("group")[0]?.textContent).toContain("Orders");
    expect(within(list).getByRole("option", { name: "Status 2 of 3 questions" })).toBeDefined();
    expect(
      within(ofCustomers).getByRole("option", { name: "Country 3 of 3 questions" }),
    ).toBeDefined();
    await user.keyboard("country{Enter}");
    const drawer = await screen.findByRole("dialog", { name: "Country" });
    expect(within(drawer).getByRole("button", { name: /^Questions/ }).textContent).toContain(
      "3 of 3",
    );
    // Focus is in its settings, and goes back to what adds one.
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    await waitFor(() => expect(list.isConnected).toBe(false));
    await user.tab();
    expect(document.activeElement).toBe(within(drawer).getByRole("textbox", { name: "Name" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(add));
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.queryByRole("button", { name: /^Country/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Undo" }).hasAttribute("disabled")).toBe(true);
  });

  it("changes on every card at once, with its name and kind, and keeps its address", async () => {
    const filter: Parameter = { ...status, default: ["Paid"] };
    const api = board(
      [
        { ...orders, wiring: wired("status") },
        { ...byStatus, wiring: wired("status") },
      ],
      [filter],
    );
    const { user, settings, column, choose, save } = await editing(api);
    const drawer = await settings();
    await waitFor(() => expect(column(drawer).textContent).toBe("StatusOrders"));
    await choose(drawer, "Created at");
    await screen.findByRole("dialog", { name: "Created at" });
    await waitFor(() => expect(document.activeElement).toBe(column(drawer)));
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByRole("dialog", { name: "Status" });
    expect(screen.getByRole("button", { name: "Undo" }).hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Redo" }));
    await save();
    expect(api.board.parameters).toEqual([
      { id: status.id, name: "Created at", slug: "status", type: "date-range" },
    ]);
    expect(wiresOf(api)).toEqual([wired("created_at"), wired("created_at")]);
  });

  it("is asked for as a day or a period in its condition, which keeps its wires", async () => {
    const api = board([orders]);
    const { user, save } = await editing(api);
    const drawer = await addFilter(user, "Created at");
    const condition = () => within(drawer).getByRole("combobox", { name: "Condition" });
    expect(condition().textContent).toBe("In a period");
    await user.click(condition());
    await user.click(await screen.findByRole("option", { name: "Before" }));
    expect(condition().textContent).toBe("Before");
    await save();
    expect(api.board.parameters).toMatchObject([{ type: "date", operator: "less-than" }]);
    expect(wiresOf(api)[0]).toHaveLength(1);
  });

  it("opens the questions where one differs, and names what it filters there", async () => {
    const api = board(
      [
        { ...orders, wiring: wired("status") },
        { ...byStatus, wiring: wired("status") },
        { ...customers, wiring: wired("name") },
        {
          question: inSql({ kind: "value", field: undefined }),
          wiring: [{ parameterId: status.id, target: { type: "tag", name: "state" } }],
        },
      ],
      [status],
    );
    const { user, settings, choose } = await editing(api);
    const drawer = await settings();
    const toggle = within(drawer).getByRole("button", { name: /^Questions/ });
    await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("true"));
    expect(within(drawer).getByText("Filtered by Name of Customers")).toBeDefined();
    expect(within(drawer).getByText("Filtered by state")).toBeDefined();
    // Mending the last one leaves it open under the person's hand.
    const card = await filterQuestions(user, drawer);
    for (const name of ["Customers", "Orders in SQL"]) {
      await user.click(card(name));
      await user.click(await screen.findByRole("option", { name: "Not filtered" }));
    }
    expect(within(drawer).queryByText(/^Filtered by/)).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await choose(drawer, "Country");
    expect(toggle.textContent).toContain("3 of 4");
  });

  it("opens the questions as one stops matching", async () => {
    const { user } = await editing(board([{ question: inSql() }]));
    const drawer = await addFilter(user, "Status");
    const toggle = within(drawer).getByRole("button", { name: /^Questions/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await user.click(within(drawer).getByRole("combobox", { name: "Condition" }));
    await user.click(await screen.findByRole("option", { name: "Is not" }));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("0 of 1");
    expect(within(drawer).getByText("No longer matches")).toBeDefined();
  });

  it("reaches a question that comes after every choice, which Save waits for", async () => {
    const api = board([{ question: inSql() }, orders]);
    api.fieldReadsGate.close();
    const { user, save } = await editing(api);
    const count = (drawer: HTMLElement) =>
      within(drawer).getByRole("button", { name: /^Questions/ }).textContent;
    const first = await addFilter(user, "Status");
    expect(count(first)).toContain("1 of 2");
    await user.type(within(first).getByRole("textbox", { name: "Name" }), " now");
    await user.click(within(first).getByRole("button", { name: "Close" }));
    const second = await addFilter(user, "Status");
    const saving = () => screen.getByRole("button", { name: "Save" }).hasAttribute("disabled");
    expect(saving()).toBe(true);
    expect(screen.getByText(/^Connecting a question to the filters/)).toBeDefined();
    api.fieldReadsGate.release();
    await waitFor(() => expect(count(second)).toContain("2 of 2"));
    expect(saving()).toBe(false);
    expect(screen.queryByText(/^Connecting/)).toBeNull();
    await save();
    expect(api.board.parameters.map((each) => each.name)).toEqual(["Status now", "Status"]);
    expect(wiresOf(api).map((wires) => wires.length)).toEqual([2, 2]);
  });

  it("is saved without waiting for a question, which is connected to nothing new", async () => {
    const older = parameter("Older", "text", { id: "older", multiple: true });
    const before = [{ parameterId: older.id, target: columnTarget("status") }];
    const state: CardWiring = { parameterId: older.id, target: { type: "tag", name: "state" } };
    const sql = { question: inSql(), wiring: [state] };
    const api = board([sql, { ...orders, wiring: before }], [older]);
    api.fieldReadsGate.close();
    const { user, settings, choose, save } = await editing(api);
    const added = await addFilter(user, "Status");
    await user.click(within(added).getByRole("button", { name: "Close" }));
    // On this column already, by what is read of it.
    await choose(await settings("Older"), "Status");
    await user.click(screen.getByRole("button", { name: "Don't wait" }));
    expect(screen.queryByText(/^Connecting/)).toBeNull();
    // Read after all, it is not wired behind the person's back.
    api.fieldReadsGate.release();
    const card = await filterQuestions(user, screen.getByRole("dialog"));
    await waitFor(() => expect(card("Orders").textContent).not.toContain("Loading"));
    const saved = await save();
    const orderCard = saved.cards[1];
    expect(orderCard?.kind === "question" && orderCard.wiring).toEqual(before);
  });

  it("is saved without a question that cannot be read, which is said and not counted", async () => {
    const api = board([{ question: inSql() }, orders]);
    api.fieldReadsGate.close();
    api.refuseFieldReads = {
      status: 503,
      body: { error: { code: "unavailable", message: "The server is restarting." } },
    };
    const { save } = await editing(api);
    const drawer = await addFilter(userEvent.setup(), "Status");
    api.fieldReadsGate.release();
    expect(await within(drawer).findByText(/The server is restarting/)).toBeDefined();
    expect(within(drawer).getByRole("button", { name: /^Questions/ }).textContent).toContain(
      "1 of 2",
    );
    await save();
    expect(wiresOf(api).map((wires) => wires.length)).toEqual([1, 0]);
  });

  it("keeps the wire of a question that cannot be read, whose row says so", async () => {
    const api = board([{ ...orders, wiring: wired("status") }], [status]);
    api.refuseFieldReads = {
      status: 503,
      body: { error: { code: "unavailable", message: "The server is restarting." } },
    };
    const { user, settings } = await editing(api);
    const drawer = await settings();
    const card = await filterQuestions(user, drawer);
    await waitFor(() => expect(card("Orders").textContent).toContain("Connected"));
    expect(within(drawer).getByRole("button", { name: /^Questions/ }).textContent).toContain(
      "0 of 1",
    );
  });

  it("is shown for each wire of a card with two, and a card is never wired twice to one", async () => {
    const amount: Parameter = { ...status, type: "number", name: "Total", slug: "total" };
    const api = board([{ ...orders, wiring: [...wired("total"), ...wired("id")] }], [amount]);
    const { user, settings, save } = await editing(api);
    const drawer = await settings("Total");
    const card = await filterQuestions(user, drawer);
    await waitFor(() => expect(card("Orders").textContent).toContain("Total"));
    expect(card("Orders (2)").textContent).toContain("ID");
    await user.click(card("Orders (2)"));
    await user.click(await screen.findByRole("option", { name: "Total" }));
    expect(within(drawer).queryByRole("combobox", { name: "Orders (2)" })).toBeNull();
    // Each is changed alone.
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await user.click(await within(drawer).findByRole("combobox", { name: "Orders (2)" }));
    await user.click(await screen.findByRole("option", { name: "Not filtered" }));
    expect(card("Orders").textContent).toContain("Total");
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await user.click(await within(drawer).findByRole("combobox", { name: "Orders (2)" }));
    await user.click(await screen.findByRole("option", { name: "Total" }));
    await save();
    expect(wiresOf(api)).toEqual([wired("total")]);
  });

  it("keeps the keyboard on a question's line as what is filtered there changes", async () => {
    const amount: Parameter = { ...status, type: "number", name: "Total", slug: "total" };
    const api = board([{ ...orders, wiring: [...wired("total"), ...wired("id")] }], [amount]);
    const { user, settings } = await editing(api);
    const drawer = await settings("Total");
    const card = await filterQuestions(user, drawer);
    await waitFor(() => expect(card("Orders").textContent).toContain("Total"));
    const choose = async (line: string, column: string) => {
      card(line).focus();
      await user.keyboard("{Enter}");
      await screen.findByRole("option", { name: column });
      await user.keyboard(`${column}{Enter}`);
      await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
    };
    const orderLine = card("Orders");
    await choose("Orders", "Not filtered");
    // Its only line now is the one that was second.
    await waitFor(() => expect(document.activeElement).toBe(card("Orders")));
    expect(card("Orders")).toBe(orderLine);
    await choose("Orders", "Total");
    await waitFor(() => expect(document.activeElement).toBe(orderLine));
    expect(orderLine.textContent).toContain("Total");
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await user.click(screen.getByRole("button", { name: "Undo" }));
    // The second line goes with its connection, and leaves the keyboard to the first.
    await choose("Orders (2)", "Not filtered");
    expect(within(drawer).queryByRole("combobox", { name: "Orders (2)" })).toBeNull();
    expect(document.activeElement).toBe(card("Orders"));
  });

  it("stays where a saved filter may be on a card the person cannot see", async () => {
    const api = board([{ ...orders, wiring: wired("status") }, "hidden"], [status]);
    const { user, settings, column } = await editing(api);
    expect(column(await settings()).hasAttribute("disabled")).toBe(true);
    // One of their own is theirs to change.
    const mine = await addFilter(user, "Country");
    expect(column(mine).hasAttribute("disabled")).toBe(false);
  });

  it("says in a line that there is nothing to filter", async () => {
    const { user } = await editing(board(["hidden"]));
    await user.click(await screen.findByRole("button", { name: "Add a filter" }));
    expect(await screen.findByText("No question here has a column to filter.")).toBeDefined();
  });
});

describe("a link with a value its filter no longer takes", () => {
  useBoxes(1200, 800);

  it("is refused by the cards it filters, not left out, until the reader clears it", async () => {
    const total = parameter("Total", "number", { id: "total" });
    const api = board(
      [{ ...orders, wiring: [{ parameterId: total.id, target: columnTarget("total") }] }],
      [total],
    );
    const answer = api.answer;
    api.answer = (id, ...rest) =>
      id === orders.question.id ? orders.answer(81) : answer(id, ...rest);
    const values = encodeURIComponent(JSON.stringify({ total: "paid" }));
    openDashboard(api, `/dashboard/${api.board.id}?~values=${values}`);
    const card = await screen.findByRole("region", { name: "Orders" });
    expect(await within(card).findByText(/Total: Expected a number/)).toBeDefined();
    expect(within(card).queryByText("81")).toBeNull();
    expect(screen.getByText("The value in this link does not fit Total.")).toBeDefined();
    await userEvent.setup().click(screen.getByRole("button", { name: "Clear Total" }));
    expect(await within(card).findByText("81")).toBeDefined();
    expect(screen.queryByText(/does not fit/)).toBeNull();
  });
});
