import { call, col, lit } from "@novi/core";
import { addFilter, sentence } from "@novi/query";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sentenceText } from "../../src/features/questions/naming.ts";
import {
  metadata,
  nameField,
  ordersQuery,
  renderSentence,
  statusField,
  stubFieldValues,
} from "./fixtures.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const STATUSES = {
  values: ["Cancelled", "Completed", "Processing", "Returned", "Shipped"].map((value) => ({
    value,
  })),
  truncated: false,
  timedOut: false,
  someFailed: false,
};

/** The question as its sentence reads it. */
const words = (query: Parameters<typeof sentence>[0]) =>
  sentenceText(sentence(query, metadata.provider));

/** The popover a prompt or phrase opened. */
const editor = (name: string) => screen.findByRole("dialog", { name });

describe("building a question by clicking words", () => {
  it("makes Sum of Total from Orders by Created at: Month where Status is Completed from nothing", async () => {
    stubFieldValues({ [statusField.id]: STATUSES });
    const user = userEvent.setup();
    const view = renderSentence();
    expect(words(view.query())).toBe("Orders");

    // Measure: two choices.
    await user.click(screen.getByRole("button", { name: "Add a measure" }));
    let popover = await editor("Measure");
    await user.click(within(popover).getByRole("option", { name: "Sum" }));
    await user.click(within(popover).getByRole("option", { name: "Total" }));
    await screen.findByRole("button", { name: "Measure: Sum of Total" });

    // Group by a time: the column, then its unit.
    await user.click(screen.getByRole("button", { name: "Add a grouping" }));
    popover = await editor("Group by");
    await user.click(within(popover).getByRole("option", { name: /^Created at/ }));
    await user.click(within(popover).getByRole("option", { name: "Month" }));
    await screen.findByRole("button", { name: "Grouping: Created at: Month" });

    // Filter by a column with few values: a checklist of its values, from the values route.
    await user.click(screen.getByRole("button", { name: "Add a filter" }));
    popover = await editor("Filter");
    await user.click(within(popover).getByRole("option", { name: "Status" }));
    await user.click(await within(popover).findByRole("checkbox", { name: "Completed" }));
    await user.click(within(popover).getByRole("button", { name: "Add filter" }));
    await screen.findByRole("button", { name: "Filter: Status is Completed" });

    expect(words(view.query())).toBe(
      "Sum of Total from Orders by Created at: Month where Status is Completed",
    );
  });

  it("is keyboard-complete: Enter opens, typing searches, arrows and Enter choose", async () => {
    const user = userEvent.setup();
    const view = renderSentence();
    screen.getByRole("button", { name: "Add a measure" }).focus();
    await user.keyboard("{Enter}");
    const popover = await editor("Measure");
    // The search field has focus: typing narrows the list.
    expect(document.activeElement).toBe(
      within(popover).getByRole("combobox", { name: "Search summaries and columns" }),
    );
    await user.keyboard("aver");
    await user.keyboard("{Enter}");
    await within(popover).findByRole("combobox", { name: "Search columns" });
    await user.keyboard("{ArrowDown}");
    await user.keyboard("tot{Enter}");
    await screen.findByRole("button", { name: "Measure: Average of Total" });
    expect(words(view.query())).toBe("Average of Total from Orders");
  });

  it("finds a measure by its column, whole, and adds it at once", async () => {
    const user = userEvent.setup();
    const view = renderSentence();
    await user.click(screen.getByRole("button", { name: "Add a measure" }));
    const popover = await editor("Measure");
    const offered = () =>
      within(popover)
        .getAllByRole("option")
        .map((option) => option.textContent);
    // Nothing typed: the summaries alone.
    expect(offered()).not.toContain("Sum of Total");
    await user.keyboard("total");
    expect(offered().slice(0, 5)).toEqual([
      "Sum of Total",
      "Average of Total",
      "Minimum of Total",
      "Maximum of Total",
      "Distinct values of Total",
    ]);
    // A summary alone is what its name finds, not itself of every column.
    await user.clear(document.activeElement as HTMLInputElement);
    await user.keyboard("average");
    expect(offered()).toEqual(["Average"]);
    // Both words: that summary of that column, before its keys' own.
    await user.clear(document.activeElement as HTMLInputElement);
    await user.keyboard("customer distinct");
    expect(offered()).toContain("Distinct values of Customer ID");
    await user.clear(document.activeElement as HTMLInputElement);
    await user.keyboard("total max{Enter}");
    await screen.findByRole("button", { name: "Measure: Maximum of Total" });
    expect(words(view.query())).toBe("Maximum of Total from Orders");
  });

  it("starts on an amount to add up and a column to group by, never on a key", async () => {
    const user = userEvent.setup();
    renderSentence();
    await user.click(screen.getByRole("button", { name: "Add a measure" }));
    const measure = await editor("Measure");
    await user.click(within(measure).getByRole("option", { name: "Sum" }));
    await user.keyboard("{Enter}");
    await screen.findByRole("button", { name: "Measure: Sum of Total" });
    await user.click(screen.getByRole("button", { name: "Add a grouping" }));
    const grouping = await editor("Group by");
    const columns = within(grouping)
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(columns[0]).toBe("Status");
    expect(columns.indexOf("Customer ID")).toBeGreaterThan(columns.indexOf("Gift"));
  });

  it("sorts and limits from Add, which alone offers them until they hold something", async () => {
    const user = userEvent.setup();
    const view = renderSentence();
    // The sentence prompts for what a question is; a sort and a limit are in Add.
    expect(screen.queryByRole("button", { name: "Add a sort" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Limit the rows" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add to the question" }));
    let popover = await editor("Add");
    await user.click(within(popover).getByRole("option", { name: "Sort" }));
    await user.click(within(popover).getByRole("radio", { name: "Descending" }));
    await user.click(within(popover).getByRole("option", { name: "Total" }));
    await screen.findByRole("button", { name: "Sort: Total, largest first" });
    // Once there is a sort, another comes from Add too.
    expect(screen.queryByRole("button", { name: "Add another sort" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Add to the question" }));
    popover = await editor("Add");
    await user.click(within(popover).getByRole("option", { name: "Row limit" }));
    await user.click(within(popover).getByRole("button", { name: "10 rows" }));
    await screen.findByRole("button", { name: "Row limit: first 10 rows" });
    expect(words(view.query())).toBe("Orders, sorted by Total, largest first, first 10 rows");
  });

  it("changes a part in place: another summary keeps the measure's place", async () => {
    const user = userEvent.setup();
    const view = renderSentence(
      addFilter(ordersQuery(), 0, call("=", [col("status"), lit("Completed")]), {
        metadata: metadata.provider,
      }).query,
    );
    await user.click(screen.getByRole("button", { name: "Add a measure" }));
    let popover = await editor("Measure");
    await user.click(within(popover).getByRole("option", { name: "Count of rows" }));
    await user.click(await screen.findByRole("button", { name: "Measure: Count" }));
    popover = await editor("Measure");
    await user.click(within(popover).getByRole("option", { name: "Maximum" }));
    await user.click(within(popover).getByRole("option", { name: "Created at" }));
    await screen.findByRole("button", { name: "Measure: Maximum of Created at" });
    expect(words(view.query())).toBe("Maximum of Created at from Orders where Status is Completed");
  });
});

describe("filter editors, by type", () => {
  /** Opens "Add a filter" on a column and gives its popover. */
  async function filterOn(column: string, prompt = "Add a filter") {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: prompt }));
    const popover = await editor("Filter");
    await user.click(within(popover).getByRole("option", { name: column }));
    return { user, popover };
  }

  it("text with many values: typed values, with the field's matches offered, never the result's", async () => {
    const asked = stubFieldValues({
      [nameField.id]: {
        values: [{ value: "Ada Lovelace" }, { value: "Adam Smith" }],
        truncated: true,
        timedOut: false,
        someFailed: false,
      },
    });
    const view = renderSentence({
      ...ordersQuery(),
      source: { type: "table", schema: null, table: "customers" },
    });
    const { user, popover } = await filterOn("Name");
    expect(within(popover).queryByRole("checkbox")).toBeNull();
    const input = within(popover).getByRole("combobox", { name: "Type a value, then Enter" });
    await user.type(input, "Ada");
    const offered = await within(popover).findByRole("option", { name: "Ada Lovelace" });
    expect(asked.some((url) => url.includes(`/fields/${nameField.id}/values?search=Ada`))).toBe(
      true,
    );
    await user.click(offered);
    await user.type(input, "Grace{Enter}");
    await user.click(within(popover).getByRole("button", { name: "Add filter" }));
    await screen.findByRole("button", { name: "Filter: Name is Ada Lovelace or Grace" });
    expect(words(view.query())).toBe("Customers where Name is Ada Lovelace or Grace");
  });

  it("text with few values whose listing took too long: typed values, not a partial checklist", async () => {
    stubFieldValues({
      [statusField.id]: {
        values: [{ value: "Completed" }],
        truncated: true,
        timedOut: true,
        someFailed: false,
      },
    });
    renderSentence();
    const { popover } = await filterOn("Status");
    await within(popover).findByRole("combobox", { name: "Type a value, then Enter" });
    expect(within(popover).queryByRole("checkbox")).toBeNull();
  });

  it("text: contains and the other conditions are one step away", async () => {
    stubFieldValues({ [statusField.id]: STATUSES });
    const view = renderSentence();
    const { user, popover } = await filterOn("Status");
    await within(popover).findByRole("checkbox", { name: "Completed" });
    const condition = within(popover).getByRole("combobox", { name: "Condition" });
    condition.focus();
    await user.keyboard("{Enter}");
    await user.click(await screen.findByRole("option", { name: "contains" }));
    await user.type(within(popover).getByRole("textbox", { name: "Value" }), "pro{Enter}");
    await screen.findByRole("button", { name: "Filter: Status contains pro" });
    expect(words(view.query())).toBe("Orders where Status contains pro");
  });

  it("numbers: between first, and a value that is not a number says so", async () => {
    const view = renderSentence();
    const { user, popover } = await filterOn("Total");
    expect(within(popover).getByRole("combobox", { name: "Condition" }).textContent).toContain(
      "is between",
    );
    await user.type(within(popover).getByRole("textbox", { name: "From" }), "ten");
    await user.type(within(popover).getByRole("textbox", { name: "To" }), "20");
    await user.click(within(popover).getByRole("button", { name: "Add filter" }));
    expect(within(popover).getByRole("alert").textContent).toBe("Expected a number.");
    const from = within(popover).getByRole("textbox", { name: "From" });
    await user.clear(from);
    await user.type(from, "10{Enter}");
    await screen.findByRole("button", { name: "Filter: Total is between 10 and 20" });
    expect(words(view.query())).toBe("Orders where Total is between 10 and 20");
  });

  it("dates: quick periods first, then a range of days", async () => {
    const view = renderSentence();
    let { user, popover } = await filterOn("Created at");
    await user.click(within(popover).getByRole("button", { name: "Previous 30 days" }));
    await screen.findByRole("button", { name: "Filter: Created at is in the previous 30 days" });

    ({ user, popover } = await filterOn("Created at", "Add another filter"));
    fireEvent.change(within(popover).getByLabelText("First day"), {
      target: { value: "2026-01-01" },
    });
    fireEvent.change(within(popover).getByLabelText("Last day"), {
      target: { value: "2026-01-31" },
    });
    await user.click(
      within(popover).getAllByRole("button", { name: "Add filter" })[0] as HTMLElement,
    );
    await screen.findByRole("button", {
      name: "Filter: Created at is between January 1, 2026 and January 31, 2026",
    });
    expect(words(view.query())).toBe(
      "Orders where Created at is in the previous 30 days and Created at is between January 1, 2026 and January 31, 2026",
    );
  });

  it("dates: the previous N units", async () => {
    const view = renderSentence();
    const { user, popover } = await filterOn("Created at");
    const amount = within(popover).getByRole("spinbutton", { name: "How many" });
    await user.clear(amount);
    await user.type(amount, "6");
    const buttons = within(popover).getAllByRole("button", { name: "Add filter" });
    await user.click(buttons[buttons.length - 1] as HTMLElement);
    await screen.findByRole("button", { name: "Filter: Created at is in the previous 6 months" });
    expect(words(view.query())).toBe("Orders where Created at is in the previous 6 months");
  });

  it("dates: no part of what is not a whole number of units", async () => {
    const view = renderSentence();
    const { user, popover } = await filterOn("Created at");
    const amount = within(popover).getByRole("spinbutton", { name: "How many" });
    await user.clear(amount);
    await user.type(amount, "6.5{Enter}");
    expect(within(popover).getByRole("alert").textContent).toBe("Type a whole number, like 1000.");
    const buttons = within(popover).getAllByRole("button", { name: "Add filter" });
    await user.click(buttons[buttons.length - 1] as HTMLElement);
    expect(words(view.query())).toBe("Orders");
    expect((amount as HTMLInputElement).value).toBe("6.5");
  });

  it("true or false: two choices", async () => {
    const view = renderSentence();
    const { user, popover } = await filterOn("Gift");
    await user.click(within(popover).getByRole("button", { name: "True" }));
    await screen.findByRole("button", { name: "Filter: Gift is true" });
    expect(words(view.query())).toBe("Orders where Gift is true");
  });

  it("every type: is empty, or missing, one step away", async () => {
    const view = renderSentence();
    const { user, popover } = await filterOn("Gift");
    await user.click(within(popover).getByRole("button", { name: "More conditions" }));
    const condition = within(popover).getByRole("combobox", { name: "Condition" });
    condition.focus();
    await user.keyboard("{Enter}");
    await user.click(await screen.findByRole("option", { name: "is missing" }));
    await user.click(within(popover).getByRole("button", { name: "Add filter" }));
    await screen.findByRole("button", { name: "Filter: Gift is missing" });
    expect(words(view.query())).toBe("Orders where Gift is missing");
  });

  it("reads a filter back into its editor", async () => {
    stubFieldValues({ [statusField.id]: STATUSES });
    const query = addFilter(ordersQuery(), 0, call("in", [col("status"), lit("Returned")]), {
      metadata: metadata.provider,
    }).query;
    const user = userEvent.setup();
    const view = renderSentence(query);
    await user.click(screen.getByRole("button", { name: "Filter: Status is Returned" }));
    const popover = await editor("Filter");
    const returned = await within(popover).findByRole("checkbox", { name: "Returned" });
    expect((returned as HTMLInputElement).checked).toBe(true);
    await user.click(within(popover).getByRole("checkbox", { name: "Shipped" }));
    await user.click(within(popover).getByRole("button", { name: "Update filter" }));
    await screen.findByRole("button", { name: "Filter: Status is Returned or Shipped" });
    expect(words(view.query())).toBe("Orders where Status is Returned or Shipped");
  });
});

