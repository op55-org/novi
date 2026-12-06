import type { StructuredQuery, TableMetadata } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { draftOf } from "../../src/features/questions/draft.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { customers, orders, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion, withDraft } from "./harness.tsx";

/**
 * What a person may choose is what they may run. With leave to build on
 * Orders and only to see Customers, nothing of Customers is offered; a
 * question that reads Customers runs as saved, and a change to it says in
 * a line which table the person may not build on, keeping the sentence's
 * controls to repair it.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b201";

function shop() {
  const api = new FakeQuestionApi();
  const seeOnly = (table: TableMetadata): TableMetadata => ({
    ...table,
    access: { level: "view", rowsLimited: false },
  });
  api.tables = [orders, seeOnly(customers)];
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[7]]);
  return api;
}

/** Orders by Customer → Country, as someone with more access saved it. */
const byCountry: StructuredQuery = {
  ...ordersQuery(),
  stages: [
    {
      breakouts: [
        { name: "country", expr: { type: "column", name: "country", via: ["customer_id"] } },
      ],
      aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }],
    },
  ],
};

describe("building with less access", () => {
  useBoxes(1200, 800);

  it("offers no column of a table the person may only see", async () => {
    const api = shop();
    openQuestion(api, withDraft("/question/new", draftOf(ordersQuery())));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a grouping" }));
    const picker = await screen.findByRole("dialog", { name: "Group by" });
    expect(within(picker).getByRole("option", { name: /^Status/ })).toBeDefined();
    expect(within(picker).queryByRole("option", { name: /^Country/ })).toBeNull();
    expect(within(picker).queryByRole("option", { name: /^Name/ })).toBeNull();
  });

  it("says which table a changed draft may not be built on, and keeps what repairs it", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by country", byCountry));
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    // As saved, it runs: seeing is enough.
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(api.runs[0]?.questionId).toBe(ID);

    await user.click(await screen.findByRole("button", { name: "Limit the rows" }));
    const limit = await screen.findByRole("dialog", { name: "Row limit" });
    await user.click(within(limit).getByRole("button", { name: "First 10 rows" }));
    const answer = screen.getByRole("region", { name: "Answer" });
    expect(
      await within(answer).findByText(
        "You don't have access to build questions on Customers. An administrator can give you access.",
      ),
    ).toBeDefined();
    expect(within(answer).queryByRole("heading")).toBeNull();
    expect(api.runs).toHaveLength(1);

    // The sentence keeps its controls: the grouping that reads Customers is removed.
    const grouping = screen.getByRole("button", { name: /^Grouping: .*Country/ });
    grouping.focus();
    await user.keyboard("{Delete}");
    await waitFor(() => expect(api.runs).toHaveLength(2));
    expect(api.runs[1]?.query?.stages[0]?.breakouts).toBeUndefined();
    expect(screen.queryByText(/build questions on Customers/)).toBeNull();
  });
});
