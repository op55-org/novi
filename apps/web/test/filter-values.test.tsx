import { type Expr, toRelationInfo } from "@novi/core";
import { addFilter } from "@novi/query";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConditionEditor } from "../src/features/admin/permissions/ConditionEditor.tsx";
import {
  metadata,
  orders,
  ordersQuery,
  renderSentence,
  stubFieldValues,
} from "./questions/fixtures.tsx";

/**
 * A question's filter and a row policy's condition ask for an operator's
 * values with the same controls, and make the same expression of them.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

type User = ReturnType<typeof userEvent.setup>;

/** One of the two editors, open on nothing yet: the box it is in, and what it made. */
interface Editor {
  box: HTMLElement;
  apply: string;
  made: () => Expr | undefined;
}

const EDITORS = {
  "a question's filter": async (user: User, column: string, more: boolean): Promise<Editor> => {
    const view = renderSentence();
    await user.click(screen.getByRole("button", { name: "Add a filter" }));
    const box = await screen.findByRole("dialog", { name: "Filter" });
    await user.click(within(box).getByRole("option", { name: column }));
    if (more) await user.click(within(box).getByRole("button", { name: "More conditions" }));
    return { box, apply: "Add filter", made: () => view.query().stages[0]?.filters?.[0] };
  },
  "a row policy's condition": async (user: User, column: string): Promise<Editor> => {
    const applied = vi.fn<(condition: Expr) => void>();
    const box = renderCondition(applied);
    await user.click(within(box).getByRole("combobox", { name: "Column" }));
    await user.click(await screen.findByRole("option", { name: column }));
    return { box, apply: "Apply", made: () => applied.mock.calls[0]?.[0] };
  },
};

function renderCondition(onApply: (condition: Expr) => void, condition?: Expr): HTMLElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ConditionEditor
        relation={toRelationInfo(orders)}
        fields={orders.fields}
        supports={undefined}
        attributes={[]}
        applyLabel="Apply"
        onApply={onApply}
        {...(condition ? { condition } : {})}
      />
    </QueryClientProvider>,
  ).container;
}

const type = (label: string, text: string) => async (user: User, box: HTMLElement) => {
  await user.type(within(box).getByRole("textbox", { name: label }), text);
};

const day = (label: string, value: string) => (box: HTMLElement) => {
  fireEvent.change(within(box).getByLabelText(label), { target: { value } });
};

const column = (name: string): Expr => ({ type: "column", name });
const date = (value: string): Expr => ({ type: "literal", value, as: "date" });

interface Case {
  editor: string;
  column: string;
  /** Whether a question offers the condition one step away. */
  more?: boolean;
  condition: string;
  fill?: (user: User, box: HTMLElement) => Promise<void> | void;
  made: Expr;
}

const CASES: Case[] = [
  {
    editor: "one text",
    column: "Status",
    condition: "starts with",
    fill: type("Value", " Pro"),
    made: {
      type: "call",
      fn: "starts-with",
      args: [column("status"), { type: "literal", value: " Pro" }],
    },
  },
  {
    editor: "one number",
    column: "Total",
    condition: "is at least",
    fill: type("Value", "12.5"),
    made: { type: "call", fn: ">=", args: [column("total"), { type: "literal", value: 12.5 }] },
  },
  {
    editor: "two numbers",
    column: "Total",
    condition: "is between",
    fill: async (user, box) => {
      await type("From", "10")(user, box);
      await type("To", "20")(user, box);
    },
    made: {
      type: "call",
      fn: "between",
      args: [column("total"), { type: "literal", value: 10 }, { type: "literal", value: 20 }],
    },
  },
  {
    editor: "a list",
    column: "Total",
    condition: "is one of",
    fill: async (user, box) => {
      await user.type(within(box).getByLabelText("Type a number, then Enter"), "3{Enter}4{Enter}");
    },
    made: {
      type: "call",
      fn: "in",
      args: [column("total"), { type: "literal", value: 3 }, { type: "literal", value: 4 }],
    },
  },
  {
    editor: "no value",
    column: "Gift",
    more: true,
    condition: "is missing",
    made: { type: "call", fn: "is-null", args: [column("gift")] },
  },
  {
    editor: "a day",
    column: "Created at",
    more: true,
    condition: "is before",
    fill: (_, box) => day("Date", "2026-03-04")(box),
    made: { type: "call", fn: "<", args: [column("created_at"), date("2026-03-04")] },
  },
  {
    editor: "a range of days",
    column: "Created at",
    more: true,
    condition: "is between",
    fill: (_, box) => {
      day("First day", "2026-01-01")(box);
      day("Last day", "2026-01-31")(box);
    },
    made: {
      type: "call",
      fn: "between",
      args: [column("created_at"), date("2026-01-01"), date("2026-01-31")],
    },
  },
  {
    editor: "a period",
    column: "Created at",
    more: true,
    condition: "is in",
    fill: async (user, box) => {
      const amount = within(box).getByRole("spinbutton", { name: "How many" });
      await user.clear(amount);
      await user.type(amount, "6");
    },
    made: {
      type: "call",
      fn: "time-relative",
      args: [column("created_at")],
      options: { direction: "last", amount: 6, unit: "day", includeCurrent: false },
    },
  },
];

