import type { ResultSet } from "@novi/core";
import { builtinVisualizations, createVisualizationRegistry, type StoredSettings } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { rankedList } from "../../src/features/dev/rankedList.ts";
import {
  Visualization,
  VisualizationRegistryProvider,
} from "../../src/features/visualization/index.ts";
import { TooltipProvider } from "../../src/ui/index.ts";
import { useBoxes } from "./harness.tsx";

/**
 * What a drawing does not show is said beside it, and is part of its text
 * alternative in the same words: a chart's description holds it (Herceg
 * writes the issues into it), and every other drawing is described by the
 * notice itself.
 */

const registry = createVisualizationRegistry([...builtinVisualizations(), rankedList]);

function shown(result: ResultSet, type: string, settings: StoredSettings = {}) {
  return render(
    <VisualizationRegistryProvider registry={registry}>
      <TooltipProvider>
        <Visualization
          run={{ status: "done", result }}
          type={type}
          settings={settings}
          label="Sample"
          onDownload={() => {}}
        />
      </TooltipProvider>
    </VisualizationRegistryProvider>,
  );
}

/** The text an element's `aria-describedby` points to. */
function description(element: Element): string {
  return (element.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
}

describe("what a drawing does not show", () => {
  useBoxes();

  it("describes a tile", async () => {
    shown(fixtures.revenueByCategory(), "number");
    const note = await screen.findByRole("note");
    expect(note.textContent).toBe("Only the first of 5 rows is shown.");
    expect(description(screen.getByRole("figure"))).toContain(note.textContent);
  });

  it("describes a pivot's grid", async () => {
    shown(fixtures.averageByTeamAndRegion(), "pivot");
    const note = await screen.findByRole("note");
    expect(note.textContent).toContain("2 rows share a cell");
    const grid = await screen.findByRole("grid");
    await waitFor(() => expect(description(grid)).toContain(note.textContent));
  });

  it("describes a drawing that draws itself", async () => {
    const result = fixtures.makeResult(fixtures.revenueByCategory().columns, [
      ["Kitchen", 10],
      ["Books", null],
    ]);
    shown(result, rankedList.id);
    const note = await screen.findByRole("note");
    expect(note.textContent).toBe("1 row has no Sum of Total and is not shown.");
    expect(description(screen.getByRole("figure"))).toBe(note.textContent);
  });

  it("is in a chart's own description, which the notice does not repeat", async () => {
    const result = fixtures.makeResult(fixtures.revenueByMonth().columns.slice(0, 2), [
      [Date.UTC(2026, 0, 1), 10],
      [null, 12],
      [Date.UTC(2026, 2, 1), 7],
    ]);
    const { container } = shown(result, "line");
    const note = await screen.findByRole("note");
    await waitFor(() => expect(container.querySelector("[role=figure]")).not.toBeNull());
    const figure = container.querySelector("[role=figure]");
    if (figure === null) throw new Error("no chart");
    const own = description(figure);
    expect(own).toContain(note.textContent);
    expect(own.split(note.textContent ?? "").length).toBe(2);
  });

  it("is in a chart's own description where a setting is drawn otherwise than set", async () => {
    // Bars asked for on a logarithmic axis are drawn on a linear one.
    const { container } = shown(fixtures.revenueByCategory(), "bar", { yScale: "log" });
    const note = await screen.findByRole("note");
    expect(note.textContent).toBe(
      "Bars start at zero, which a logarithmic axis cannot show; the axis is linear.",
    );
    await waitFor(() => expect(container.querySelector("[role=figure]")).not.toBeNull());
    const figure = container.querySelector("[role=figure]");
    if (figure === null) throw new Error("no chart");
    expect(description(figure)).toContain(note.textContent);
  });
});

describe("the notices beside a drawing", () => {
  useBoxes();

  /** Counts by month, cut short: a row with no month, one past a set end, and two settings not used. */
  function fiveNotices() {
    const [jan, , mar, apr] = fixtures.periods({ year: 2026, month: 1 }, 4, "month");
    const result = fixtures.makeResult(
      [
        { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
        { name: "count", displayName: "Count", baseType: "integer", kind: "aggregation" },
      ],
      [
        [jan ?? null, 10],
        [null, 12],
        [mar ?? null, -3],
        [apr ?? null, 100],
      ],
      { truncated: true },
    );
    return shown(result, "line", { yScale: "log", yMax: 50, legend: "sideways" });
  }

  it("are one line: the first, by what changes the reading most, and a count of the rest", async () => {
    fiveNotices();
    const note = await screen.findByRole("note");
    expect(note.querySelector(".viz__notice")?.textContent).toBe("Showing the first 4 rows.");
    // The count is the line's one action, so nothing pushes it out of a small card.
    expect(
      within(note)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["4 more"]);
    await userEvent.click(within(note).getByRole("button", { name: "4 more" }));
    const all = await screen.findByRole("dialog", { name: "What the drawing does not show" });
    expect(within(all).getByRole("button", { name: "Download all rows" })).toBeTruthy();
    expect(
      within(all)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Showing the first 4 rows.Download all rows",
      "1 row has no Month and is not shown.",
      "1 row goes past the ends set for the axis and is cut off.",
      "A logarithmic axis cannot show values of zero or less; the axis is linear.",
      // Named by its label in the panel, with what is shown: no stored key or value.
      "Legend could not be used as saved; “None” is shown.",
    ]);
  });

  it("says no count where there is one notice", async () => {
    shown(fixtures.revenueByCategory(), "number");
    const note = await screen.findByRole("note");
    expect(within(note).queryByRole("button")).toBeNull();
  });

  it("opens the one notice where the line cuts it short, for a keyboard as for a pointer", async () => {
    // The line is narrower than its words, as on a card at its smallest.
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("viz__notice") ? 900 : 0;
    });
    shown(fixtures.revenueByCategory(), "number");
    const note = await screen.findByRole("note");
    const more = await within(note).findByRole("button", { name: "More" });
    more.focus();
    await userEvent.keyboard("{Enter}");
    const all = await screen.findByRole("dialog", { name: "What the drawing does not show" });
    expect(
      within(all)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Only the first of 5 rows is shown."]);
  });

  it("keeps a lone notice's action in the opened list where the line is cut short", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("viz__notice") ? 900 : 0;
    });
    const result = fixtures.makeResult(fixtures.revenueByCategory().columns, [["Kitchen", 10]], {
      truncated: true,
    });
    shown(result, "bar");
    const note = await screen.findByRole("note");
    // One button in the line, so nothing pushes it out: the action is in what it opens.
    await waitFor(() =>
      expect(
        within(note)
          .getAllByRole("button")
          .map((button) => button.textContent),
      ).toEqual(["More"]),
    );
    await userEvent.click(within(note).getByRole("button", { name: "More" }));
    const all = await screen.findByRole("dialog", { name: "What the drawing does not show" });
    expect(within(all).getByRole("button", { name: "Download all rows" })).toBeTruthy();
  });
});
