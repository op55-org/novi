import { type Expr, toRelationInfo } from "@novi/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ConditionEditor } from "../../../src/features/admin/permissions/ConditionEditor.tsx";
import { orders, stubFieldValues } from "../../questions/fixtures.tsx";

/**
 * The days a row policy's range shows are those it lets through: "is
 * between" holds the instant that ends it, "is within" stops there, as in a
 * question's filter.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const createdAt: Expr = { type: "column", name: "created_at" };

/** From January 1 to the first instant of February 1. */
const january = (fn: string): Expr => ({
  type: "call",
  fn,
  args: [
    createdAt,
    { type: "literal", value: "2026-01-01T00:00:00Z", as: "datetime" },
    { type: "literal", value: "2026-02-01T00:00:00Z", as: "datetime" },
  ],
});

/** A policy's condition opened to be changed; gives what was applied. */
function change(condition: Expr) {
  stubFieldValues({});
  const applied = vi.fn<(condition: Expr) => void>();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConditionEditor
        relation={toRelationInfo(orders)}
        fields={orders.fields}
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

it.each([
  ["between", "2026-02-01"],
  ["time-range", "2026-01-31"],
])("shows the last day a policy's %s lets through: %s", (fn, last) => {
  change(january(fn));
  expect(day("First day").value).toBe("2026-01-01");
  expect(day("Last day").value).toBe(last);
});

it("keeps the last day of an is between when its first day is changed", async () => {
  const user = userEvent.setup();
  const applied = change(january("between"));
  fireEvent.change(day("First day"), { target: { value: "2026-01-15" } });
  await user.click(screen.getByRole("button", { name: "Update" }));
  expect(applied.mock.calls).toEqual([
    [
      {
        type: "call",
        fn: "between",
        args: [
          createdAt,
          { type: "literal", value: "2026-01-15", as: "date" },
          { type: "literal", value: "2026-02-01", as: "date" },
        ],
      },
    ],
  ]);
});
