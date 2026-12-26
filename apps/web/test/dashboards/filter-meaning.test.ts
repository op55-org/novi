import type { Parameter, ParameterValue, ResultColumn } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { valueWords } from "../../src/features/dashboards/filterbar/words.ts";
import { currentValue, readValues } from "../../src/features/dashboards/filters.ts";
import { clickFilters } from "../../src/features/dashboards/wiring.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, dashboard, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

useBoxes(1280, 800);
afterEach(() => vi.unstubAllGlobals());

const EXPONENT = "9.007199254740993e15";
const DIGITS = "9007199254740993";
const JANUARY = "2025-01-01~2025-01-31";
const list = (...items: string[]) => ({
  source: "list" as const,
  options: items.map((value) => ({ value })),
});

/** A dashboard whose one question is filtered by `p`, or by nothing (`wired`), at `address`. */
async function open(p: Parameter, address = "", wired = true) {
  const api = new FakeDashboardApi();
  const { question } = QUESTIONS.orders;
  const place = { x: 0, y: 0, w: 6, h: 4 };
  api.board = dashboard({
    parameters: [p],
    cards: [
      questionCard(shownOf(question), place, {
        questionId: question.id,
        wiring: wired ? [{ parameterId: p.id, target: columnTarget("total") }] : [],
      }),
    ],
  });
  const app = openDashboard(api, `/dashboard/${api.board.id}${address}`);
  const user = userEvent.setup();
  const chip = await screen.findByRole("button", { name: new RegExp(`^${p.name}`) });
  const settings = async () => {
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: new RegExp(`^${p.name}`) }));
    return within(await screen.findByRole("dialog", { name: p.name }));
  };
  return { api, app, user, chip, settings };
}
const save = () => screen.getByRole("button", { name: "Save" });

