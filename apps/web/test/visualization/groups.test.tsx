import type { ResultSet } from "@novi/core";
import type { StoredSettings } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Visualization, VisualizationSettings } from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/**
 * A table grouped by a person's "Group rows by": each group's row says its
 * value, how many rows it holds, and their totals where the totals row is
 * on. Groups open and close by pointer and keyboard, and what is open
 * stays open through a new answer where the group is still there, and
 * through settings that keep the grouping.
 */
describe("a table's groups", () => {
  useBoxes();

  const answer = (rows: (string | number)[][]): ResultSet =>
    fixtures.makeResult(
      [
        { name: "region", displayName: "Region", baseType: "string" },
        { name: "team", displayName: "Team", baseType: "string" },
        {
          name: "count",
          displayName: "Count",
          baseType: "integer",
          kind: "aggregation",
          additive: true,
        },
      ],
      rows,
    );
  const first = answer([
    ["North", "A", 3],
    ["North", "B", 4],
    ["South", "C", 5],
  ]);

  const table = (
    result: ResultSet,
    settings: Record<string, unknown> = {},
    onClick?: (event: unknown) => void,
  ) => (
    <Visualization
      run={{ status: "done", result }}
      type="table"
      settings={{ groupBy: ["region"], totals: true, ...settings }}
      label="Teams"
      {...(onClick ? { onClick } : {})}
    />
  );

  /** The rows of groups, by the text of their first cell. */
  const groups = (grid: HTMLElement) =>
    new Map(
      [...grid.querySelectorAll<HTMLElement>("[role=row][aria-expanded]")].map((row) => [
        row.querySelector("[role=gridcell]")?.textContent ?? "",
        row,
      ]),
    );
  const group = (grid: HTMLElement, name: string) => {
    const found = [...groups(grid)].find(([text]) => text.includes(name))?.[1];
    if (found === undefined) throw new Error(`No group ${name}.`);
    return found;
  };
  /** The texts of a row's cells, in the order of their columns. */
  const texts = (row: HTMLElement) =>
    [...row.querySelectorAll("[role=gridcell]")]
      .sort(
        (a, b) => Number(a.getAttribute("aria-colindex")) - Number(b.getAttribute("aria-colindex")),
      )
      .map((cell) => cell.textContent);
  const teams = (grid: HTMLElement) =>
    [...grid.querySelectorAll<HTMLElement>("[role=row]:not([aria-expanded])")]
      .map((row) => texts(row)[1])
      .filter((text) => text !== undefined && /^[A-Z]$/.test(text))
      .sort();

  it("says each group's value, how many rows it holds, and their totals", async () => {
    renderWithRegistry(table(first));
    const grid = await screen.findByRole("treegrid");
    await waitFor(() => expect(groups(grid).size).toBe(2));
    expect(texts(group(grid, "North"))).toEqual(["North (2)", "", "7"]);
    expect(texts(group(grid, "South"))).toEqual(["South (1)", "", "5"]);
    expect(group(grid, "North").getAttribute("aria-expanded")).toBe("false");
    expect(teams(grid)).toEqual([]);
  });

  it("gives a group's row no checkbox, says how many of its rows are selected, and copies them", async () => {
    const view = renderWithRegistry(table(first));
    const grid = await screen.findByRole("treegrid");
    const north = await waitFor(() => group(grid, "North"));
    // Selecting rows only copies them: nothing to check on a group's row.
    expect(grid.querySelector(".hg-check, [role=checkbox]")).toBeNull();
    const described = () => group(grid, "North").getAttribute("aria-description");
    expect(described()).toBe("None of its rows selected");
    // A click on the group's row selects its rows.
    const cell = north.querySelector<HTMLElement>("[role=gridcell]");
    if (cell === null) throw new Error("No cell on the group's row.");
    const at = { button: 0, clientX: 10, clientY: 10 };
    fireEvent.pointerDown(cell, at);
    fireEvent.pointerUp(cell, at);
    fireEvent.click(cell, at);
    await waitFor(() => expect(described()).toBe("All of its rows selected"));
    // The keyboard's copy writes every one of them, not the group's row alone.
    cell.focus();
    const copy = new Event("copy", { bubbles: true, cancelable: true });
    const written = vi.fn();
    Object.defineProperty(copy, "clipboardData", { value: { setData: written } });
    cell.dispatchEvent(copy);
    expect(written.mock.calls).toEqual([["text/plain", "North\tA\t3\r\nNorth\tB\t4"]]);
    view.unmount();
  });

  it("opens and closes a group by its toggle and by Enter", async () => {
    renderWithRegistry(table(first));
    const grid = await screen.findByRole("treegrid");
    await waitFor(() => expect(groups(grid).size).toBe(2));

    const toggle = group(grid, "North").querySelector(".hg-toggle");
    if (toggle === null) throw new Error("The group has no toggle.");
    fireEvent.pointerDown(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(group(grid, "North").getAttribute("aria-expanded")).toBe("true"));
    expect(teams(grid)).toEqual(["A", "B"]);

    const south = group(grid, "South").querySelector<HTMLElement>("[role=gridcell]");
    if (south === null) throw new Error("The group has no cell.");
    fireEvent.click(south);
    fireEvent.keyDown(south, { key: "Enter" });
    await waitFor(() => expect(group(grid, "South").getAttribute("aria-expanded")).toBe("true"));
    expect(teams(grid)).toEqual(["A", "B", "C"]);
    fireEvent.keyDown(group(grid, "South").querySelector("[role=gridcell]") ?? south, {
      key: "Enter",
    });
    await waitFor(() => expect(group(grid, "South").getAttribute("aria-expanded")).toBe("false"));
    expect(teams(grid)).toEqual(["A", "B"]);
  });

  it("keeps open what was open through a new answer and settings that keep the grouping", async () => {
    const { rerender } = renderWithRegistry(table(first));
    // A new answer is a new grid: each look finds the one shown.
    const grid = () => screen.getByRole("treegrid");
    await waitFor(() => expect(groups(grid()).size).toBe(2));
    const toggle = group(grid(), "North").querySelector(".hg-toggle");
    if (toggle === null) throw new Error("The group has no toggle.");
    fireEvent.click(toggle);
    await waitFor(() => expect(group(grid(), "North").getAttribute("aria-expanded")).toBe("true"));

    // The answer again, with a row more: North stays open, East comes closed.
    rerender(
      table(
        answer([
          ["North", "A", 3],
          ["North", "B", 4],
          ["North", "D", 6],
          ["South", "C", 5],
          ["East", "E", 1],
        ]),
      ),
    );
    await waitFor(() => expect(groups(grid()).size).toBe(3));
    expect(group(grid(), "North").getAttribute("aria-expanded")).toBe("true");
    expect(texts(group(grid(), "North"))).toEqual(["North (3)", "", "13"]);
    expect(group(grid(), "East").getAttribute("aria-expanded")).toBe("false");
    expect(teams(grid())).toEqual(["A", "B", "D"]);

    // Totals off and on again regroup the rows; what was open stays open.
    rerender(table(first, { totals: false }));
    await waitFor(() => expect(groups(grid()).size).toBe(2));
    expect(group(grid(), "North").getAttribute("aria-expanded")).toBe("true");
    rerender(table(first, { totals: true }));
    await waitFor(() => expect(texts(group(grid(), "North"))).toEqual(["North (2)", "", "7"]));
    expect(group(grid(), "North").getAttribute("aria-expanded")).toBe("true");

    // Grouped by nothing, the rows are the table's own, in a grid.
    rerender(table(first, { groupBy: [] }));
    const plain = await screen.findByRole("grid");
    expect(groups(plain).size).toBe(0);
  });

  it("reopens nested groups and forgets a key the next answer lacks", async () => {
    const nested = (result: ResultSet) => table(result, { groupBy: ["region", "team"] });
    const { rerender } = renderWithRegistry(nested(first));
    const grid = () => screen.getByRole("treegrid");
    const toggle = async (name: string) => {
      const row = await waitFor(() => group(grid(), name));
      const button = row.querySelector(".hg-toggle");
      if (button === null) throw new Error("The group has no toggle.");
      fireEvent.click(button);
    };
    await toggle("North");
    await toggle("A (");
    await toggle("B (");
    // Close and reopen the parent last. Its children still have their own expansion.
    await toggle("North");
    await toggle("North");
    await waitFor(() => expect(teams(grid())).toEqual(["A", "B"]));
    rerender(nested(answer([["North", "B", 4]])));
    await waitFor(() => expect(teams(grid())).toEqual(["B"]));
    rerender(nested(first));
    await waitFor(() => expect(group(grid(), "A (").getAttribute("aria-expanded")).toBe("false"));
    expect(teams(grid())).toEqual(["B"]);
  });

  it("stands for its group's value when a group's row is clicked", async () => {
    const onClick = vi.fn();
    renderWithRegistry(table(first, {}, onClick));
    const grid = await screen.findByRole("treegrid");
    await waitFor(() => expect(groups(grid).size).toBe(2));
    const cell = group(grid, "South").querySelectorAll<HTMLElement>("[role=gridcell]")[1];
    if (cell === undefined) throw new Error("The group has no second cell.");
    fireEvent.click(cell);
    await waitFor(() => expect(onClick).toHaveBeenCalled());
    expect(onClick.mock.calls[0]?.[0]).toMatchObject({
      values: [{ column: "region", value: "South" }],
    });
  });

  it("is set in the table's settings from the columns that may group, and groups the table", async () => {
    const result = fixtures.rawOrders(60);
    function Table() {
      const [settings, setSettings] = useState<StoredSettings>({});
      return (
        <>
          <VisualizationSettings
            result={result}
            type="table"
            settings={settings}
            onChange={(next) => setSettings(next)}
          />
          <Visualization
            run={{ status: "done", result }}
            type="table"
            settings={settings}
            label="Orders"
          />
        </>
      );
    }
    renderWithRegistry(<Table />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Columns" }));
    const section = await screen.findByRole("group", { name: /^Group rows by/ });
    await user.click(
      within(section).getByRole("combobox", { name: /^Add a column to Group rows by/ }),
    );
    const offered = (await screen.findAllByRole("option")).map((option) => option.textContent);
    // A time that is no bucket is shown finer than it groups: not offered.
    expect(offered).toContain("Status");
    expect(offered).not.toContain("Created at");
    await user.click(screen.getByRole("option", { name: "Status" }));
    const grid = await screen.findByRole("treegrid", { name: "Orders" });
    await waitFor(() => expect(groups(grid).size).toBeGreaterThan(1));
    expect([...groups(grid).keys()].every((text) => /^\w+ \(\d+\)$/.test(text))).toBe(true);
  });
});
