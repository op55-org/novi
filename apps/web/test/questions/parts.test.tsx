import { call, col, lit, type StructuredQuery } from "@novi/core";
import {
  addAggregation,
  addBreakout,
  addCustomColumn,
  addFilter,
  addJoin,
  addOrderBy,
  type EditContext,
  setFields,
  setLimit,
} from "@novi/query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { questionMetadata } from "../../src/features/questions/metadata.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { DATASOURCE, ordersQuery } from "./fixtures.tsx";
import { openQuestion, savedQuestion } from "./harness.tsx";
import { add, BIG, onOrders, ran, said, shop } from "./shop.tsx";

/**
 * What each part of a question opens, from its phrase and from Add; and
 * choosing data, for the question or to join to it: what is said of a
 * saved question that has to be run first, of one that cannot be read, and
 * that closing drops a choice on its way.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000d00a";
const WRITTEN = "0193b000-0000-7000-8000-00000000d002";
/** Where the page reads a question that data is chosen from. */
const READ = /\/questions\/read$/;

/** Opens a saved question that asks `query`. */
async function open(make: (query: StructuredQuery, context: EditContext) => StructuredQuery) {
  const api = shop();
  const context = { metadata: questionMetadata(api.datasource, api.tables, {}).provider };
  api.questions.set(ID, savedQuestion(ID, "Everything", make(ordersQuery(), context)));
  openQuestion(api, `/question/${ID}`);
  await screen.findByRole("button", { name: "Data: Orders" });
  return userEvent.setup();
}

/** A question with a part of every kind but the columns it shows. */
const everything = (start: StructuredQuery, context: EditContext) => {
  const customers = { type: "table", schema: null, table: "customers" } as const;
  let query = addJoin(start, 0, { source: customers, strategy: "left" }, context).query;
  query = addCustomColumn(query, 0, call("-", [col("total"), lit(1)]), "Net", context).query;
  query = addFilter(query, 0, call("=", [col("status"), lit("Completed")]), context).query;
  query = addAggregation(query, 0, call("count", []), context).query;
  query = addBreakout(query, 0, col("status"), context).query;
  query = addOrderBy(query, 0, { type: "output", name: "count" }, "desc", context).query;
  return setLimit(query, 0, 25).query;
};

describe("each part of the sentence", () => {
  useBoxes(1200, 800);

  it.each<[string, (popover: HTMLElement) => HTMLElement]>([
    ["Measure", (popover) => within(popover).getByRole("listbox", { name: "Summaries" })],
    ["Data", (popover) => within(popover).getByRole("combobox")],
    [
      "Data from another table",
      (popover) => within(popover).getByRole("combobox", { name: "Column of Customers" }),
    ],
    [
      "Column of your own",
      (popover) => within(popover).getByRole("button", { name: "Update column" }),
    ],
    ["Grouping", (popover) => within(popover).getByRole("listbox", { name: "Columns" })],
    ["Filter", (popover) => within(popover).getByRole("button", { name: "Update filter" })],
    ["Sort", (popover) => within(popover).getByRole("radiogroup", { name: "Direction" })],
    ["Row limit", (popover) => within(popover).getByRole("button", { name: "Update limit" })],
  ])("%s opens its editor on what it holds", async (kind, holds) => {
    const user = await open(everything);
    await user.click(screen.getByRole("button", { name: new RegExp(`^${kind}: `) }));
    const popover = await screen.findByRole("dialog", { name: kind });
    expect(holds(popover)).toBeTruthy();
  });

  it("Columns opens the columns to show", async () => {
    const user = await open(
      (query, context) => setFields(query, 0, [col("id"), col("status")], context).query,
    );
    await user.click(screen.getByRole("button", { name: /^Columns: / }));
    const popover = await screen.findByRole("dialog", { name: "Columns" });
    expect(within(popover).getByRole("button", { name: "Show these columns" })).toBeTruthy();
  });
});

