import { NUMBER_WIDTH_MOST } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Visualization } from "../../src/features/visualization/index.ts";
import { renderWithRegistry, titleGoesWithTheWords, useBoxes } from "./harness.tsx";

/**
 * A number column's first width fits its widest number and its heading,
 * up to a most: past it the number is cut, and its cell's title holds it
 * whole as the pointer comes over it.
 */
describe("a table's number columns", () => {
  useBoxes();

  const result = fixtures.makeResult(
    [
      {
        name: "exact",
        displayName: "Exact",
        baseType: "integer",
        encoding: "string",
        role: "measure",
      },
      {
        name: "huge",
        displayName: "Huge",
        baseType: "decimal",
        encoding: "string",
        role: "measure",
      },
    ],
    [
      ["9007199254740993", "123456789012345678901234567890123456.5"],
      ["9007199254740994", "1"],
    ],
  );

  /** A heading's width as the grid lays it out, by its title. */
  const widthOf = (title: string): number => {
    const heading = [...document.querySelectorAll<HTMLElement>("[role=columnheader]")].find(
      (each) => each.querySelector(".hg-title")?.textContent === title,
    );
    if (heading === undefined) throw new Error(`No heading ${title}.`);
    return Number.parseFloat(heading.style.width);
  };

  /** The cell of the grid whose text is `text`. */
  const cellOf = (text: string): HTMLElement => {
    const cell = [...document.querySelectorAll<HTMLElement>("[role=gridcell]")].find(
      (each) => each.textContent === text,
    );
    if (cell === undefined) throw new Error(`No cell ${text}.`);
    return cell;
  };

  /** Lays a cell out as the browser would: its text `needs` pixels in a box of `has`. */
  const laidOut = (cell: HTMLElement, needs: number, has: number) => {
    Object.defineProperty(cell, "scrollWidth", { configurable: true, value: needs });
    Object.defineProperty(cell, "clientWidth", { configurable: true, value: has });
  };

  it("gives two neighbours past 2^53 room to show, and cuts a number past the most, titled whole", async () => {
    renderWithRegistry(
      <Visualization run={{ status: "done", result }} type="table" settings={{}} label="Exact" />,
    );
    await screen.findByRole("grid");
    await waitFor(() => expect(widthOf("Exact")).toBeGreaterThanOrEqual(150));
    expect(widthOf("Huge")).toBe(NUMBER_WIDTH_MOST);

    const whole = "123,456,789,012,345,678,901,234,567,890,123,456.5";
    const cut = cellOf(whole);
    laidOut(cut, 330, NUMBER_WIDTH_MOST - 16);
    fireEvent.pointerOver(cut);
    expect(cut.title).toBe(whole);
    // A number that fits has no title, though the cell held a cut one before.
    const fits = cellOf("9,007,199,254,740,993");
    fits.title = "stale";
    laidOut(fits, 140, 150);
    fireEvent.pointerOver(fits);
    expect(fits.hasAttribute("title")).toBe(false);
  });

  it("takes a cell's title away as its words change under a pointer that stays", async () => {
    renderWithRegistry(
      <Visualization run={{ status: "done", result }} type="table" settings={{}} label="Exact" />,
    );
    await screen.findByRole("grid");
    const cell = await waitFor(() => cellOf("123,456,789,012,345,678,901,234,567,890,123,456.5"));
    laidOut(cell, 330, 100);
    await titleGoesWithTheWords(cell);
  });

  it("keeps a width the table's settings saved", async () => {
    renderWithRegistry(
      <Visualization
        run={{ status: "done", result }}
        type="table"
        settings={{ widths: { exact: 96 } }}
        label="Exact"
      />,
    );
    await screen.findByRole("grid");
    await waitFor(() => expect(widthOf("Exact")).toBe(96));
  });
});
