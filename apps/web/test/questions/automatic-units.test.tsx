import type { Expr, ResultColumn, StructuredQuery, TableMetadata, TimeUnit } from "@novi/core";
import { call, col, lit, shiftBucket } from "@novi/core";
import { outputColumns, resolve, sentence, withUnitsTaken } from "@novi/query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { draftOf } from "../../src/features/questions/draft.ts";
import { type QuestionMetadata, questionMetadata } from "../../src/features/questions/metadata.ts";
import { sentenceText } from "../../src/features/questions/naming.ts";
import { resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import {
  customers,
  datasource,
  metadata,
  orders,
  ordersQuery,
  renderSentence,
} from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion, withDraft } from "./harness.tsx";

/**
 * A grouping by time that leaves its unit to Novi, on the question page:
 * the sentence says it is automatic, and what it came to once the answer to
 * the question as it stands says so; the answer's chart, and a click on it,
 * are of that unit; and a person can name one instead.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const automatic = call("time-bucket", [col("created_at")], { unit: "auto" });
const heldTo = (from: string, to: string): Expr =>
  call("time-range", [col("created_at"), lit(from, "date"), lit(to, "date")]);
const MARCH = heldTo("2026-03-01", "2026-04-01");
const day = (text: string) => Date.parse(`${text}T00:00:00Z`);

const over = (...filters: Expr[]): StructuredQuery => ({
  ...ordersQuery(),
  stages: [
    {
      filters,
      breakouts: [{ name: "created_at_auto", expr: automatic }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    },
  ],
});

/**
 * Runs a question as the server does, which holds `known`: its automatic
 * grouping by the unit it takes, which the answer's columns say, with a row
 * for each of the first buckets of the period from March 1.
 */
const answers =
  (known: QuestionMetadata): FakeQuestionApi["answer"] =>
  ({ query }) => {
    if (query === null) return { code: "not-found", message: "No such question." };
    const run = withUnitsTaken(resolve(query, known.provider));
    const columns = outputColumns(resolve(run, known.provider)).map(
      (column): ResultColumn => ({
        ...column,
        encoding: column.baseType === "datetime" ? "epoch-ms" : "f64",
      }),
    );
    const unit = columns.find((column) => column.unit !== undefined)?.unit;
    if (unit === undefined) return resultOf(columns, []);
    const start = shiftBucket(day("2026-03-01"), 0, unit, "UTC");
    return resultOf(
      columns,
      [0, 1, 2, 3].map((n) => [shiftBucket(start, n, unit, "UTC"), 10 * (n + 1)]),
    );
  };

function answering() {
  const api = new FakeQuestionApi();
  api.answer = answers(metadata);
  return api;
}

const open = (api: FakeQuestionApi, query: StructuredQuery) =>
  openQuestion(api, withDraft("/question/new", draftOf(query)));

const unitRun = (api: FakeQuestionApi) =>
  api.runs.map((run) => {
    const expr = run.query?.stages[0]?.breakouts?.[0]?.expr;
    return expr?.type === "call" ? expr.options?.unit : undefined;
  });

describe("choosing how a time is grouped", () => {
  const units = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: "Add a grouping" }));
    const popover = await screen.findByRole("dialog", { name: "Group by" });
    await user.click(within(popover).getByRole("option", { name: /^Created at/ }));
    return popover;
  };
  const rows = (popover: HTMLElement) =>
    within(popover)
      .getAllByRole("option")
      .map((option) => option.textContent);

  it("offers to leave the unit to Novi first, with what it would take now", async () => {
    const user = userEvent.setup();
    const view = renderSentence({ ...ordersQuery(), stages: [{ filters: [MARCH] }] });
    const popover = await units(user);
    expect(rows(popover)).toEqual([
      "AutomaticSuggestedDay",
      "Minute",
      "Hour",
      "Day",
      "Week",
      "Month",
      "Quarter",
      "Year",
    ]);
    // It is where the list starts: Enter takes it.
    await user.keyboard("{Enter}");
    await screen.findByRole("button", { name: "Grouping: Created at: Automatic" });
    expect(view.query().stages[0]?.breakouts).toEqual([
      { name: "created_at_auto", expr: automatic },
    ]);
  });

  it("finds the unit a person types, not the automatic one that comes to it", async () => {
    const user = userEvent.setup();
    const view = renderSentence();
    const popover = await units(user);
    // A sample's range is not the column's: with nothing to hold it, a month.
    expect(rows(popover)[0]).toBe("AutomaticSuggestedMonth");
    await user.keyboard("month{Enter}");
    await screen.findByRole("button", { name: "Grouping: Created at: Month" });
    expect(view.query().stages[0]?.breakouts?.[0]?.expr).toEqual(
      call("time-bucket", [col("created_at")], { unit: "month" }),
    );
  });
});