describe("each thing Add offers", () => {
  useBoxes(1200, 800);

  it.each<[string, (popover: HTMLElement) => HTMLElement]>([
    ["Filter", (popover) => within(popover).getByRole("listbox", { name: "Columns" })],
    ["Summary", (popover) => within(popover).getByRole("listbox", { name: "Summaries" })],
    ["Grouping", (popover) => within(popover).getByRole("listbox", { name: "Columns" })],
    ["Sort", (popover) => within(popover).getByRole("radiogroup", { name: "Direction" })],
    ["Row limit", (popover) => within(popover).getByRole("button", { name: "Add limit" })],
    ["Data from another table", (popover) => within(popover).getByRole("combobox")],
    [
      "Column of your own",
      (popover) => within(popover).getByRole("button", { name: "Add column" }),
    ],
    [
      "Which columns to show",
      (popover) => within(popover).getByRole("button", { name: "Show these columns" }),
    ],
  ])("%s opens its editor under its name, with a way back", async (kind, holds) => {
    const { user } = await onOrders();
    const popover = await add(user, kind);
    expect(holds(popover)).toBeTruthy();
    expect(within(popover).getByText(kind)).toBeTruthy();
    await user.click(within(popover).getByRole("button", { name: "Back" }));
    expect(within(popover).getByRole("option", { name: kind })).toBeTruthy();
  });

  it("adds a filter on the result to the step after the summary", async () => {
    const { api, user } = await onOrders();
    let popover = await add(user, "Summary");
    await user.click(within(popover).getByRole("option", { name: "Count of rows" }));
    await waitFor(() => expect(said(api)).toBe("Count from Orders"));
    popover = await add(user, "Filter on the result");
    await user.click(within(popover).getByRole("option", { name: "Count" }));
    expect(within(popover).getByRole("button", { name: "Add filter" })).toBeTruthy();
  });
});

type User = ReturnType<typeof userEvent.setup>;

/** The two places data is chosen, and what choosing Big customers makes there. */
const PLACES: [string, (user: User) => Promise<HTMLElement>, string][] = [
  [
    "for the question",
    async (user) => {
      await user.click(screen.getByRole("button", { name: "Data: Orders" }));
      return screen.findByRole("dialog", { name: "Data" });
    },
    "Data: Big customers",
  ],
  [
    "to join",
    (user) => add(user, "Data from another table"),
    "Data from another table: Big customers",
  ],
];

describe.each(PLACES)("data chosen %s", (_place, openPlace, made) => {
  useBoxes(1200, 800);

  it("a saved question in SQL not run since it changed: to be run first, with a way back", async () => {
    const api = shop();
    api.questions.set(WRITTEN, {
      ...savedQuestion(WRITTEN, "Refunds by hand", ordersQuery()),
      query: {
        type: "native",
        version: 1,
        datasourceId: DATASOURCE,
        language: "sql",
        text: "select 1",
        tags: [],
      },
    });
    const { user } = await onOrders(api);
    const popover = await openPlace(user);
    await user.click(await within(popover).findByRole("option", { name: /^Refunds by hand/ }));
    expect(
      within(popover).getByText(
        "“Refunds by hand” is written in SQL and has not been run since its SQL changed. Run it, then choose it here.",
      ),
    ).toBeTruthy();
    expect(within(popover).getByRole("link", { name: "Open “Refunds by hand”" })).toBeTruthy();
    expect(api.callsTo("POST", READ)).toHaveLength(0);
    await user.click(within(popover).getByRole("button", { name: "Back" }));
    expect(
      await within(popover).findByRole("option", { name: "Big customers My items" }),
    ).toBeTruthy();
  });

  it("that could not be read says so, and may be chosen again", async () => {
    const { api, user } = await onOrders();
    const restore = api.wire.failWhile("POST", READ, () =>
      refuse(503, "unavailable", "Novi is restarting."),
    );
    const popover = await openPlace(user);
    await user.click(
      await within(popover).findByRole("option", { name: "Big customers My items" }),
    );
    expect((await within(popover).findByRole("alert")).textContent).toBe(
      "Novi could not read “Big customers”. Try again.",
    );
    expect(said(api)).toBe("Orders");
    restore();
    await user.click(within(popover).getByRole("option", { name: "Big customers My items" }));
    expect(await screen.findByRole("button", { name: made })).toBeTruthy();
    expect(screen.queryByText(/^Novi could not read/)).toBeNull();
  });

  it("that is gone says what the server says", async () => {
    const { api, user } = await onOrders();
    const popover = await openPlace(user);
    const option = await within(popover).findByRole("option", { name: "Big customers My items" });
    api.questions.delete(BIG);
    await user.click(option);
    expect((await within(popover).findByRole("alert")).textContent).toBe(
      "There is no such question, or you do not have access to it.",
    );
  });

  it("is dropped when its place is closed before it is read", async () => {
    const { api, user } = await onOrders();
    const held = api.wire.hold("POST", READ);
    const popover = await openPlace(user);
    await user.click(
      await within(popover).findByRole("option", { name: "Big customers My items" }),
    );
    await waitFor(() => expect(held.count()).toBe(1));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(popover.isConnected).toBe(false));
    held.end();
    await held.landed();
    expect(screen.getByRole("button", { name: "Data: Orders" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: made })).toBeNull();
    expect(ran(api).stages).toEqual([{}]);
  });
});
