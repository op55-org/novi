import { col, type Parameter, type ParameterValue } from "@novi/core";
import { parameterFilter } from "@novi/query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { valueWords } from "../../src/features/dashboards/filterbar/words.ts";
import { readValues, writeValue } from "../../src/features/dashboards/filters.ts";
import { statusField } from "../questions/fixtures.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, dashboard, id, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

useBoxes(1280, 800);
afterEach(() => vi.unstubAllGlobals());
function paths(api: FakeDashboardApi) {
  return api.calls.map((c) => c.path.split("?")[0]).filter((path) => path?.endsWith("/values"));
}
async function start(p: Parameter) {
  const api = new FakeDashboardApi();
  api.board = dashboard({ parameters: [p] });
  const app = openDashboard(api);
  const user = userEvent.setup();
  const chip = () => screen.getByRole("button", { name: new RegExp(`^${p.name}`) });
  const openDefault = async (label: string) => {
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(chip());
    const drawer = within(await screen.findByRole("dialog", { name: p.name }));
    // The filter's own list says its choices in the same words.
    const field = drawer.getByText("Default").closest<HTMLElement>(".ui-field");
    if (!field) throw new Error("The default has no field.");
    await user.click(within(field).getByText(label));
    return within(await screen.findByRole("dialog", { name: "Default" }));
  };
  await screen.findByRole("button", { name: "Edit" });
  return { api, app, user, chip, openDefault };
}
it("a true default selected by its label displays Yes and filters on true", async () => {
  const p = parameter("Active", "boolean", {
    id: "active",
    values: {
      source: "list",
      options: [
        { value: "true", label: "Active customers" },
        { value: "false", label: "Inactive customers" },
      ],
    },
  });
  const { user, openDefault, api, chip } = await start(p);
  const dialog = await openDefault("None");
  await user.click(dialog.getByRole("radio", { name: "Active customers" }));
  await user.click(dialog.getByRole("button", { name: "Use as default" }));
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByRole("button", { name: "Edit" });
  const after = api.board.parameters[0]?.default;
  expect(after).toBe(true);
  expect(chip().textContent).toContain("Yes");
  expect(paths(api)).toEqual([]);
});

