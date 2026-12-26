import { call, col, type Expr, lit, toRelationInfo } from "@novi/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConditionEditor } from "../../../src/features/admin/permissions/ConditionEditor.tsx";
import { orders, stubFieldValues } from "../../questions/fixtures.tsx";

/**
 * The days a row policy's range shows are those it lets through: "is
 * between" holds the instant that ends it, "is within" stops there, as in a
 * question's filter. Changing one end leaves the other exactly as it is
 * stored, so a policy lets no row in or out at an end nobody changed.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** From half past nine on January 1 to the first instant of February 1. */
const START = lit("2026-01-01T09:30:00Z", "datetime");
const END = lit("2026-02-01T00:00:00Z", "datetime");

const range = (fn: string, from: Expr, to: Expr) => call(fn, [col("created_at"), from, to]);

/** Orders whose `created_at` holds days alone. */
const byDay = {
  ...orders,
  fields: orders.fields.map((field) =>
    field.name === "created_at"
      ? { ...field, baseType: "date" as const, temporalStorage: "date" as const }
      : field,
  ),
};

/** A policy's condition opened to be changed; gives what was applied. */
function change(condition: Expr, table = orders) {
  stubFieldValues({});
  const applied = vi.fn<(condition: Expr) => void>();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConditionEditor
        relation={toRelationInfo(table)}
        fields={table.fields}
        supports={undefined}
        attributes={[]}
        condition={condition}
        applyLabel="Update"
        onApply={applied}
      />
    </QueryClientProvider>,
  );
  return applied;
}

const day = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const update = () => userEvent.setup().click(screen.getByRole("button", { name: "Update" }));

it.each([
  ["between", "2026-02-01"],
  ["time-range", "2026-01-31"],
])("shows the last day a policy's %s lets through: %s", (fn, last) => {
  change(range(fn, START, END));
  expect(day("First day").value).toBe("2026-01-01");
  expect(day("Last day").value).toBe(last);
});

describe("the end nobody changed", () => {
  it.each([
    ["between", "First day", "2026-01-15", [lit("2026-01-15", "date"), END]],
    ["between", "Last day", "2026-01-20", [START, lit("2026-01-20", "date")]],
    ["time-range", "First day", "2026-01-15", [lit("2026-01-15", "date"), END]],
    // "Is within" stops where the day after its last one begins.
    ["time-range", "Last day", "2026-01-20", [START, lit("2026-01-21", "date")]],
  ] as const)(
    "is the instant stored, in a policy's %s whose %s is changed",
    async (fn, end, to, [from, until]) => {
      const applied = change(range(fn, START, END));
      fireEvent.change(day(end), { target: { value: to } });
      await update();
      expect(applied.mock.calls).toEqual([[range(fn, from, until)]]);
    },
  );

  it("is the instant stored where a day was left half typed and put back", async () => {
    const applied = change(range("between", START, END));
    const last = day("Last day");
    // A browser gives a day half typed no value, and says so in its validity.
    const validity = { badInput: true };
    Object.defineProperty(last, "validity", { value: validity });
    fireEvent.keyUp(last);
    expect(last.value).toBe("");
    validity.badInput = false;
    fireEvent.change(last, { target: { value: "2026-02-01" } });
    expect(last.value).toBe("2026-02-01");
    await update();
    expect(applied.mock.calls).toEqual([[range("between", START, END)]]);
  });

  it.each([
    ["between", lit("2026-01-31", "date")],
    ["time-range", lit("2026-02-01", "date")],
  ])("is the day stored, in a policy's %s on a column of days", async (fn, end) => {
    const applied = change(range(fn, lit("2026-01-01", "date"), end), byDay);
    expect(day("Last day").value).toBe("2026-01-31");
    fireEvent.change(day("First day"), { target: { value: "2026-01-15" } });
    await update();
    expect(applied.mock.calls).toEqual([[range(fn, lit("2026-01-15", "date"), end)]]);
  });

  it("is not in question on a column of days that ends with an instant: that is not changed here", () => {
    change(range("between", START, END), byDay);
    expect(screen.getByText(/^This condition cannot be changed here/)).toBeDefined();
    expect(screen.queryByLabelText("First day")).toBeNull();
  });
});