describe("a question built on others", () => {
  useBoxes(1200, 800);
  const MARCH_ORDERS = "0193b000-0000-7000-8000-00000000c001";
  const THEIRS = "0193b000-0000-7000-8000-00000000c002";
  const on = (questionId: string, ...stages: StructuredQuery["stages"]): StructuredQuery => ({
    ...ordersQuery(),
    source: { type: "question", questionId },
    stages: stages.length > 0 ? stages : [{}],
  });
  const count = { name: "count", expr: call("count", []) };
  const inMarch: StructuredQuery = { ...ordersQuery(), stages: [{ filters: [MARCH] }] };

  /** An API of these questions, whose columns are those of `ofQuery`, over `table`, the orders. */
  const saved = (
    questions: Record<string, StructuredQuery>,
    ofQuery = ordersQuery(),
    table = orders,
  ) => {
    const api = new FakeQuestionApi();
    api.tables = [table, customers];
    const resultColumns = outputColumns(resolve(ofQuery, metadata.provider));
    for (const [id, query] of Object.entries(questions)) {
      api.questions.set(id, { ...savedQuestion(id, "Theirs", query), resultColumns });
    }
    const infos = Object.entries(questions).map(
      ([id, query]) => [id, { name: "Theirs", columns: resultColumns, query }] as const,
    );
    api.answer = answers(questionMetadata(datasource, api.tables, Object.fromEntries(infos)));
    return api;
  };
  /** Opens the units of the time grouping being added; gives the row that leaves it to Novi. */
  const automaticRow = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole("button", { name: "Add a grouping" }));
    const adding = await screen.findByRole("dialog", { name: "Group by" });
    await user.click(within(adding).getByRole("option", { name: /^Created at/ }));
    return within(adding).getByRole("option", { name: /^Automatic/ });
  };
  /** The orders, whose profile read them all and says they are March's. */
  const marchOnly: TableMetadata = {
    ...orders,
    fields: orders.fields.map((field) => {
      if (field.name !== "created_at" || !field.fingerprint) return field;
      const [min, max] = [day("2026-03-01"), day("2026-03-31")];
      return { ...field, fingerprint: { ...field.fingerprint, min, max, complete: true } };
    }),
  };

  it.each([
    ["the questions under it hold", inMarch, orders],
    ["the table under them holds", ordersQuery(), marchOnly],
  ])("says the unit that fits what %s", async (_, deepest, table) => {
    const questions = { [MARCH_ORDERS]: deepest, [THEIRS]: on(MARCH_ORDERS) };
    open(saved(questions, ordersQuery(), table), on(THEIRS, { aggregations: [count] }));
    expect((await automaticRow(userEvent.setup())).textContent).toBe("AutomaticSuggestedDay");
  });

  it("says no unit in the editor until the answer does, where the page lacks what decides it", async () => {
    // The saved question leaves its own unit to Novi: the page knows the one it last took, not
    // the one it takes now, and nothing is cut finer than that.
    const byAutomatic = over(MARCH);
    const api = saved({ [THEIRS]: byAutomatic }, byAutomatic);
    open(api, on(THEIRS, { aggregations: [count] }));
    const user = userEvent.setup();
    const offered = await automaticRow(user);
    expect(offered.textContent).toBe("AutomaticSuggested");
    await user.click(offered);
    await user.click(
      await screen.findByRole("button", { name: /^Grouping: .*Automatic \(Day\)$/ }),
    );
    const changing = await screen.findByRole("dialog", { name: "Grouping" });
    expect(within(changing).getByRole("option", { name: /^Automatic/ }).textContent).toBe(
      "AutomaticSuggestedDay",
    );
  });
});