it("a number chosen from the fixed list still belongs after the address round trip", async () => {
  const p = parameter("Amount", "number", {
    id: "amount",
    values: {
      source: "list",
      options: [
        { value: "1.00", label: "One" },
        { value: "2.00", label: "Two" },
      ],
    },
  });
  const { user, chip, app, api } = await start(p);
  await user.click(chip());
  await user.click(await screen.findByRole("radio", { name: "One" }));
  await user.click(screen.getByRole("button", { name: "Apply" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await user.click(chip());
  const selected = await screen.findByRole("radio", { name: "One" });
  expect(screen.queryByText(/outside the list/)).toBeNull();
  expect(app.router.state.location.search.amount).toBe(1);
  expect(paths(api)).toEqual([]);
  expect(selected).toHaveProperty("checked", true);
});

it.each(["list", "targets", "free"] as const)("new dashboard values for %s", async (mode) => {
  const api = new FakeDashboardApi();
  const key = id();
  const question = QUESTIONS.orders.question;
  const options =
    mode === "list"
      ? { source: "list" as const, options: [{ value: "Paid", label: "Paid orders" }] }
      : mode === "targets"
        ? { source: "targets" as const }
        : undefined;
  const p = parameter("Status", "text", { id: "status", values: options });
  const card = questionCard(
    shownOf(question),
    { x: 0, y: 0, w: 6, h: 4 },
    { questionId: question.id, wiring: [{ parameterId: p.id, target: columnTarget("status") }] },
  );
  api.drafts.set(key, {
    kind: "dashboard",
    id: key,
    name: "Checks",
    description: null,
    collectionId: dashboard().collectionId,
    parameters: [p],
    tabs: [],
    replaces: null,
    questions: [],
    cards: [card],
    expiresAt: "2027-01-01T00:00:00.000Z",
  });
  api.fieldValues.set(statusField.id, {
    values: [{ value: "Paid" }, { value: "Open" }],
    truncated: false,
    timedOut: false,
    someFailed: false,
  });
  openDashboard(api, `/drafts/${key}`);
  const user = userEvent.setup();
  const open = within(await screen.findByRole("dialog", { name: "New dashboard" }));
  await user.click(open.getByRole("button", { name: "Open editor" }));
  await user.click(await screen.findByRole("button", { name: /^Status/ }));
  const drawer = within(await screen.findByRole("dialog", { name: "Status" }));
  await waitFor(() =>
    expect(drawer.getByRole("combobox", { name: "Orders" }).textContent).toContain("Status"),
  );
  await user.click(drawer.getByText("None"));
  const dialog = within(await screen.findByRole("dialog", { name: "Default" }));
  if (mode === "free") await dialog.findByRole("combobox");
  else await dialog.findByRole("radio", { name: mode === "list" ? "Paid orders" : "Paid" });
  const requests = paths(api);
  expect(requests).toEqual(mode === "targets" ? [`/api/v1/fields/${statusField.id}/values`] : []);
});

it("does not silently clear a date range when the person applies a listed period", async () => {
  const p = parameter("Period", "date-range", {
    id: "period",
    values: { source: "list", options: [{ value: "2025-01-01~2025-01-31", label: "January" }] },
  });
  const { user, chip, api, app } = await start(p);
  await user.click(chip());
  await user.click(await screen.findByRole("radio", { name: "January" }));
  await user.click(screen.getByRole("button", { name: "Apply" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(chip().textContent).toContain("Jan 1, 2025 – Jan 31, 2025");
  expect(paths(api)).toEqual([]);
  expect(app.router.state.location.search.period).toBe("2025-01-01~2025-01-31");
});

it("names the unreadable option before Save and lets the editor remove its filter", async () => {
  const p = parameter("Amount", "number", {
    values: { source: "list", options: [{ value: "abc", label: "One" }] },
  });
  const { user, chip } = await start(p);
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await user.click(chip());
  const drawer = within(await screen.findByRole("dialog", { name: p.name }));
  await user.click(drawer.getByRole("switch", { name: "Required" }));
  expect(drawer.getByRole("alert").textContent).toContain("“abc”");
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
  await user.click(drawer.getByRole("button", { name: "Remove filter" }));
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", false);
});

type Row = [
  type: Parameter["type"],
  operator: Parameter["operator"],
  multiple: boolean,
  value: ParameterValue,
  options: (string | number)[],
  words: string,
  predicate: string,
];
const rows: Row[] = [
  ["text", "equals", false, "Paid", ["Paid"], "Paid", "="],
  ["text", "equals", true, ["Paid", "New"], ["Paid", "New"], "Paid and 1 more", "in"],
  ["text", "not-equals", false, "New", ["New"], "Not New", "!="],
  ["text", "contains", false, "ai", ["ai"], "Contains ai", "contains"],
  ["text", "starts-with", true, ["Pa", "Ne"], ["Pa", "Ne"], "Starts with Pa and 1 more", "or"],
  ["text", "not-equals", true, ["Paid", "New"], ["Paid", "New"], "Not Paid and 1 more", "not-in"],
  ["text", "contains", true, ["ai", "ew"], ["ai", "ew"], "Contains ai and 1 more", "or"],
  ["text", "starts-with", false, "Pa", ["Pa"], "Starts with Pa", "starts-with"],
  ["number", "equals", false, 1, ["1.00"], "1", "="],
  [
    "number",
    "equals",
    true,
    ["9007199254740993", 2],
    ["9007199254740993.00", 2],
    "9007199254740993 and 1 more",
    "in",
  ],
  ["number", "not-equals", false, 1, ["1.00"], "Not 1", "!="],
  ["number", "not-equals", true, [10, 20], [10, 20], "Not 10 and 1 more", "not-in"],
  ["number", "greater-than", false, 10, [10], "More than 10", ">"],
  ["number", "less-than", false, 20, [20], "Less than 20", "<"],
  ["number", "between", false, [10, 20], [10, 20], "10 – 20", "between"],
  ["date", "equals", false, "2025-01-01", ["2025-01-01"], "Jan 1, 2025", "="],
  ["date", "greater-than", false, "2025-01-01", ["2025-01-01"], "After Jan 1, 2025", ">"],
  ["date", "less-than", false, "2025-01-01", ["2025-01-01"], "Before Jan 1, 2025", "<"],
  [
    "date",
    "between",
    false,
    ["2025-01-01", "2025-01-31"],
    ["2025-01-01", "2025-01-31"],
    "Jan 1, 2025 – Jan 31, 2025",
    "between",
  ],
  [
    "date",
    "equals",
    true,
    ["2025-01-01", "2025-01-31"],
    ["2025-01-01", "2025-01-31"],
    "Jan 1, 2025 and 1 more",
    "in",
  ],
  [
    "date-range",
    "between",
    false,
    { type: "absolute", from: "2025-01-01", to: "2025-01-31" },
    ["2025-01-01~2025-01-31"],
    "Jan 1, 2025 – Jan 31, 2025",
    "time-range",
  ],
  [
    "date-range",
    "between",
    false,
    { type: "relative", amount: 7, unit: "day", direction: "last", includeCurrent: false },
    ["last-7-day"],
    "Previous 7 days",
    "time-relative",
  ],
  ["boolean", "equals", false, true, ["true"], "Yes", "="],
  ["boolean", "equals", false, false, ["false"], "No", "="],
];
/** The rows a page is opened for: every kind of filter by every kind of control it is given. */
const drawn = (listed: boolean) =>
  rows.filter(([type, operator, multiple, , options]) =>
    [
      "text equals false Paid",
      "text starts-with true Pa",
      "number equals true 9007199254740993.00",
      "number between false 10",
      "date equals true 2025-01-01",
      "date-range between false 2025-01-01~2025-01-31",
      "date-range between false last-7-day",
      "boolean equals false false",
      // Typed, each comparison of one value has a field; a list draws them all alike.
      ...(listed
        ? []
        : [
            "number less-than false 20",
            "date greater-than false 2025-01-01",
            "date between false 2025-01-01",
          ]),
    ].includes(`${type} ${operator} ${multiple} ${options[0]}`),
  );

it.each(rows)(
  "%s %s (multiple %s) keeps %j through the words, address and query",
  (type, operator, multiple, value, options, words, fn) => {
    const p = parameter("Choice", type, { id: "choice", operator, multiple });
    expect(valueWords(p, value, "UTC")).toBe(words);
    const address = writeValue({}, p, value);
    expect(address.choice).toEqual(type === "date-range" ? options[0] : value);
    const sent = readValues([p], address).choice;
    expect(sent).toEqual(value);
    expect(parameterFilter(p, col("field"), sent)).toMatchObject({ fn });
  },
);

for (const listed of [true, false]) {
  it.each(drawn(listed))(
    `${listed ? "listed" : "free"} %s %s (multiple %s) keeps %j through the control and chip`,
    async (type, operator, multiple, value, options, words) => {
      const p = parameter("Choice", type, {
        id: "choice",
        operator,
        multiple,
        default: value,
        values: listed
          ? { source: "list", options: options.map((value) => ({ value })) }
          : undefined,
      });
      const { api, user, chip, openDefault } = await start(p);
      expect(chip().textContent).toContain(words);
      const dialog = await openDefault(words);
      if (listed) {
        const pair = operator === "between" && type !== "date-range";
        const role = multiple ? "checkbox" : "radio";
        expect(dialog.getAllByRole(role)).toHaveLength(pair ? options.length * 2 : options.length);
        expect(dialog.getAllByRole(role, { checked: true })).toHaveLength(options.length);
      } else if (type === "boolean" || (type === "date-range" && options[0] === "last-7-day")) {
        const chosen = dialog.getByRole("button", { name: words, pressed: true });
        await user.click(chosen);
      } else if (
        type === "text" ||
        multiple ||
        (type === "number" && (operator === "equals" || operator === "not-equals"))
      ) {
        expect(dialog.getByRole("combobox")).toBeDefined();
      } else if (type === "number") {
        expect(dialog.getAllByRole("textbox")).toHaveLength(options.length);
      }
      if (listed || (type !== "boolean" && options[0] !== "last-7-day")) {
        await user.click(dialog.getByRole("button", { name: "Use as default" }));
      }
      const drawer = within(screen.getByRole("dialog", { name: "Choice" }));
      await user.click(drawer.getByRole("switch", { name: "Required" }));
      await user.keyboard("{Escape}");
      await user.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("button", { name: "Edit" });
      const saved = api.board.parameters[0];
      expect(saved?.default).toEqual(value);
      expect(paths(api)).toEqual([]);
    },
  );
}

it("sends both independently chosen endpoints and marks only the exact numbers when reopened", async () => {
  const lower = "9007199254740992",
    upper = "9007199254740993";
  const amount = parameter("Amount", "number", {
    id: "amount",
    operator: "between",
    values: {
      source: "list",
      options: [{ value: lower }, { value: `${upper}.00` }, { value: "9007199254740994" }],
    },
  });
  const api = new FakeDashboardApi();
  const question = QUESTIONS.orders.question;
  api.board = dashboard({
    parameters: [amount],
    cards: [
      questionCard(
        shownOf(question),
        { x: 0, y: 0, w: 6, h: 4 },
        {
          questionId: question.id,
          wiring: [{ parameterId: amount.id, target: columnTarget("total") }],
        },
      ),
    ],
  });
  const app = openDashboard(api);
  const user = userEvent.setup();
  const open = async () => {
    await user.click(await screen.findByRole("button", { name: /^Amount/ }));
    return {
      from: within(await screen.findByRole("group", { name: "From" })),
      to: within(await screen.findByRole("group", { name: "To" })),
    };
  };
  const { from, to } = await open();
  await user.click(from.getByRole("radio", { name: lower }));
  await user.click(to.getByRole("radio", { name: `${upper}.00` }));
  await user.click(screen.getByRole("button", { name: "Apply" }));
  await waitFor(() =>
    expect(api.runs.at(-1)?.parameters).toEqual({ amount: [lower, `${upper}.00`] }),
  );
  expect(app.router.state.location.search.amount).toEqual([lower, `${upper}.00`]);
  const again = await open();
  expect(again.from.getByRole("radio", { checked: true })).toBe(
    again.from.getByRole("radio", { name: lower }),
  );
  expect(again.to.getByRole("radio", { checked: true })).toBe(
    again.to.getByRole("radio", { name: `${upper}.00` }),
  );
  expect(paths(api)).toEqual([]);
});
