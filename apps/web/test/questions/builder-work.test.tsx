import type { ResultColumn, StructuredQuery } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { column, resultOf } from "../dashboards/harness.tsx";
import { toastSaying } from "../toast.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { ordersQuery } from "./fixtures.tsx";
import { ANA, type FakeQuestionApi, openQuestion, PASSWORD, savedQuestion } from "./harness.tsx";
import { add, ORDERS, ran, said, shop } from "./shop.tsx";

/**
 * What holds on every screen holds for the builder's newer parts: a draft
 * that holds data from another table, a column of one's own with a long
 * formula, a summary by formula, and a filter on the result comes back
 * after a reload and after a session that ends, and is kept on top of
 * someone else's save; each of their editors is undone and done again, and
 * Escape drops its edit unsaved; and an answer on its way while one of
 * them changes leaves the answer before out of date, taking no clicks.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  localStorage.clear();
});

type User = ReturnType<typeof userEvent.setup>;

/** A formula of about 4,000 characters, far past what an address could hold, within an expression's bounds. */
const LONG = `[Total]${" + 0".repeat(999)}`;

/** A column of rows as they are, not grouped or summarized. */
const raw = (name: string, displayName: string, baseType: "string" | "decimal"): ResultColumn => ({
  ...column(name, displayName, "breakout", baseType),
  kind: "raw",
});

/** The shop, answering with rows of Orders' columns. */
function answering(): FakeQuestionApi {
  const api = shop();
  api.answer = () =>
    resultOf(
      [raw("status", "Status", "string"), raw("total", "Total", "decimal")],
      [
        ["paid", "10.00"],
        ["open", "20.00"],
      ],
    );
  return api;
}

/** The question the builder walkthrough builds, through the page, from a new question on Orders. */
async function build(user: User, api: FakeQuestionApi) {
  // Reviews, paired on the customer.
  let popover = await add(user, "Data from another table");
  await user.click(within(popover).getByRole("option", { name: "Reviews" }));
  await user.click(await within(popover).findByRole("combobox", { name: "Column of Orders" }));
  await user.click(
    within(await screen.findByRole("listbox", { name: "Column of Orders" })).getByRole("option", {
      name: /^Customer ID/,
    }),
  );
  await user.click(within(popover).getByRole("combobox", { name: "Column of Reviews" }));
  await user.click(
    within(await screen.findByRole("listbox", { name: "Column of Reviews" })).getByRole("option", {
      name: /^Customer ID/,
    }),
  );
  await user.click(within(popover).getByRole("button", { name: "Add Reviews" }));
  await waitFor(() => expect(said(api)).toBe("Orders with Reviews"));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add" })).toBeNull());

  // Net, by a long formula.
  popover = await add(user, "Column of your own");
  await user.type(within(popover).getByRole("textbox", { name: "Name" }), "Net");
  await user.click(within(popover).getByRole("combobox", { name: "Formula" }));
  await user.paste(LONG);
  await within(popover).findByText("Gives a number");
  await user.click(within(popover).getByRole("button", { name: "Add column" }));
  await waitFor(() => expect(said(api)).toBe("Orders with Reviews, adding Net"));

  // A summary by formula.
  await user.click(await screen.findByRole("button", { name: "Add a measure" }));
  popover = await screen.findByRole("dialog", { name: "Measure" });
  await user.click(within(popover).getByRole("option", { name: "Formula" }));
  await user.keyboard("sum([[Net]) / count()");
  await user.click(within(popover).getByRole("button", { name: "Add summary" }));
  await waitFor(() =>
    expect(said(api)).toBe("Sum of Net ÷ Count from Orders with Reviews, adding Net"),
  );

  // A filter on the result.
  popover = await add(user, "Filter on the result");
  await user.click(within(popover).getByRole("option", { name: /^Sum of Net/ }));
  await user.type(within(popover).getByRole("textbox", { name: "From" }), "1");
  await user.type(within(popover).getByRole("textbox", { name: "To" }), "1000");
  await user.click(within(popover).getByRole("button", { name: "Add filter" }));
  await waitFor(() => expect(ran(api).stages).toHaveLength(2));
}