describe("the control that takes a filter's value, once a choice has been made", () => {
  /** Opens "Add a filter" and chooses a column with the keyboard. */
  async function filterOn(column: string) {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add a filter" }));
    const popover = await editor("Filter");
    await user.keyboard(`${column}{Enter}`);
    return { user, popover: within(popover) };
  }
  type Opened = Awaited<ReturnType<typeof filterOn>>;
  async function choose({ user, popover }: Opened, condition: string) {
    await user.click(popover.getByRole("combobox", { name: "Condition" }));
    await user.click(await screen.findByRole("option", { name: condition }));
  }
  /** Found by its role, a control is one a screen reader is told of when it has the keyboard. */
  const hasKeyboard = (control: () => HTMLElement | undefined) =>
    waitFor(() => expect(document.activeElement).toBe(control()));

  it("has the keyboard: the value is typed and Enter adds the filter", async () => {
    const view = renderSentence();
    const opened = await filterOn("Total");
    await choose(opened, "is more than");
    await hasKeyboard(() => opened.popover.getByRole("textbox", { name: "Value" }));
    await opened.user.keyboard("140{Enter}");
    await screen.findByRole("button", { name: "Filter: Total is more than 140" });
    expect(words(view.query())).toBe("Orders where Total is more than 140");
  });

  it("has it after a choice made with the keyboard, whose Enter asks nothing of the value", async () => {
    const view = renderSentence();
    const { user, popover } = await filterOn("Total");
    await user.tab({ shift: true });
    await user.keyboard("{Enter}");
    const option = await screen.findByRole("option", { name: "is at least" });
    option.focus();
    await user.keyboard("{Enter}");
    await hasKeyboard(() => popover.getByRole("textbox", { name: "Value" }));
    expect(popover.queryByRole("alert")).toBeNull();
    await user.keyboard("140{Enter}");
    await screen.findByRole("button", { name: "Filter: Total is at least 140" });
    expect(words(view.query())).toBe("Orders where Total is at least 140");
  });

  it("has it when the condition it already has is confirmed", async () => {
    const view = renderSentence();
    const opened = await filterOn("Total");
    await choose(opened, "is more than");
    const value = opened.popover.getByRole("textbox", { name: "Value" });
    await hasKeyboard(() => value);
    await choose(opened, "is more than");
    await hasKeyboard(() => value);
    await opened.user.keyboard("140{Enter}");
    await screen.findByRole("button", { name: "Filter: Total is more than 140" });
    expect(words(view.query())).toBe("Orders where Total is more than 140");
  });

  it("has it whatever the control is, and the list keeps it where there is none", async () => {
    renderSentence();
    const opened = await filterOn("Total");
    const { user, popover } = opened;
    await hasKeyboard(() => popover.getByRole("textbox", { name: "From" }));
    await choose(opened, "is more than");
    await hasKeyboard(() => popover.getByRole("textbox", { name: "Value" }));
    await user.keyboard("140");
    // The same field stays for the next condition: typing replaces what it holds.
    await choose(opened, "is less than");
    const value = popover.getByRole("textbox", { name: "Value" });
    await hasKeyboard(() => value);
    await user.keyboard("90");
    expect(value).toHaveProperty("value", "90");
    await choose(opened, "is one of");
    await hasKeyboard(() => popover.getByRole("combobox", { name: "Type a number, then Enter" }));
    await choose(opened, "is missing");
    await hasKeyboard(() => popover.getByRole("combobox", { name: "Condition" }));
    await choose(opened, "is between");
    await hasKeyboard(() => popover.getByRole("textbox", { name: "From" }));
  });

  it("has it for a day, two days, and a period", async () => {
    renderSentence();
    const opened = await filterOn("Created at");
    const { user, popover } = opened;
    await hasKeyboard(() => popover.getByRole("button", { name: "Today" }));
    await user.click(popover.getByRole("button", { name: "More conditions" }));
    await hasKeyboard(() => popover.getByLabelText("Date"));
    await choose(opened, "is between");
    await hasKeyboard(() => popover.getByLabelText("First day"));
    await choose(opened, "is in");
    await hasKeyboard(() => popover.getByRole("spinbutton", { name: "How many" }));
    await choose(opened, "is before");
    await hasKeyboard(() => popover.getByLabelText("Date"));
  });

  it("has it for true or false", async () => {
    renderSentence();
    const { popover } = await filterOn("Gift");
    await hasKeyboard(() => popover.getByRole("button", { name: "True" }));
  });

  describe("while its values are being listed", () => {
    /** Status's values, listed once `list` is called; asking for them fails when there is no list. */
    function held(answered: typeof STATUSES | null = STATUSES) {
      stubFieldValues(answered ? { [statusField.id]: answered } : {});
      const answer = globalThis.fetch;
      let list = () => {};
      const asked = new Promise<void>((resolve) => {
        list = resolve;
      });
      vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
        await asked;
        return answer(...request);
      });
      return { list };
    }

    it("has the keyboard once they are there, and keys typed before change nothing", async () => {
      const values = held();
      renderSentence();
      const { user, popover } = await filterOn("Status");
      const condition = popover.getByRole("combobox", { name: "Condition" });
      const chosen = condition.textContent;
      await hasKeyboard(() => popover.getByRole("status"));
      await user.keyboard("contains");
      expect(condition.textContent).toBe(chosen);
      values.list();
      await popover.findByRole("checkbox", { name: "Completed" });
      await hasKeyboard(() => popover.getAllByRole("checkbox")[0]);
    });

    it("gives it back to the condition where there are none to choose from", async () => {
      const values = held({ ...STATUSES, values: [] });
      renderSentence();
      const opened = await filterOn("Status");
      await hasKeyboard(() => opened.popover.getByRole("status"));
      await choose(opened, "is none of");
      await hasKeyboard(() => opened.popover.getByRole("status"));
      values.list();
      await opened.popover.findByText("No values to choose from.");
      await hasKeyboard(() => opened.popover.getByRole("combobox", { name: "Condition" }));
    });

    it("has the condition start with it where there are none, before any choice", async () => {
      const values = held({ ...STATUSES, values: [] });
      renderSentence();
      const { popover } = await filterOn("Status");
      await hasKeyboard(() => popover.getByRole("status"));
      values.list();
      await popover.findByText("No values to choose from.");
      await hasKeyboard(() => popover.getByRole("combobox", { name: "Condition" }));
    });

    it("has it where they are typed when they could not be listed", async () => {
      const values = held(null);
      renderSentence();
      const opened = await filterOn("Status");
      await choose(opened, "is none of");
      await hasKeyboard(() => opened.popover.getByRole("status"));
      values.list();
      await opened.popover.findByText(/^The values could not be listed\./);
      await hasKeyboard(() =>
        opened.popover.getByRole("combobox", { name: "Type a value, then Enter" }),
      );
    });

    it.each([
      ["some", STATUSES, "Completed"],
      ["none", { ...STATUSES, values: [] }, "No values to choose from."],
      ["a refusal", null, /^The values could not be listed\./],
    ])(
      "leaves it with a person who has gone elsewhere, when %s come",
      async (_, answered, shown) => {
        const values = held(answered);
        renderSentence();
        const opened = await filterOn("Status");
        await choose(opened, "is none of");
        await hasKeyboard(() => opened.popover.getByRole("status"));
        await opened.user.tab();
        const elsewhere = opened.popover.getByRole("button", { name: "Add filter" });
        expect(document.activeElement).toBe(elsewhere);
        values.list();
        await opened.popover.findByText(shown);
        await new Promise((next) => setTimeout(next, 0));
        expect(document.activeElement).toBe(elsewhere);
      },
    );
  });

  it("gives up its value to Escape, which adds nothing", async () => {
    const view = renderSentence();
    const opened = await filterOn("Total");
    await choose(opened, "is more than");
    await hasKeyboard(() => opened.popover.getByRole("textbox", { name: "Value" }));
    await opened.user.keyboard("140{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Filter" })).toBeNull());
    expect(words(view.query())).toBe("Orders");
  });
});

