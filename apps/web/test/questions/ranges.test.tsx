import { call, col, lit } from "@novi/core";
import { addFilter } from "@novi/query";
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { metadata, ordersQuery, renderSentence } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * A filter a drill made, a range of instants, read back into its editor:
 * the calendar shows its days in the report's zone, whatever the
 * browser's, and Update keeps it as it was: every end but one whose day
 * is changed.
 */

const REPORT = "Europe/Berlin";
/** March in Berlin, as a drill into the month makes it: up to April's first instant, not including it. */
const MARCH = { from: "2026-02-28T23:00:00.000Z", to: "2026-03-31T22:00:00.000Z" };

let browser: string | undefined;
beforeEach(() => {
  browser = process.env.TZ;
});
afterEach(() => {
  if (browser === undefined) delete process.env.TZ;
  else process.env.TZ = browser;
});

const drilled = () =>
  addFilter(
    ordersQuery(),
    0,
    call("time-range", [col("created_at"), lit(MARCH.from, "datetime"), lit(MARCH.to, "datetime")]),
    { metadata: metadata.provider },
  ).query;

async function open() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^Filter: Created at/ }));
  const popover = await screen.findByRole("dialog", { name: "Filter" });
  const day = (name: string) => within(popover).getByLabelText(name) as HTMLInputElement;
  const update = () =>
    within(popover).getAllByRole("button", { name: "Update filter" })[0] as HTMLElement;
  return { user, day, update };
}

describe("a range a drill made", () => {
  for (const zone of ["America/Los_Angeles", "Asia/Tokyo"]) {
    it(`shows the month's days in the report's zone and keeps it on Update, in ${zone}`, async () => {
      process.env.TZ = zone;
      const query = drilled();
      const view = renderSentence(query, REPORT);
      const { user, day, update } = await open();
      expect([day("First day").value, day("Last day").value]).toEqual(["2026-03-01", "2026-03-31"]);
      await user.click(update());
      expect(view.query()).toEqual(query);
    });
  }

  // "Is within" stays "is within": as "is between", the untouched end would let April's first instant through.
  it.each([
    {
      changed: "Last day",
      to: "2026-03-15",
      ends: [lit(MARCH.from, "datetime"), lit("2026-03-16", "date")],
      words: "is from March 1, 2026 through March 15, 2026",
    },
    {
      changed: "First day",
      to: "2026-03-10",
      ends: [lit("2026-03-10", "date"), lit(MARCH.to, "datetime")],
      words: "is from March 10, 2026 through March 31, 2026",
    },
    {
      changed: "First day",
      to: "",
      ends: [lit(null), lit(MARCH.to, "datetime")],
      words: "is before April 1, 2026",
    },
  ])("keeps the instant at its other end when its $changed becomes “$to”", async (edit) => {
    process.env.TZ = "America/Los_Angeles";
    const view = renderSentence(drilled(), REPORT);
    const { user, day, update } = await open();
    fireEvent.change(day(edit.changed), { target: { value: edit.to } });
    await user.click(update());
    await screen.findByRole("button", { name: `Filter: Created at ${edit.words}` });
    expect(view.query().stages[0]?.filters).toEqual([
      call("time-range", [col("created_at"), ...edit.ends]),
    ]);
  });
});

describe("the question page", () => {
  useBoxes(1200, 800);

  it("shows a range in the zone its answer is in", async () => {
    process.env.TZ = "Asia/Tokyo";
    const api = new FakeQuestionApi();
    const id = "0193b000-0000-7000-8000-00000000b0a1";
    api.questions.set(id, savedQuestion(id, "March orders", drilled()));
    api.answer = () => ({
      ...resultOf([column("count", "Count", "aggregation", "integer")], [[42]]),
      timeZone: REPORT,
    });
    openQuestion(api, `/question/${id}`);
    await screen.findByText("42");
    const { day } = await open();
    expect([day("First day").value, day("Last day").value]).toEqual(["2026-03-01", "2026-03-31"]);
  });
});