/** The parts of the built question, as the sentence names them. */
async function builtShown() {
  expect(
    await screen.findByRole("button", { name: /^Data from another table: Reviews/ }),
  ).toBeDefined();
  expect(screen.getByRole("button", { name: "Column of your own: Net" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Measure: Sum of Net ÷ Count" })).toBeDefined();
  expect(
    screen.getByRole("button", { name: /^Filter: Sum of Net ÷ Count is between/ }),
  ).toBeDefined();
}

describe("a draft that holds the builder's newer parts", () => {
  useBoxes(1200, 800);

  it("comes back whole after a reload, its address short however long its formula", async () => {
    const api = answering();
    const tab = openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await build(user, api);
    const built = ran(api);
    expect(JSON.stringify(built).length).toBeGreaterThan(LONG.length);

    const q = () => (tab.router.state.location.search as { q?: string }).q ?? "";
    await waitFor(() => expect(q()).toMatch(/^~/));
    const kept = q();
    expect(kept.length).toBeLessThan(40);

    tab.unmount();
    const again = answering();
    openQuestion(again, `/question/new?q=${kept}`, { reload: true });
    await builtShown();
    await waitFor(() => expect(again.runs.length).toBeGreaterThan(0));
    expect(ran(again)).toEqual(built);
  });

  it("comes back when the session ends and the person signs in again", async () => {
    const api = answering();
    const tab = openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await build(user, api);
    const built = ran(api);
    const at = `${tab.app.location().pathname}${tab.app.location().searchStr}`;

    // The session is ended elsewhere; a read in the background finds out.
    api.person = null;
    await act(() => tab.app.queryClient().invalidateQueries());
    await waitFor(() => expect(tab.app.location().pathname).toBe("/auth/sign-in"));
    expect(screen.queryByRole("button", { name: "Column of your own: Net" })).toBeNull();

    api.person = ANA;
    await user.type(await screen.findByLabelText("Email"), ANA.user.email);
    await user.type(screen.getByLabelText("Password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() =>
      expect(`${tab.app.location().pathname}${tab.app.location().searchStr}`).toBe(at),
    );
    await builtShown();
    const before = api.runs.length;
    await waitFor(() => expect(api.runs.length).toBeGreaterThan(before));
    expect(ran(api)).toEqual(built);
  });

  it("is kept on top of someone else's save of the question", async () => {
    const ID = "0193b000-0000-7000-8000-00000000e001";
    const api = answering();
    const counted: StructuredQuery = {
      ...ordersQuery(),
      stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
    };
    api.questions.set(ID, savedQuestion(ID, "Order count", counted));
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Measure: Count" });

    // Customers through the key, and a column of one's own.
    let popover = await add(user, "Data from another table");
    await user.click(within(popover).getByRole("option", { name: "Customers" }));
    await screen.findByRole("button", { name: "Data from another table: Customers" });
    await user.click(within(popover).getByRole("button", { name: "Done" }));
    popover = await add(user, "Column of your own");
    await user.type(within(popover).getByRole("textbox", { name: "Name" }), "Net");
    await user.click(within(popover).getByRole("combobox", { name: "Formula" }));
    await user.paste(LONG);
    await within(popover).findByText("Gives a number");
    await user.click(within(popover).getByRole("button", { name: "Add column" }));
    await screen.findByRole("button", { name: "Column of your own: Net" });
    await waitFor(() => expect(ran(api).stages[0]?.custom).toHaveLength(1));
    const mine = ran(api);

    // Someone else saves first: a limit of 5.
    api.saveAsSomeoneElse(ID, {
      query: { ...counted, stages: [{ ...counted.stages[0], limit: 5 }] },
    });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const asked = await screen.findByRole("dialog", { name: "Someone else saved this question" });
    await user.click(
      within(asked).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    expect(await screen.findByText("Yours replaced their changes to what it asks")).toBeDefined();
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();
    await waitFor(() => expect(api.questions.get(ID)?.revision).toBe(3));
    expect(api.updates.at(-1)).toMatchObject({ revision: 2 });
    expect(api.questions.get(ID)?.query).toEqual(mine);
  });
});

/** Undo and Redo, which the page offers beside the sentence. */
const undo = (user: User) => user.click(screen.getByRole("button", { name: "Undo" }));
const redo = (user: User) => user.click(screen.getByRole("button", { name: "Redo" }));

/** Opens a part of the sentence by its button's name; the editor it opened. */
async function open(user: User, name: string | RegExp, editor: string) {
  await user.click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog", { name: editor });
}

/** Waits for the editor to close, then that nothing more was run. */
async function closedUnchanged(api: FakeQuestionApi, runs: number, editor: string) {
  await waitFor(() => expect(screen.queryByRole("dialog", { name: editor })).toBeNull());
  await act(() => new Promise((done) => setTimeout(done, 300)));
  expect(api.runs).toHaveLength(runs);
}

describe("the builder's newer editors", () => {
  useBoxes(1200, 800);

  it("data from another table: undone and done again; Escape adds no join half paired", async () => {
    const api = answering();
    openQuestion(api, ORDERS);
    const user = userEvent.setup();
    const popover = await add(user, "Data from another table");
    await user.click(within(popover).getByRole("option", { name: "Customers" }));
    await screen.findByRole("button", { name: "Data from another table: Customers" });
    await user.click(within(popover).getByRole("radio", { name: "Only rows that match in both" }));
    await waitFor(() => expect(said(api)).toBe("Orders with matching Customers"));
    await user.click(within(popover).getByRole("button", { name: "Done" }));

    await undo(user);
    await waitFor(() => expect(said(api)).toBe("Orders with Customers"));
    await undo(user);
    await waitFor(() => expect(said(api)).toBe("Orders"));
    await redo(user);
    await waitFor(() => expect(said(api)).toBe("Orders with Customers"));
    await redo(user);
    await waitFor(() => expect(said(api)).toBe("Orders with matching Customers"));

    // Reviews half paired, then Escape: nothing is added.
    const runs = api.runs.length;
    const again = await add(user, "Data from another table");
    await user.click(within(again).getByRole("option", { name: "Reviews" }));
    await user.click(await within(again).findByRole("combobox", { name: "Column of Orders" }));
    await user.click(
      within(await screen.findByRole("listbox", { name: "Column of Orders" })).getByRole("option", {
        name: /^Customer ID/,
      }),
    );
    await user.keyboard("{Escape}");
    await user.keyboard("{Escape}");
    await closedUnchanged(api, runs, "Add");
    expect(said(api)).toBe("Orders with matching Customers");
  });

  it("a column of one's own: undone and done again; Escape drops a changed formula", async () => {
    const api = answering();
    openQuestion(api, ORDERS);
    const user = userEvent.setup();
    const popover = await add(user, "Column of your own");
    await user.type(within(popover).getByRole("textbox", { name: "Name" }), "Net");
    await user.click(within(popover).getByRole("combobox", { name: "Formula" }));
    await user.paste("[Total] - 1");
    await user.click(within(popover).getByRole("button", { name: "Add column" }));
    await waitFor(() => expect(ran(api).stages[0]?.custom).toHaveLength(1));

    let editor = await open(user, "Column of your own: Net", "Column of your own");
    const formula = within(editor).getByRole("combobox", { name: "Formula" });
    await user.clear(formula);
    await user.paste("[Total] - 2");
    await user.click(within(editor).getByRole("button", { name: "Update column" }));
    const minus = (amount: number) => ({ fn: "-", args: [col("total"), lit(amount)] });
    await waitFor(() => expect(ran(api).stages[0]?.custom?.[0]?.expr).toMatchObject(minus(2)));
    const two = ran(api);

    await undo(user);
    await waitFor(() => expect(ran(api).stages[0]?.custom?.[0]?.expr).toMatchObject(minus(1)));
    await undo(user);
    await waitFor(() => expect(ran(api).stages[0]?.custom).toBeUndefined());
    await redo(user);
    await redo(user);
    await waitFor(() => expect(ran(api)).toEqual(two));

    // Changed, then Escape: the formula stays as it was, and nothing runs.
    const runs = api.runs.length;
    editor = await open(user, "Column of your own: Net", "Column of your own");
    await user.clear(within(editor).getByRole("combobox", { name: "Formula" }));
    await user.paste("[Total] * 100");
    await user.keyboard("{Escape}");
    await closedUnchanged(api, runs, "Column of your own");
    expect(ran(api)).toEqual(two);
  });

  it("a summary by formula: undone and done again; Escape drops a changed formula", async () => {
    const api = answering();
    openQuestion(api, ORDERS);
    const user = userEvent.setup();
    let editor = await open(user, "Add a measure", "Measure");
    await user.click(within(editor).getByRole("option", { name: "Formula" }));
    await user.keyboard("sum([[Total]) / count()");
    await user.click(within(editor).getByRole("button", { name: "Add summary" }));
    await waitFor(() => expect(said(api)).toBe("Sum of Total ÷ Count from Orders"));

    editor = await open(user, "Measure: Sum of Total ÷ Count", "Measure");
    await user.clear(within(editor).getByRole("combobox", { name: "Formula" }));
    await user.keyboard("max([[Total]) / count()");
    await user.click(within(editor).getByRole("button", { name: "Update summary" }));
    await waitFor(() => expect(said(api)).toBe("Maximum of Total ÷ Count from Orders"));

    await undo(user);
    await waitFor(() => expect(said(api)).toBe("Sum of Total ÷ Count from Orders"));
    await undo(user);
    await waitFor(() => expect(said(api)).toBe("Orders"));
    await redo(user);
    await redo(user);
    await waitFor(() => expect(said(api)).toBe("Maximum of Total ÷ Count from Orders"));

    const runs = api.runs.length;
    editor = await open(user, "Measure: Maximum of Total ÷ Count", "Measure");
    await user.clear(within(editor).getByRole("combobox", { name: "Formula" }));
    await user.keyboard("count()");
    await user.keyboard("{Escape}");
    await closedUnchanged(api, runs, "Measure");
    expect(said(api)).toBe("Maximum of Total ÷ Count from Orders");
  });

  it("the columns to show: undone and done again; Escape drops columns ticked unshown", async () => {
    const api = answering();
    openQuestion(api, ORDERS);
    const user = userEvent.setup();
    const popover = await add(user, "Which columns to show");
    await user.click(within(popover).getByRole("checkbox", { name: "Gift" }));
    await user.click(within(popover).getByRole("button", { name: "Show these columns" }));
    await waitFor(() => expect(said(api)).toBe("Orders showing 5 columns"));

    await undo(user);
    await waitFor(() => expect(said(api)).toBe("Orders"));
    await redo(user);
    await waitFor(() => expect(said(api)).toBe("Orders showing 5 columns"));

    const runs = api.runs.length;
    const editor = await open(user, "Columns: 5 columns", "Columns");
    await user.click(within(editor).getByRole("checkbox", { name: "Status" }));
    await user.keyboard("{Escape}");
    await closedUnchanged(api, runs, "Columns");
    expect(said(api)).toBe("Orders showing 5 columns");
  });

  it("the columns to show: a column moved by keyboard keeps focus on its row", async () => {
    const api = answering();
    openQuestion(api, ORDERS);
    const user = userEvent.setup();
    const popover = await add(user, "Which columns to show");
    const button = (name: string) => within(popover).getByRole("button", { name });
    const order = () =>
      within(within(popover).getByRole("list", { name: "Columns" }))
        .getAllByRole("listitem")
        .map((row) => row.textContent);
    const [first = "", second = ""] = order();

    // Down once, and focus stays on the button pressed.
    act(() => button(`Move ${first} down`).focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(order().slice(0, 2)).toEqual([second, first]));
    expect(document.activeElement).toBe(button(`Move ${first} down`));
    // Back up to the top, where Up is disabled: focus moves to the row's other button.
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(button(`Move ${first} up`));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(order().slice(0, 2)).toEqual([first, second]));
    expect(button(`Move ${first} up`).hasAttribute("disabled")).toBe(true);
    expect(document.activeElement).toBe(button(`Move ${first} down`));
  });

  it("a filter on the result: undone and done again; Escape drops a changed value", async () => {
    const api = answering();
    openQuestion(api, ORDERS);
    const user = userEvent.setup();
    let popover = await add(user, "Summary");
    await user.click(within(popover).getByRole("option", { name: "Count of rows" }));
    await waitFor(() => expect(said(api)).toBe("Count from Orders"));
    popover = await add(user, "Filter on the result");
    await user.click(within(popover).getByRole("option", { name: "Count" }));
    await user.type(within(popover).getByRole("textbox", { name: "From" }), "5");
    await user.type(within(popover).getByRole("textbox", { name: "To" }), "50");
    await user.click(within(popover).getByRole("button", { name: "Add filter" }));
    const filtered = "Count from Orders, keeping rows where Count is between 5 and 50";
    await waitFor(() => expect(said(api)).toBe(filtered));

    await undo(user);
    await waitFor(() => expect(said(api)).toBe("Count from Orders"));
    expect(ran(api).stages).toHaveLength(1);
    await redo(user);
    await waitFor(() => expect(said(api)).toBe(filtered));

    const runs = api.runs.length;
    const editor = await open(user, "Filter: Count is between 5 and 50", "Filter");
    const from = within(editor).getByRole("textbox", { name: "From" });
    await user.clear(from);
    await user.type(from, "7");
    await user.keyboard("{Escape}");
    await closedUnchanged(api, runs, "Filter");
    expect(said(api)).toBe(filtered);
  });
});

describe("an answer on its way while a newer part changes", () => {
  useBoxes(1200, 800);

  /** The answer's table header for `name`, found again each time. */
  const header = (name: string) =>
    waitFor(() => {
      const region = screen.getByRole("region", { name: "Answer" });
      const found = [...region.querySelectorAll<HTMLElement>("[role=columnheader]")].find(
        (element) => element.textContent?.startsWith(name),
      );
      if (!found) throw new Error(`No header ${name}.`);
      return found;
    });

  /** The answer before stays, drawn busy while the new one comes, and a header click neither sorts nor runs. */
  async function staleAndStill(api: FakeQuestionApi) {
    await waitFor(() =>
      expect(document.querySelector(".question-result__stage .viz[data-busy]")).not.toBeNull(),
    );
    const runs = api.runs.length;
    const status = await header("Status");
    fireEvent.pointerDown(status, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(status, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.click(status, { button: 0, clientX: 10, clientY: 10 });
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(api.runs).toHaveLength(runs);
    expect((await header("Status")).getAttribute("aria-sort")).not.toBe("ascending");
    expect(screen.queryByRole("button", { name: /^Sort/ })).toBeNull();
  }

  async function onTable(api: FakeQuestionApi) {
    openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await header("Status");
    return user;
  }

  it("a join's rows kept", async () => {
    const api = answering();
    const user = await onTable(api);
    const popover = await add(user, "Data from another table");
    await user.click(within(popover).getByRole("option", { name: "Customers" }));
    await screen.findByRole("button", { name: "Data from another table: Customers" });
    await user.click(within(popover).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(said(api)).toBe("Orders with Customers"));
    await header("Status");

    api.runsGate.close();
    const editor = await open(
      user,
      "Data from another table: Customers",
      "Data from another table",
    );
    await user.click(within(editor).getByRole("radio", { name: "Only rows that match in both" }));
    await waitFor(() => expect(ran(api).stages[0]?.joins?.[0]?.strategy).toBe("inner"));
    await user.click(within(editor).getByRole("button", { name: "Done" }));
    await staleAndStill(api);
    api.runsGate.release();
  });

  it("a formula", async () => {
    const api = answering();
    const user = await onTable(api);
    let popover = await add(user, "Column of your own");
    await user.type(within(popover).getByRole("textbox", { name: "Name" }), "Net");
    await user.click(within(popover).getByRole("combobox", { name: "Formula" }));
    await user.paste("[Total] - 1");
    await user.click(within(popover).getByRole("button", { name: "Add column" }));
    await waitFor(() => expect(ran(api).stages[0]?.custom).toHaveLength(1));
    await header("Status");

    api.runsGate.close();
    popover = await open(user, "Column of your own: Net", "Column of your own");
    await user.clear(within(popover).getByRole("combobox", { name: "Formula" }));
    await user.paste("[Total] - 2");
    await user.click(within(popover).getByRole("button", { name: "Update column" }));
    await waitFor(() =>
      expect(ran(api).stages[0]?.custom?.[0]?.expr).toMatchObject({
        fn: "-",
        args: [col("total"), lit(2)],
      }),
    );
    await staleAndStill(api);
    api.runsGate.release();
  });

  it("the columns shown", async () => {
    const api = answering();
    const user = await onTable(api);
    api.runsGate.close();
    const popover = await add(user, "Which columns to show");
    await user.click(within(popover).getByRole("checkbox", { name: "Gift" }));
    await user.click(within(popover).getByRole("button", { name: "Show these columns" }));
    await waitFor(() => expect(ran(api).stages[0]?.fields).toHaveLength(5));
    expect(ran(api).stages[0]?.fields).not.toContainEqual(col("gift"));
    await staleAndStill(api);
    api.runsGate.release();
  });
});
