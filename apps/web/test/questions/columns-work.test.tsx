import type { TableMetadata } from "@novi/core";
import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckboxProps } from "../../src/ui/Checkbox.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { orders } from "./fixtures.tsx";
import { add, onOrders, shop } from "./shop.tsx";

/**
 * How much choosing the columns to show draws again on a wide table: the
 * column ticked or moved, however many others there are. Each row has one
 * box, which is what is counted.
 */

const drawn = vi.hoisted(() => ({ boxes: 0 }));

vi.mock("../../src/ui/Checkbox.tsx", async (importOriginal) => {
  const { Checkbox } = await importOriginal<typeof import("../../src/ui/Checkbox.tsx")>();
  return {
    Checkbox: (props: CheckboxProps) => {
      drawn.boxes += 1;
      return <Checkbox {...props} />;
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const MORE = 60;

/** Orders with many more columns, the last ones named "Extra 0" on. */
function wide(): TableMetadata {
  const last = orders.fields.at(-1);
  if (!last) throw new Error("Orders has fields.");
  const extra = Array.from({ length: MORE }, (_, n) => ({
    ...last,
    id: `0193a000-0000-7000-8000-00000001${String(n).padStart(4, "0")}`,
    name: `extra_${n}`,
    displayName: `Extra ${n}`,
    position: 1000 + n,
  }));
  return { ...orders, fields: [...orders.fields, ...extra] };
}

describe("the columns to show, on a wide table", () => {
  useBoxes(1200, 800);

  it("draw again only the one ticked, and only the ones moved", async () => {
    const api = shop();
    api.tables = api.tables.map((table) => (table.id === orders.id ? wide() : table));
    const { user } = await onOrders(api);
    const popover = await add(user, "Which columns to show");
    const box = within(popover).getByRole("checkbox", { name: "Extra 5" }) as HTMLInputElement;
    expect(drawn.boxes).toBeGreaterThanOrEqual(MORE);

    drawn.boxes = 0;
    const before = box.checked;
    await user.click(box);
    expect(box.checked).toBe(!before);
    expect(drawn.boxes).toBeGreaterThan(0);
    expect(drawn.boxes).toBeLessThanOrEqual(4);

    drawn.boxes = 0;
    await user.click(within(popover).getByRole("button", { name: "Move Extra 5 up" }));
    const names = within(popover)
      .getAllByRole("checkbox")
      .map((each) => each.closest("label")?.textContent);
    expect(names.indexOf("Extra 5")).toBe(names.indexOf("Extra 4") - 1);
    expect(drawn.boxes).toBeLessThanOrEqual(4);
    // The way it was moved is still under the keyboard.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move Extra 5 up" }));
  });
});
