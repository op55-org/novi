import type { ResultSet } from "@novi/core";
import { builtinVisualizations, createVisualizationRegistry } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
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

function shown(result: ResultSet, type: string) {
  return render(
    <VisualizationRegistryProvider registry={registry}>
      <TooltipProvider>
        <Visualization run={{ status: "done", result }} type={type} settings={{}} label="Sample" />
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
});
