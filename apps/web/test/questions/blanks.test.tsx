import { call, col, lit } from "@novi/core";
import { markBlanks } from "@novi/query";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nameField, ordersQuery, renderSentence, stubFieldValues } from "./fixtures.tsx";

/**
 * Text typed as a filter's value is kept exactly, blanks too; only numbers
 * and search words are trimmed. A value that begins or ends with a blank
 * shows it with a mark, in the chip and in the sentence.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const customers = () => ({
  ...ordersQuery(),
  source: { type: "table" as const, schema: null, table: "customers" },
});

async function typedValues() {
  const asked = stubFieldValues({
    [nameField.id]: {
      values: [{ value: "ACME" }],
      truncated: true,
      timedOut: false,
      someFailed: false,
    },
  });
  const view = renderSentence(customers());
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Add a filter" }));
  const popover = await screen.findByRole("dialog", { name: "Filter" });
  await user.click(within(popover).getByRole("option", { name: "Name" }));
  const input = within(popover).getByRole("combobox", { name: "Type a value, then Enter" });
  return { asked, view, user, popover, input };
}

describe("blanks in a typed value", () => {
  it("are kept as typed, shown with a mark, and left out of the search", async () => {
    const { asked, view, user, popover, input } = await typedValues();
    await user.type(input, "  ACME  ");
    await within(popover).findByRole("option", { name: "ACME" });
    expect(asked.some((url) => url.includes("search=ACME&") || url.endsWith("search=ACME"))).toBe(
      true,
    );
    await user.keyboard("{Enter}");
    expect(within(popover).getByText("␣␣ACME␣␣")).toBeDefined();
    // A value of blanks alone can be typed too.
    await user.type(input, "   {Enter}");
    expect(within(popover).getByText("␣␣␣")).toBeDefined();
    await user.click(within(popover).getByRole("button", { name: "Add filter" }));

    await screen.findByRole("button", { name: 'Filter: Name is "␣␣ACME␣␣" or "␣␣␣"' });
    expect(view.query().stages[0]?.filters).toEqual([
      call("in", [col("name"), lit("  ACME  "), lit("   ")]),
    ]);
  });

  it("are marked only at either end", () => {
    expect(markBlanks(" New York ")).toBe("␣New York␣");
    expect(markBlanks("New York")).toBe("New York");
    expect(markBlanks("\t")).toBe("␣");
    expect(markBlanks("")).toBe("");
  });
});