describe("a default as an agent saved it", () => {
  const defaults: [string, Partial<Parameter> & Pick<Parameter, "type">, string][] = [
    ["an exponent", { type: "number", default: EXPONENT }, DIGITS],
    ["an exponent in a list", { type: "number", default: EXPONENT, values: list(DIGITS) }, DIGITS],
    ["a period in text", { type: "date-range", default: JANUARY }, "Jan 1, 2025 – Jan 31, 2025"],
    [
      "a period in text in a list",
      { type: "date-range", default: JANUARY, values: list(JANUARY) },
      "Jan 1, 2025 – Jan 31, 2025",
    ],
    ["the text true in a list", { type: "boolean", default: "true", values: list("true") }, "Yes"],
  ];
  it.each(defaults)("%s: accepted unchanged, it stays as it was given", async (_, given, words) => {
    const { type, ...settings } = given;
    const { chip, user, settings: edit } = await open(parameter("Choice", type, settings));
    expect(chip.textContent).toContain(words);
    const drawer = await edit();
    // By its field: a list of the filter's own says the same words above it.
    const field = drawer.getByText("Default").closest<HTMLElement>(".ui-field");
    if (!field) throw new Error("The settings have a default.");
    await user.click(within(field).getByText(words));
    const dialog = within(await screen.findByRole("dialog", { name: "Default" }));
    await user.click(dialog.getByRole("button", { name: "Use as default" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Default" })).toBeNull());
    expect(within(field).getByText(words)).toBeDefined();
    expect(save()).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Undo" })).toHaveProperty("disabled", true);
  });
});

describe("the words say the comparison", () => {
  it.each<[string, Partial<Parameter> & Pick<Parameter, "type">, string]>([
    ["is not Yes", { type: "boolean", operator: "not-equals", default: "true" }, "Not Yes"],
    ["at least", { type: "number", operator: "between", default: "1e1" }, "At least 10"],
    [
      "from a day",
      { type: "date", operator: "between", default: "2025-01-01" },
      "From Jan 1, 2025",
    ],
    [
      "not on a day",
      { type: "date", operator: "not-equals", default: "2025-01-01" },
      "Not Jan 1, 2025",
    ],
  ])("%s", (_, { type, ...settings }, words) => {
    const p = parameter("Choice", type, settings);
    expect(valueWords(p, currentValue(p, {}), "UTC")).toBe(words);
  });
});

describe("the settings offer what the filter's kind can do", () => {
  it.each([
    ["text", ["Is", "Is not", "Contains", "Starts with"], true],
    ["number", ["Equal to", "Not equal to", "Between", "More than", "Less than"], true],
    ["date", ["On", "Not on", "Between", "After", "Before"], true],
    ["boolean", ["Is", "Is not"], false],
    ["date-range", null, false],
  ] as const)("%s", async (type, conditions, several) => {
    const { user, settings } = await open(parameter("Choice", type));
    const drawer = await settings();
    expect(drawer.queryByRole("switch", { name: "Several values" }) !== null).toBe(several);
    const condition = drawer.queryByRole("combobox", { name: "Condition" });
    if (conditions === null) {
      expect(condition).toBeNull();
      return;
    }
    if (condition) await user.click(condition);
    const offered = await screen.findAllByRole("option");
    expect(offered.map((option) => option.textContent)).toEqual(conditions);
  });

  it("names a stored condition its kind does not make at the condition, and takes another", async () => {
    const p = parameter("City", "text", { operator: "between", default: ["a", "b"] });
    const { user, settings } = await open(p);
    const drawer = await settings();
    expect(drawer.getByText(/^City cannot compare values this way/)).toBeDefined();
    await user.click(drawer.getByRole("combobox", { name: "Condition" }));
    await user.click(await screen.findByRole("option", { name: "Contains" }));
    expect(drawer.queryByText(/cannot compare/)).toBeNull();
    expect(save()).toHaveProperty("disabled", false);
  });

  it("names a stored default the filter cannot use at the default, and takes it cleared", async () => {
    const { user, settings } = await open(parameter("Amount", "number", { default: "abc" }));
    const drawer = await settings();
    expect(drawer.getByText("Amount cannot use its default. Choose another value or clear it."));
    expect(save()).toHaveProperty("disabled", true);
    await user.click(drawer.getByText("abc"));
    const dialog = within(await screen.findByRole("dialog", { name: "Default" }));
    await user.click(dialog.getByRole("button", { name: "Clear" }));
    expect(drawer.queryByText(/cannot use its default/)).toBeNull();
    expect(save()).toHaveProperty("disabled", false);
  });

  it("lets several yes and no, stored before, be turned off", async () => {
    // The orders have no column of yes and no, and a save refuses the filter on another.
    const active = parameter("Active", "boolean", { multiple: true });
    const { api, user, settings } = await open(active, "", false);
    const drawer = await settings();
    await user.click(drawer.getByRole("switch", { name: "Several values" }));
    await user.keyboard("{Escape}");
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board.parameters[0]).not.toHaveProperty("multiple");
  });
});

describe("a fixed list", () => {
  it.each([
    ["text", "Paid", " "],
    ["number", "10", "abc"],
  ] as const)("of %s does not offer a stored choice it cannot apply", async (type, good, bad) => {
    const values = {
      source: "list" as const,
      options: [{ value: good }, { value: bad, label: "Open" }],
    };
    const p = parameter("Status", type, { default: good, values });
    const { app, chip, user } = await open(p);
    await user.click(chip);
    expect(await screen.findByRole("radio", { name: good })).toBeDefined();
    expect(screen.queryByRole("radio", { name: "Open" })).toBeNull();
    expect(currentValue(p, readValues([p], app.router.state.location.search))).toBe(good);
  });

  const clicked = (p: Parameter, value: ParameterValue | { from: string; to: string }) => {
    const field = { schema: null, table: "orders", column: "c" };
    const column = { name: "c", displayName: "C", baseType: "string", field } as ResultColumn;
    const entry = typeof value === "object" ? { column: "c", ...value } : { column: "c", value };
    const wired = [{ parameter: p, field }];
    return clickFilters([entry as never], [column], wired, String, String, "UTC");
  };
  it("is set by a click on a chart only to what it holds", () => {
    const status = parameter("Status", "text", { values: list("Paid") });
    expect(clicked(status, "Paid")).toHaveLength(1);
    expect(clicked(status, "Open")).toEqual([]);
    const amount = parameter("Amount", "number", { values: list(EXPONENT) });
    expect(clicked(amount, DIGITS)).toHaveLength(1);
    expect(clicked(amount, "9007199254740992")).toEqual([]);
    const several = parameter("Status", "text", { multiple: true, values: list("Paid") });
    expect(clicked(several, "Paid")).toMatchObject([{ value: ["Paid"] }]);
    expect(clicked(several, "Open")).toEqual([]);
  });
  it("is set by a brushed range only to a period it holds", () => {
    const period = parameter("Period", "date-range", { values: list(JANUARY) });
    expect(clicked(period, { from: "2025-01-01", to: "2025-01-31" })).toHaveLength(1);
    expect(clicked(period, { from: "2025-02-01", to: "2025-02-28" })).toEqual([]);
    expect(
      clicked(parameter("Period", "date-range"), { from: "2025-02-01", to: "2025-02-28" }),
    ).toHaveLength(1);
  });
});
