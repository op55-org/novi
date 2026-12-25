import type { Dashboard, FilterValues, Parameter } from "@novi/core";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { statusField } from "../questions/fixtures.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, dashboard, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * Where a filter's choices come from, chosen in its settings: the values
 * of its columns, a list of its own, or whatever is typed. A list of its
 * own is edited there, its values exactly as they were typed; the filter's
 * other settings stay; and a default the new choices do not hold is said.
 */

useBoxes(1280, 900);
afterEach(() => vi.unstubAllGlobals());

const held: FilterValues = {
  values: [{ value: "Open" }, { value: "Paid" }],
  truncated: false,
  timedOut: false,
  someFailed: false,
};

/** The settings of `filter`, on a dashboard being edited; one of text is wired to a card's status. */
async function settingsOf(filter: Parameter, change = (board: Dashboard): Dashboard => board) {
  const api = new FakeDashboardApi();
  const question = QUESTIONS.orders.question;
  const board = dashboard({
    parameters: [filter],
    cards: [
      questionCard(
        shownOf(question),
        { x: 0, y: 0, w: 6, h: 4 },
        {
          questionId: question.id,
          wiring:
            filter.type === "text"
              ? [{ parameterId: filter.id, target: columnTarget("status") }]
              : [],
        },
      ),
    ],
  });
  api.board = change(board);
  api.filterValues.set(filter.id, held);
  api.fieldValues.set(statusField.id, held);
  openDashboard(api);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  await screen.findByRole("button", { name: "Save" });
  await user.click(screen.getByRole("button", { name: new RegExp(`^${filter.name}`) }));
  const drawer = within(await screen.findByRole("dialog", { name: filter.name }));
  const sources = () => drawer.getByRole("combobox", { name: "Choices" });
  const takeFrom = async (name: string) => {
    await user.click(sources());
    await user.click(await screen.findByRole("option", { name }));
    await waitFor(() => expect(sources().textContent).toBe(name));
  };
  const line = (number: number) =>
    drawer.getByRole("textbox", { name: `Choice ${number}` }) as HTMLInputElement;
  const label = (number: number) =>
    drawer.getByRole("textbox", { name: `Label of choice ${number}` }) as HTMLInputElement;
  const add = (text: string) =>
    user.type(drawer.getByRole("textbox", { name: "Add a choice" }), text);
  const choose = async (number: number, entry: string) => {
    await user.click(drawer.getByRole("button", { name: `Options for choice ${number}` }));
    await user.click(await screen.findByRole("menuitem", { name: entry }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  };
  const save = () => screen.getByRole("button", { name: "Save" });
  const saved = async () => {
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    return api.board.parameters[0];
  };
  return { api, user, drawer, sources, takeFrom, line, label, add, choose, save, saved };
}

const status = (extra: Partial<Parameter> = {}) =>
  parameter("Status", "text", { id: "status", ...extra });

describe("a filter's own list", () => {
  it("is made in its settings, ordered, labelled and saved as typed, and is what the bar offers", async () => {
    const { user, drawer, takeFrom, line, label, add, choose, saved } = await settingsOf(
      status({ operator: "not-equals", multiple: true, required: true, default: ["Paid"] }),
    );
    await takeFrom("A list of its own");
    // It starts with the default, which is then in it.
    expect(line(1).value).toBe("Paid");
    expect(drawer.queryByText(/not in the list/)).toBeNull();

    // Enter goes on to the next line.
    await add(" Lost {Enter}");
    expect(document.activeElement).toBe(drawer.getByRole("textbox", { name: "Add a choice" }));
    await user.keyboard("12{Enter}Open");
    expect([1, 2, 3, 4].map((number) => line(number).value)).toEqual([
      "Paid",
      " Lost ",
      "12",
      "Open",
    ]);
    await user.type(label(2), "Gone for good");
    await choose(2, "Move up");
    expect(line(1).value).toBe(" Lost ");
    expect(label(1).value).toBe("Gone for good");
    await choose(3, "Remove");
    expect([1, 2, 3].map((number) => line(number).value)).toEqual([" Lost ", "Paid", "Open"]);
    // What was typed for a label and taken away again is no label.
    await user.type(label(2), "x{Backspace}");

    expect(await saved()).toEqual(
      status({
        operator: "not-equals",
        multiple: true,
        required: true,
        default: ["Paid"],
        values: {
          source: "list",
          options: [
            { value: " Lost ", label: "Gone for good" },
            { value: "Paid" },
            { value: "Open" },
          ],
        },
      }),
    );
    await user.click(screen.getByRole("button", { name: /^Status/ }));
    const popover = within(await screen.findByRole("dialog", { name: "Status" }));
    expect(popover.getAllByRole("checkbox")).toHaveLength(3);
    for (const name of ["Gone for good", "Paid", "Open"]) {
      expect(popover.getByRole("checkbox", { name })).toBeDefined();
    }
  });

  it("keeps the digits of a number a JavaScript number does not hold", async () => {
    const { user, takeFrom, add, saved } = await settingsOf(
      parameter("Amount", "number", { id: "amount" }),
    );
    await takeFrom("A list of its own");
    await add("12{Enter}");
    await user.keyboard("9007199254740993{Enter}1.50{Enter}-0.5");
    expect((await saved())?.values).toEqual({
      source: "list",
      options: [{ value: 12 }, { value: "9007199254740993" }, { value: "1.50" }, { value: -0.5 }],
    });
  });

  it("says at its line that a choice is another one spelled differently, and saves nothing until it is mended", async () => {
    const { user, drawer, takeFrom, line, add, save, saved } = await settingsOf(
      parameter("Amount", "number", { id: "amount" }),
    );
    await takeFrom("A list of its own");
    await add("1{Enter}");
    await user.keyboard("1.0");
    // Not called wrong while it is being typed; not saved either.
    expect(drawer.queryByRole("alert")).toBeNull();
    expect(save().hasAttribute("disabled")).toBe(true);
    await user.tab();
    expect(drawer.getByRole("alert").textContent).toContain(
      "“1.0” and “1” are the same choice for Amount.",
    );
    expect(line(2).getAttribute("aria-invalid")).toBe("true");
    await user.type(line(2), "5");
    await user.tab();
    expect(drawer.queryByRole("alert")).toBeNull();
    expect((await saved())?.values).toEqual({
      source: "list",
      options: [{ value: 1 }, { value: 1.05 }],
    });
  });

  it("asks for the value of a choice left without one", async () => {
    const { user, drawer, line, choose, save } = await settingsOf(
      status({ values: { source: "list", options: [{ value: "Paid" }, { value: "Open" }] } }),
    );
    await user.clear(line(2));
    await user.tab();
    expect(drawer.getByRole("alert").textContent).toBe(
      "This choice has no value. Give it one, or remove it.",
    );
    expect(save().hasAttribute("disabled")).toBe(true);
    await choose(2, "Remove");
    expect(drawer.queryByRole("alert")).toBeNull();
    // The keyboard goes on from the line that took its place.
    expect(document.activeElement).toBe(drawer.getByRole("textbox", { name: "Add a choice" }));
    expect(save().hasAttribute("disabled")).toBe(false);
  });

  it("asks a filter that must have a value for something to choose, at the line that adds it", async () => {
    const { user, drawer, takeFrom, add, save, saved } = await settingsOf(
      status({ required: true }),
    );
    await takeFrom("A list of its own");
    const empty = drawer.getByRole("textbox", { name: "Add a choice" });
    expect(drawer.getByRole("alert").textContent).toBe(
      "A required filter needs something to choose. Add a value, or choose another source.",
    );
    expect(empty.getAttribute("aria-describedby")).toBe(drawer.getByRole("alert").id);
    expect(save().hasAttribute("disabled")).toBe(true);
    // Another source does as well as a value.
    await takeFrom("The values of its columns");
    expect(drawer.queryByRole("alert")).toBeNull();
    expect(save().hasAttribute("disabled")).toBe(false);
    await takeFrom("A list of its own");
    await add("Open");
    await user.tab();
    expect(drawer.queryByRole("alert")).toBeNull();
    expect((await saved())?.values).toEqual({ source: "list", options: [{ value: "Open" }] });
  });

  it("of a yes or no filter names each answer once", async () => {
    const { user, drawer, takeFrom, label, saved } = await settingsOf(
      parameter("Active", "boolean", { id: "active" }),
    );
    await takeFrom("A list of its own");
    await user.click(drawer.getByRole("combobox", { name: "Add a choice" }));
    await user.click(await screen.findByRole("option", { name: "No" }));
    await user.click(drawer.getByRole("combobox", { name: "Add a choice" }));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Yes",
    ]);
    await user.click(screen.getByRole("option", { name: "Yes" }));
    // Both answers are there: nothing is left to add.
    expect(drawer.queryByRole("combobox", { name: "Add a choice" })).toBeNull();
    await user.type(label(1), "Closed");
    expect((await saved())?.values).toEqual({
      source: "list",
      options: [{ value: "false", label: "Closed" }, { value: "true" }],
    });
  });

  it("of a period filter holds periods, chosen as the filter's value is and said in words", async () => {
    const { user, drawer, takeFrom, saved } = await settingsOf(
      parameter("Period", "date-range", { id: "period" }),
    );
    await takeFrom("A list of its own");
    await user.click(drawer.getByRole("button", { name: "Add a choice" }));
    const periods = within(await screen.findByRole("dialog", { name: "Add a choice" }));
    await user.click(periods.getByRole("button", { name: "Previous 7 days" }));
    expect(await drawer.findByRole("button", { name: "Choice 1: Previous 7 days" })).toBeDefined();
    expect((await saved())?.values).toEqual({
      source: "list",
      options: [{ value: "last-7-day" }],
    });
    await user.click(screen.getByRole("button", { name: /^Period/ }));
    // The bar says it in the same words, not as it is stored.
    expect(await screen.findByRole("radio", { name: "Previous 7 days" })).toBeDefined();
  });
});

