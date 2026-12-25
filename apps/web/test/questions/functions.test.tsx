import { call, col, type StructuredQuery } from "@novi/core";
import { builtinFunctions } from "@novi/query";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { draftOf } from "../../src/features/questions/draft.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { datasource, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, withDraft } from "./harness.tsx";

/**
 * The data source's description says which functions its engine runs:
 * the builder offers only those, and a question that uses another says
 * which one this data source cannot run.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A source whose engine has no median and no approximate distinct count. */
function shop() {
  const api = new FakeQuestionApi();
  api.datasource = {
    ...datasource,
    functions: builtinFunctions()
      .list()
      .map((def) => def.name)
      .filter((name) => name !== "median" && name !== "approx-distinct"),
  };
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[3]]);
  return api;
}

describe("functions the data source's engine cannot run", () => {
  useBoxes(1200, 800);

  it("are not offered among the summaries", async () => {
    openQuestion(shop(), withDraft("/question/new", draftOf(ordersQuery())));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a measure" }));
    const popover = await screen.findByRole("dialog");
    expect(within(popover).getByRole("option", { name: /^Average/ })).toBeDefined();
    expect(within(popover).queryByRole("option", { name: /Median/ })).toBeNull();
    expect(within(popover).queryByRole("option", { name: /^Approximate/ })).toBeNull();
  });

  it("are not offered while a formula is written, and are refused in the query library's words", async () => {
    const api = shop();
    openQuestion(api, withDraft("/question/new", draftOf(ordersQuery())));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a measure" }));
    const popover = await screen.findByRole("dialog", { name: "Measure" });
    await user.click(within(popover).getByRole("option", { name: "Formula" }));
    // What the list under the field offers; nothing when it is not shown.
    const offered = () => {
      const list = screen.queryByRole("listbox", { name: "Columns and functions" });
      return list
        ? within(list)
            .queryAllByRole("option")
            .map((option) => option.textContent ?? "")
        : [];
    };

    await user.keyboard("me");
    expect(offered().some((label) => label.startsWith("median"))).toBe(false);
    await user.keyboard("{Backspace}{Backspace}av");
    expect(offered().some((label) => label.startsWith("avg"))).toBe(true);
    await user.keyboard("{Backspace}{Backspace}approx");
    expect(offered().some((label) => label.startsWith("approxDistinct"))).toBe(false);

    // Typed in full, it is refused once, in the words the query library gives.
    await user.keyboard("{Backspace>6}median([[Total])");
    const problems = await within(popover).findByRole("list", { name: "Problems" });
    expect(problems.textContent).toBe(
      "Error: This data source's database cannot work out median(…): write the formula without it.",
    );
    const runs = api.runs.length;
    await user.click(within(popover).getByRole("button", { name: "Add summary" }));
    await act(() => new Promise((done) => setTimeout(done, 300)));
    expect(api.runs).toHaveLength(runs);
    expect(screen.getByRole("dialog", { name: "Measure" })).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Measure: Median/ })).toBeNull();
  });

  it("are offered for the columns whose type the engine computes them of", async () => {
    const api = shop();
    api.datasource = {
      ...api.datasource,
      functions: builtinFunctions()
        .list()
        .map((def) => def.name),
      functionsWithheld: { median: ["decimal"] },
    };
    openQuestion(api, withDraft("/question/new", draftOf(ordersQuery())));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a measure" }));
    const popover = await screen.findByRole("dialog");
    await user.click(within(popover).getByRole("option", { name: /Median/ }));
    expect(await within(popover).findByRole("option", { name: /^Customer ID/ })).toBeDefined();
    expect(within(popover).queryByRole("option", { name: /^Total/ })).toBeNull();
    await user.click(within(popover).getByRole("button", { name: "Back" }));
    await user.click(await within(popover).findByRole("option", { name: /^Average/ }));
    expect(await within(popover).findByRole("option", { name: /^Total/ })).toBeDefined();
  });

  it("are named in a question that uses one, once, where its answer would be", async () => {
    const median: StructuredQuery = {
      ...ordersQuery(),
      stages: [{ aggregations: [{ name: "median", expr: call("median", [col("total")]) }] }],
    };
    const api = shop();
    openQuestion(api, withDraft("/question/new", draftOf(median)));
    const answer = await screen.findByRole("region", { name: "Answer" });
    const line = await within(answer).findByText("This data source cannot compute Median.");
    // One line: no heading, no instruction, said once.
    expect(within(answer).queryByRole("heading")).toBeNull();
    expect(within(answer).getAllByText(/cannot compute Median/)).toHaveLength(1);
    expect(answer.textContent).not.toMatch(/cannot run yet|Fix or remove/);
    // The part stays marked in the sentence, and the line is its description.
    const part = screen.getByRole("button", { name: /^Measure: Median of Total, has a problem/ });
    expect(part.getAttribute("aria-describedby")?.split(" ")).toContain(line.id);
    // The page says so itself: it asks the server for no run (which would refuse it with the same words).
    await act(() => new Promise((done) => setTimeout(done, 300)));
    expect(api.runs).toEqual([]);
  });
});