describe("an automatic grouping on the page", () => {
  useBoxes(1200, 800);

  const grouping = (words: string) => screen.findByRole("button", { name: `Grouping: ${words}` });

  it("says what it came to once there is an answer to the question as it stands", async () => {
    const api = answering();
    api.runsGate.close();
    open(api, over(MARCH));
    await grouping("Created at: Automatic");
    await waitFor(() => expect(api.runs).toHaveLength(1));
    // Nothing is said while it is only asked.
    expect(screen.queryByRole("button", { name: /^Grouping: .*\(/ })).toBeNull();
    api.runsGate.release();
    await grouping("Created at: Automatic (Day)");

    // Taking the filter away asks another question, whose unit is not known until it is answered.
    const user = userEvent.setup();
    api.runsGate.close();
    (await screen.findByRole("button", { name: /^Filter: Created at/ })).focus();
    await user.keyboard("{Delete}");
    await grouping("Created at: Automatic");
    await waitFor(() => expect(api.runs).toHaveLength(2));
    api.runsGate.release();
    await grouping("Created at: Automatic (Month)");
    // What was asked, both times, is the automatic unit: the server decides it.
    expect(unitRun(api)).toEqual(["auto", "auto"]);
  });

  it("can be given a unit instead, which then stays", async () => {
    const api = answering();
    open(api, over(MARCH));
    const user = userEvent.setup();
    await user.click(await grouping("Created at: Automatic (Day)"));
    const popover = await screen.findByRole("dialog", { name: "Grouping" });
    const chosen = within(popover).getByRole("option", { name: /^Automatic/ });
    expect(chosen.textContent).toContain("Day");
    await user.click(within(popover).getByRole("option", { name: "Week" }));
    await grouping("Created at: Week");
    await waitFor(() => expect(unitRun(api)).toEqual(["auto", "week"]));
  });

  it("does not say of another column the unit the answer took of this one", async () => {
    const api = answering();
    const later = {
      name: "later",
      displayName: "Later",
      expr: call("time-add", [col("created_at"), lit(1)], { unit: "day" }),
    };
    const [asked] = over(MARCH).stages;
    open(api, { ...ordersQuery(), stages: [{ ...asked, custom: [later] }] });
    const user = userEvent.setup();
    await user.click(await grouping("Created at: Automatic (Day)"));
    const popover = await screen.findByRole("dialog", { name: "Grouping" });
    await user.click(within(popover).getByRole("button", { name: "Back" }));
    await user.click(within(popover).getByRole("option", { name: /^Later/ }));
    // Nothing holds a time computed from another, so it is by month, as its answer is.
    const offered = within(popover).getByRole("option", { name: /^Automatic/ });
    expect(offered.textContent).toBe("AutomaticSuggestedMonth");
    await user.click(offered);
    await grouping("Later: Automatic (Month)");
  });

  it("draws the answer's unit, and a click on it stands for that bucket", async () => {
    const api = answering();
    open(api, over(MARCH));
    const answer = await screen.findByRole("region", { name: "Answer" });
    const figure = await waitFor(() => {
      const found = answer.querySelector<HTMLElement>("[role=figure]");
      if (!found) throw new Error("The chart is not drawn yet.");
      return found;
    });
    const user = userEvent.setup();
    figure.focus();
    await user.keyboard("{ArrowRight}{Enter}");
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    await user.click(within(menu).getByRole("menuitem", { name: "See this day by hour" }));
    await waitFor(() => expect(api.runs).toHaveLength(2));
    const zoomed = api.runs.at(-1)?.query?.stages[0];
    expect(zoomed?.breakouts).toEqual([{ name: "created_at_auto", expr: automatic }]);
    expect(zoomed?.filters).toEqual([
      call("time-range", [
        col("created_at"),
        lit("2026-03-01T00:00:00.000Z", "datetime"),
        lit("2026-03-02T00:00:00.000Z", "datetime"),
      ]),
    ]);
    await grouping("Created at: Automatic (Hour)");
  });

  it("names a new question without the unit, which follows the period shown", () => {
    const query = over();
    const unit: TimeUnit = "week";
    const answer = outputColumns(resolve(query, metadata.provider)).map((column) =>
      column.unit === undefined ? column : { ...column, unit },
    );
    const parts = sentence(query, metadata.provider, { answer });
    expect(parts.map((part) => part.text).join(" ")).toBe(
      "Count from Orders by Created at: Automatic (Week)",
    );
    expect(sentenceText(parts)).toBe("Count from Orders by Created at");
  });
});