describe("a day of a list that is not finished", () => {
  const days = parameter("Day", "date", {
    id: "day",
    values: { source: "list", options: [{ value: "2026-04-03", label: "Good Friday" }] },
  });
  const UNFINISHED = "This choice has no complete day. Give it one, or remove it.";
  /** Leaves segments of a day in a field, as a browser has it: no value, and no change told. */
  const leave = (input: HTMLElement) => {
    const validity = { badInput: true };
    Object.defineProperty(input, "validity", { value: validity, configurable: true });
    input.focus();
    fireEvent.keyUp(input, { key: "Backspace" });
    return validity;
  };

  it("is said at its line and saves nothing, closed settings or not, until it is a day", async () => {
    const { api, user, drawer, save, saved } = await settingsOf(days);
    const input = drawer.getByLabelText("Choice 1");
    const validity = leave(input);
    // Not called wrong while it is being typed; not saved either.
    expect(drawer.queryByRole("alert")).toBeNull();
    expect(save().hasAttribute("disabled")).toBe(true);
    await user.tab();
    expect(drawer.getByRole("alert").textContent).toBe(UNFINISHED);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(
      await screen.findByText(
        "A choice of Day has no value. Give it one, or take it off the list.",
      ),
    ).toBeDefined();
    expect(save().hasAttribute("disabled")).toBe(true);
    expect(api.saves).toHaveLength(0);
    validity.badInput = false;
    await user.click(screen.getByRole("button", { name: /^Day/ }));
    const again = within(await screen.findByRole("dialog", { name: "Day" }));
    expect(again.getByRole("alert").textContent).toBe(UNFINISHED);
    fireEvent.change(again.getByLabelText("Choice 1"), { target: { value: "2026-04-05" } });
    expect(again.queryByRole("alert")).toBeNull();
    expect((await saved())?.values).toEqual({
      source: "list",
      options: [{ value: "2026-04-05", label: "Good Friday" }],
    });
  });

  it("is dropped by undo, which shows the day there was", async () => {
    const { user, drawer, save } = await settingsOf(days);
    const input = drawer.getByLabelText("Choice 1") as HTMLInputElement;
    const validity = leave(input);
    await waitFor(() => expect(input.value).toBe(""));
    // Leaving the field for the button changes nothing: the day is as unfinished as it was.
    await user.click(screen.getByRole("button", { name: "Undo" }));
    validity.badInput = false;
    expect(input.value).toBe("2026-04-03");
    expect(drawer.queryByRole("alert")).toBeNull();
    // As it was saved: nothing to save, and nothing wrong.
    expect(save().hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText(/has no value/)).toBeNull();
  });

  it("is a choice as soon as it is begun on the empty line, and can be removed", async () => {
    const { user, drawer, choose, save } = await settingsOf(days);
    leave(drawer.getByLabelText("Add a choice"));
    await user.tab();
    expect(drawer.getByRole("alert").textContent).toBe(UNFINISHED);
    expect(save().hasAttribute("disabled")).toBe(true);
    await choose(2, "Remove");
    expect(drawer.queryByRole("alert")).toBeNull();
    expect(drawer.queryByRole("button", { name: "Options for choice 2" })).toBeNull();
    // What was begun is gone from the line too.
    expect((drawer.getByLabelText("Add a choice") as HTMLInputElement).value).toBe("");
  });
});

