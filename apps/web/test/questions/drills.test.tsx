import { call, col, lit, type ResultColumn } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * What a click on an answer offers on the question page: the rows a bin of
 * a question of rows stands for, and nothing at all, not even a menu,
 * where a target offers nothing.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b201";

const raw = (name: string, displayName: string, baseType: ResultColumn["baseType"]) =>
  ({
    name,
    displayName,
    baseType,
    kind: "raw",
    role: name === "id" ? "dimension" : "measure",
    encoding: "f64",
    field: { schema: null, table: "orders", column: name },
  }) satisfies ResultColumn;

/** Orders' totals, drawn as a histogram of their totals: twelve rows, from 10 to 120. */
function totals() {
  const api = new FakeQuestionApi();
  api.questions.set(ID, {
    ...savedQuestion(ID, "Order totals", ordersQuery()),
    visualization: { type: "histogram", settings: { x: "total" } },
  });
  api.answer = () =>
    resultOf(
      [raw("id", "ID", "integer"), raw("total", "Total", "decimal")],
      Array.from({ length: 12 }, (_, index) => [index + 1, (index + 1) * 10]),
    );
  return api;
}

async function chart() {
  const answer = await screen.findByRole("region", { name: "Answer" });
  return waitFor(() => {
    const found = answer.querySelector<HTMLElement>("[role=figure]");
    if (!found) throw new Error("The chart is not drawn yet.");
    return found;
  });
}

describe("a click on an answer of rows", () => {
  useBoxes(1200, 800);

  it("on a bin offers the rows in it, and shows them", async () => {
    const api = totals();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    (await chart()).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    await user.click(within(menu).getByRole("menuitem", { name: "See these Orders" }));
    await waitFor(() => expect(api.runs).toHaveLength(2));
    const filters = api.runs.at(-1)?.query?.stages[0]?.filters ?? [];
    expect(filters).toHaveLength(1);
    const [bin] = filters;
    // The first bin: from its start, up to the next bin's start, not including it.
    expect(bin).toEqual(
      call("and", [
        call(">=", [col("total"), lit(expect.any(Number))]),
        call("<", [col("total"), lit(expect.any(Number))]),
      ]),
    );
  });
});