describe("removing parts", () => {
  const built = () => {
    const context = { metadata: metadata.provider };
    let query = addFilter(
      ordersQuery(),
      0,
      call("=", [col("status"), lit("Completed")]),
      context,
    ).query;
    query = {
      ...query,
      stages: [{ ...query.stages[0], aggregations: [{ name: "count", expr: call("count", []) }] }],
    };
    return query;
  };

  it("with Delete on the phrase", async () => {
    const user = userEvent.setup();
    const view = renderSentence(built());
    screen.getByRole("button", { name: "Filter: Status is Completed" }).focus();
    await user.keyboard("{Delete}");
    await waitFor(() => expect(words(view.query())).toBe("Count from Orders"));
  });

  it("with Remove in its popover", async () => {
    const user = userEvent.setup();
    const view = renderSentence(built());
    await user.click(screen.getByRole("button", { name: "Measure: Count" }));
    const popover = await editor("Measure");
    await user.click(within(popover).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(words(view.query())).toBe("Orders where Status is Completed"));
  });

  it("opens a column of one's own as its name and formula, and removes it", async () => {
    const user = userEvent.setup();
    const query = {
      ...ordersQuery(),
      stages: [
        {
          custom: [
            {
              name: "net",
              displayName: "Net",
              expr: call("-", [col("total"), lit(1)]),
            },
          ],
        },
      ],
    };
    const view = renderSentence(query);
    await user.click(screen.getByRole("button", { name: "Column of your own: Net" }));
    const popover = await editor("Column of your own");
    expect(within(popover).getByRole("textbox", { name: "Name" })).toHaveProperty("value", "Net");
    expect(within(popover).getByRole("combobox", { name: "Formula" })).toHaveProperty(
      "value",
      "[Total] - 1",
    );
    await user.click(within(popover).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(words(view.query())).toBe("Orders"));
  });
});

describe("a broken question", () => {
  it("still reads, marks the broken part with what is wrong, and can be repaired", async () => {
    const user = userEvent.setup();
    const broken = {
      ...ordersQuery(),
      stages: [{ filters: [call("=", [col("discount_code"), lit("WINTER")])] }],
    };
    const view = renderSentence(broken);
    const phrase = screen.getByRole("button", { name: /^Filter: .*has a problem$/ });
    expect(phrase.className).toContain("question-phrase--error");
    await user.click(phrase);
    const popover = await editor("Filter");
    const problems = within(popover).getByRole("list", { name: "Problems" });
    expect(problems.textContent).toMatch(/discount_code|Discount code/);
    // A problem is words alone: no icon dresses it, and what kind it is is said, not colored.
    expect(problems.querySelector("svg")).toBeNull();
    const kind = within(problems).getByText(/^Error:/);
    expect(kind.closest(".visually-hidden")).toBeNull();
    await user.click(within(popover).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(words(view.query())).toBe("Orders"));
    expect(screen.queryByRole("button", { name: /has a problem/ })).toBeNull();
  });
});