describe.each(Object.entries(EDITORS))("%s", (_, open) => {
  it.each(CASES.map((each) => [each.editor, each] as const))("takes %s", async (_, each) => {
    stubFieldValues({});
    const user = userEvent.setup();
    const { box, apply, made } = await open(user, each.column, each.more === true);
    await user.click(within(box).getByRole("combobox", { name: "Condition" }));
    await user.click(await screen.findByRole("option", { name: each.condition }));
    await each.fill?.(user, box);
    await user.click(within(box).getByRole("button", { name: apply }));
    expect(made()).toEqual(each.made);
  });

  it("says what is wrong with a value once it is applied, beside it, and takes it mended", async () => {
    stubFieldValues({});
    const user = userEvent.setup();
    const { box, apply, made } = await open(user, "Total", false);
    await user.click(within(box).getByRole("combobox", { name: "Condition" }));
    await user.click(await screen.findByRole("option", { name: "is less than" }));
    const value = within(box).getByRole("textbox", { name: "Value" });
    expect(value.getAttribute("inputmode")).toBe("decimal");
    await user.type(value, "ten");
    expect(within(box).queryByRole("alert")).toBeNull();
    await user.click(within(box).getByRole("button", { name: apply }));
    const alert = within(box).getByRole("alert");
    expect(alert.textContent).toBe("Expected a number.");
    expect(value.getAttribute("aria-invalid")).toBe("true");
    expect(value.getAttribute("aria-describedby")).toBe(alert.id);
    await user.clear(value);
    await user.type(value, "10{Enter}");
    expect(made()).toEqual({
      type: "call",
      fn: "<",
      args: [column("total"), { type: "literal", value: 10 }],
    });
  });
});

/** A range that ends with an instant, as a drill makes one. */
const january = (fn: string): Expr => ({
  type: "call",
  fn,
  args: [
    column("created_at"),
    { type: "literal", value: "2026-01-01T00:00:00Z", as: "datetime" },
    { type: "literal", value: "2026-02-01T00:00:00Z", as: "datetime" },
  ],
});

describe("the last day of a range that ends with an instant", () => {
  const lastDay = (box: HTMLElement) =>
    (within(box).getByLabelText("Last day") as HTMLInputElement).value;

  const shows = [
    ["time-range", "2026-01-31"],
    ["between", "2026-02-01"],
  ] as const;

  it.each(shows)("is, in a question's filter by %s, %s", async (fn, shown) => {
    stubFieldValues({});
    const user = userEvent.setup();
    renderSentence(addFilter(ordersQuery(), 0, january(fn), { metadata: metadata.provider }).query);
    await user.click(screen.getByRole("button", { name: /^Filter: Created at/ }));
    const box = await screen.findByRole("dialog", { name: "Filter" });
    await user.click(within(box).getByRole("button", { name: "More conditions" }));
    expect(lastDay(box)).toBe(shown);
  });

  it.each(shows)("is, in a row policy's %s, %s", (fn, shown) => {
    stubFieldValues({});
    expect(lastDay(renderCondition(() => undefined, january(fn)))).toBe(shown);
  });
});
