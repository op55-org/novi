import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rangeWords } from "../../src/features/dashboards/filterbar/words.ts";
import { rangeDays } from "../../src/features/filters/index.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, DASHBOARD_ID, dashboard, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * A range of instants (brushed on a chart, or in a shared link) is shown
 * in the report's zone, the one its answers are in, whatever the
 * browser's: its days, with an end at midnight as the last day it
 * includes. An end is kept as it is until its own day is changed.
 */

const REPORT = "Europe/Berlin";
/** March in Berlin: from its first midnight to April's, across the clock change of 29 March. */
const MARCH = { from: "2026-02-28T23:00:00.000Z", to: "2026-03-31T22:00:00.000Z" };
/** West and east of Berlin. */
const BROWSERS = ["America/Los_Angeles", "Asia/Tokyo"];

let browser: string | undefined;
beforeEach(() => {
  browser = process.env.TZ;
});
afterEach(() => {
  if (browser === undefined) delete process.env.TZ;
  else process.env.TZ = browser;
});

describe("a range's days and words", () => {
  for (const zone of BROWSERS) {
    it(`shows a month of the report as that month, in a browser in ${zone}`, () => {
      process.env.TZ = zone;
      expect(rangeDays(MARCH, REPORT)).toEqual({ from: "2026-03-01", to: "2026-03-31" });
      expect(rangeWords(MARCH.from, MARCH.to, REPORT)).toBe("Mar 1, 2026 – Mar 31, 2026");
    });
  }

  it("shows the day the clocks change as one day, and a range within a day with its times", () => {
    process.env.TZ = "America/Los_Angeles";
    // 29 March 2026 is 23 hours long in Berlin.
    const day = { from: "2026-03-28T23:00:00.000Z", to: "2026-03-29T22:00:00.000Z" };
    expect(rangeDays(day, REPORT)).toEqual({ from: "2026-03-29", to: "2026-03-29" });
    expect(rangeWords(day.from, day.to, REPORT)).toBe("Mar 29, 2026 – Mar 29, 2026");
    // Two hours of that day: 10:00 to 12:30 on Berlin's clock, after the change.
    const words = rangeWords("2026-03-29T08:00:00.000Z", "2026-03-29T10:30:00.000Z", REPORT);
    expect(words).toMatch(/^Mar 29, 2026, 10:00\sAM – Mar 29, 2026, 12:30\sPM$/);
    // Days are days in any zone, the last one included.
    expect(rangeWords("2026-03-01", "2026-03-31", REPORT)).toBe("Mar 1, 2026 – Mar 31, 2026");
  });

  it("writes an instant to its finest part, as a filter's words do: a second and a millisecond apart", () => {
    const ends = ["2026-03-29T08:00:01.000Z", "2026-03-29T08:00:01.001Z"].map((to) =>
      rangeWords("2026-03-29T08:00:00.000Z", to, REPORT),
    );
    expect(ends[0]).toMatch(/^Mar 29, 2026, 10:00\sAM – Mar 29, 2026, 10:00:01\sAM$/);
    expect(ends[1]).toMatch(/^Mar 29, 2026, 10:00\sAM – Mar 29, 2026, 10:00:01\.001\sAM$/);
  });
});

describe("a dashboard's range of instants", () => {
  useBoxes(1200, 800);
  const created = parameter("Created at", "date-range", { id: "created" });

  function shop() {
    const api = new FakeDashboardApi();
    api.board = dashboard({
      parameters: [created],
      cards: [
        questionCard(
          shownOf(QUESTIONS.orders.question),
          { x: 0, y: 0, w: 6, h: 4 },
          {
            questionId: QUESTIONS.orders.question.id,
            wiring: [{ parameterId: created.id, target: columnTarget("created_at") }],
          },
        ),
      ],
    });
    const plain = api.answer;
    api.answer = (questionId, values) => {
      const answer = plain(questionId, values);
      return "code" in answer ? answer : { ...answer, timeZone: REPORT };
    };
    return api;
  }

  for (const zone of BROWSERS) {
    it(`shows a shared month in the report's days and keeps each end until its day changes, in ${zone}`, async () => {
      process.env.TZ = zone;
      const api = shop();
      const app = openDashboard(
        api,
        `/dashboard/${DASHBOARD_ID}?created-at=${MARCH.from}~${MARCH.to}`,
      );
      await screen.findByRole("region", { name: "Orders" });
      const bar = screen.getByRole("group", { name: "Filters" });
      const chip = await waitFor(() =>
        within(bar).getByRole("button", { name: /^Created at.*Mar 1, 2026 – Mar 31, 2026/ }),
      );
      const user = userEvent.setup();
      await user.click(chip);
      const popover = screen.getByRole("dialog");
      const first = within(popover).getByLabelText("First day") as HTMLInputElement;
      const last = within(popover).getByLabelText("Last day") as HTMLInputElement;
      expect([first.value, last.value]).toEqual(["2026-03-01", "2026-03-31"]);

      // Applied as it is, it stays the instants it was.
      await user.click(within(popover).getByRole("button", { name: "Apply" }));
      expect(app.router.state.location.search).toMatchObject({
        "created-at": `${MARCH.from}~${MARCH.to}`,
      });
      expect(api.runs.at(-1)?.parameters).toEqual({
        created: { type: "absolute", ...MARCH },
      });

      // The last day changed is a day in the report's zone; the first stays the instant it was.
      await user.click(chip);
      const again = screen.getByRole("dialog");
      const end = within(again).getByLabelText("Last day");
      await user.clear(end);
      await user.type(end, "2026-03-15");
      await user.click(within(again).getByRole("button", { name: "Apply" }));
      await waitFor(() =>
        expect(api.runs.at(-1)?.parameters).toEqual({
          created: { type: "absolute", from: MARCH.from, to: "2026-03-15" },
        }),
      );
    });
  }
});