describe("changing where a filter's choices come from", () => {
  it("keeps its other settings, takes one step of undo, and finds its list as it was left", async () => {
    const values: Parameter["values"] = {
      source: "list",
      options: [{ value: "Paid", label: "Settled" }, { value: "Open" }],
    };
    const { user, drawer, sources, takeFrom, label, saved } = await settingsOf(
      status({ required: true, default: "Paid", values }),
    );
    await takeFrom("Whatever is typed");
    expect(drawer.queryByRole("list", { name: "Choices" })).toBeNull();
    await takeFrom("A list of its own");
    expect(label(1).value).toBe("Settled");
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(sources().textContent).toBe("Whatever is typed"));
    expect(await saved()).toEqual(status({ required: true, default: "Paid" }));
  });

  it("finds each filter's own list again once its settings were closed, and saves nothing for having looked", async () => {
    const values: Parameter["values"] = {
      source: "list",
      options: [{ value: "Open", label: "Open now" }, { value: "Paid" }],
    };
    const { api, user, takeFrom, save } = await settingsOf(status({ values }), (board) => ({
      ...board,
      parameters: [
        ...board.parameters,
        parameter("Region", "text", {
          id: "region",
          values: { source: "list", options: [{ value: "EU" }] },
        }),
      ],
    }));
    /** Closes what is open and opens a filter's settings. */
    const opened = async (name: string) => {
      await user.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Close" })).toBeNull());
      await user.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));
      return within(await screen.findByRole("dialog", { name }));
    };
    const choose = async (drawer: Awaited<ReturnType<typeof opened>>, name: string) => {
      await user.click(drawer.getByRole("combobox", { name: "Choices" }));
      await user.click(await screen.findByRole("option", { name }));
    };
    const field = (drawer: Awaited<ReturnType<typeof opened>>, name: string) =>
      (drawer.getByRole("textbox", { name }) as HTMLInputElement).value;

    await takeFrom("Whatever is typed");
    const region = await opened("Region");
    await choose(region, "Whatever is typed");
    await choose(region, "A list of its own");
    expect(field(region, "Choice 1")).toBe("EU");
    expect(region.queryByRole("textbox", { name: "Choice 2" })).toBeNull();
    const again = await opened("Status");
    await choose(again, "The values of its columns");
    await choose(again, "A list of its own");
    expect([field(again, "Choice 1"), field(again, "Label of choice 1")]).toEqual([
      "Open",
      "Open now",
    ]);
    expect(field(again, "Choice 2")).toBe("Paid");
    // It is as it was saved.
    expect(save().hasAttribute("disabled")).toBe(true);
    // A step back is the source before; the list is still there to choose.
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(again.getByRole("combobox", { name: "Choices" }).textContent).toBe(
        "The values of its columns",
      ),
    );
    await choose(again, "A list of its own");
    expect(field(again, "Label of choice 1")).toBe("Open now");
    expect(api.saves).toHaveLength(0);
  });

  it("says that the default is not in the list once it is taken off", async () => {
    const { user, drawer, takeFrom, line, save } = await settingsOf(status({ default: "Lost" }));
    await takeFrom("A list of its own");
    await user.clear(line(1));
    await user.type(line(1), "Open");
    expect(
      drawer.getByText("This default is not in the list. Choose another value or clear it."),
    ).toBeDefined();
    expect(save().hasAttribute("disabled")).toBe(true);
  });

  it("says that the columns do not hold the default, which stays and is saved", async () => {
    const { drawer, takeFrom, saved } = await settingsOf(status({ default: "Lost" }));
    await takeFrom("The values of its columns");
    expect(
      await drawer.findByText(
        "Not among the values of its columns now. The filter still starts with it.",
      ),
    ).toBeDefined();
    expect(await saved()).toEqual(status({ default: "Lost", values: { source: "targets" } }));
  });

  it("says nothing of a default the columns hold", async () => {
    const { api, drawer, takeFrom } = await settingsOf(status({ default: "Paid" }));
    await takeFrom("The values of its columns");
    await waitFor(() =>
      expect(api.calls.some((call) => call.path.split("?")[0]?.endsWith("/values"))).toBe(true),
    );
    expect(drawer.queryByText(/Not among the values/)).toBeNull();
  });

  it("offers the columns' values only where the filter's control lists them", async () => {
    const { user, sources } = await settingsOf(
      parameter("Amount", "number", {
        id: "amount",
        operator: "between",
        values: { source: "targets" },
      }),
    );
    expect(sources().textContent).toBe("Whatever is typed");
    await user.click(sources());
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "A list of its own",
      "Whatever is typed",
    ]);
  });
});
