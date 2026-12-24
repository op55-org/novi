import { call, col, lit } from "@novi/core";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * A time in a question's words is on the clock of the report, wherever the
 * page says it: in the sentence, and in what an edit says it removed.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b0c1";

describe("a filter on a time of day", () => {
  useBoxes(1200, 800);

  it("is named the same in the sentence and once other data has removed it", async () => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    // 14:30 in UTC, 09:30 in New York, where the report is.
    const since = call("<", [col("created_at"), lit("2026-03-05T14:30:00.000Z", "datetime")]);
    api.questions.set(
      ID,
      savedQuestion(ID, "Early orders", {
        ...ordersQuery(),
        stages: [
          { filters: [since], aggregations: [{ name: "count", expr: call("count", []) }] },
        ],
      }),
    );
    api.answer = () => ({
      ...resultOf([column("count", "Count", "aggregation", "integer")], [[42]]),
      timeZone: "America/New_York",
    });
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const words = "Created at is before March 5, 2026 at 09:30";
    await screen.findByRole("button", { name: `Filter: ${words}` });

    await user.click(screen.getByRole("button", { name: "Data: Orders" }));
    const data = await screen.findByRole("dialog", { name: "Data" });
    await user.click(await within(data).findByRole("option", { name: /^Customers/ }));
    await screen.findByRole("button", { name: "Data: Customers" });
    expect(await screen.findByText(new RegExp(`^Removed “${words}”: `))).toBeDefined();
  });
});
