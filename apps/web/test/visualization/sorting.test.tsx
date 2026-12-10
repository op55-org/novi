import { fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { sample } from "../../src/features/dev/visualizationSamples.ts";
import {
  type ColumnSort,
  type HeaderSort,
  Visualization,
} from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/** A sample drawn as `type`, with how its headers sort, and ways to read and press its headers. */
async function drawn(key: string, type: string, headerSort?: HeaderSort) {
  const result = sample(key)?.result();
  if (result === undefined) throw new Error(`No sample ${key}.`);
  const onRender = vi.fn();
  const drawing = (sort: HeaderSort | undefined) => (
    <Visualization
      run={{ status: "done", result }}
      type={type}
      settings={{}}
      label="Sample"
      headerSort={sort}
      onRender={onRender}
    />
  );
  const view = renderWithRegistry(drawing(headerSort));
  await waitFor(() => expect(onRender).toHaveBeenCalled());
  /** Draws it again with how the page now says its headers sort. */
  const resort = (sort: HeaderSort | undefined) => view.rerender(drawing(sort));
  const headers = () => [...view.container.querySelectorAll<HTMLElement>("[role=columnheader]")];
  const header = (name: string) => {
    const found = headers().find((element) => element.textContent?.startsWith(name));
    if (!found) throw new Error(`No header ${name}.`);
    return found;
  };
  /** The text of column `column` in the first `count` rows. */
  const column = (index: number, count = 3) =>
    [...view.container.querySelectorAll("[role=row]")]
      .slice(1, 1 + count)
      .map((row) => row.querySelectorAll("[role=gridcell]")[index]?.textContent);
  const grid = () => {
    const found = view.container.querySelector<HTMLElement>("[role=grid],[role=treegrid]");
    if (!found) throw new Error("No grid.");
    return found;
  };
  /** Each header's sort, by its title. */
  const arrows = () =>
    Object.fromEntries(
      headers().map((element) => [
        element.firstChild?.textContent ?? "",
        `${element.getAttribute("aria-sort") ?? ""} ${element.querySelector(".hg-sort")?.textContent ?? ""}`.trim(),
      ]),
    );
  return { header, column, grid, arrows, resort };
}

const press = (element: HTMLElement, options: { shiftKey?: boolean } = {}) => {
  const at = { button: 0, clientX: 10, clientY: 10, ...options };
  fireEvent.pointerDown(element, at);
  fireEvent.pointerUp(element, at);
  fireEvent.click(element, at);
};

/** Moves the grid's focus to the header row, as the keyboard does, onto column `index`. */
const focusHeader = (grid: HTMLElement, index: number) => {
  grid.focus();
  fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
  fireEvent.keyDown(grid, { key: "ArrowUp" });
  for (let k = 0; k < index; k++) fireEvent.keyDown(grid, { key: "ArrowRight" });
};

const numbers = (texts: (string | null | undefined)[]) =>
  texts.map((text) => Number((text ?? "").replace(/,/g, "")));

describe("sorting a table from its headers", () => {
  useBoxes();

  it("shows the order the rows arrived in on the headers", async () => {
    const { header } = await drawn("orders", "table", {
      sorted: [{ column: "total", direction: "desc" }],
    });
    expect(header("Total").getAttribute("aria-sort")).toBe("descending");
  });

  it("hands a header click to the page when the page sorts, leaving the rows as they are", async () => {
    const onSort = vi.fn<(sorted: ColumnSort[]) => void>();
    const { header, column } = await drawn("orders", "table", { sorted: [], onSort });
    const before = column(0);
    press(header("Total"));
    expect(onSort).toHaveBeenCalledWith([{ column: "total", direction: "asc" }]);
    expect(column(0)).toEqual(before);
    expect(header("Total").getAttribute("aria-sort")).not.toBe("ascending");
  });

  it("asks for descending, then no sort, as the table's own headers go", async () => {
    const onSort = vi.fn<(sorted: ColumnSort[]) => void>();
    const desc = await drawn("orders", "table", {
      sorted: [{ column: "total", direction: "asc" }],
      onSort,
    });
    press(desc.header("Total"));
    expect(onSort).toHaveBeenLastCalledWith([{ column: "total", direction: "desc" }]);
  });

  it("asks for no sort after descending", async () => {
    const onSort = vi.fn<(sorted: ColumnSort[]) => void>();
    const { header } = await drawn("orders", "table", {
      sorted: [{ column: "total", direction: "desc" }],
      onSort,
    });
    press(header("Total"));
    expect(onSort).toHaveBeenLastCalledWith([]);
  });

  it("changes no arrow and no row on a click while the page's answer is pending", async () => {
    // What a page gives while its answer is out of date: its order, and clicks that do nothing.
    const { header, column, arrows } = await drawn("orders", "table", {
      sorted: [{ column: "total", direction: "desc" }],
      onSort: () => {},
    });
    const rows = column(0, 6);
    const before = arrows();
    press(header("Total"));
    press(header("Status"), { shiftKey: true });
    await new Promise((done) => setTimeout(done, 50));
    expect(arrows()).toMatchObject(before);
    expect(header("Total").getAttribute("aria-sort")).toBe("descending");
    expect(column(0, 6)).toEqual(rows);
  });

  it("adds a key with Shift, when the page sorts", async () => {
    const onSort = vi.fn<(sorted: ColumnSort[]) => void>();
    const { header } = await drawn("orders", "table", {
      sorted: [{ column: "status", direction: "asc" }],
      onSort,
    });
    press(header("Total"), { shiftKey: true });
    expect(onSort).toHaveBeenLastCalledWith([
      { column: "status", direction: "asc" },
      { column: "total", direction: "asc" },
    ]);
    press(header("Total"));
    expect(onSort).toHaveBeenLastCalledWith([{ column: "total", direction: "asc" }]);
  });

  it("asks the page from the keyboard as from the pointer", async () => {
    const onSort = vi.fn<(sorted: ColumnSort[]) => void>();
    const { header, grid } = await drawn("orders", "table", { sorted: [], onSort });
    const index = Number(header("Total").getAttribute("aria-colindex")) - 1;
    focusHeader(grid(), index);
    fireEvent.keyDown(grid(), { key: "Enter" });
    expect(onSort).toHaveBeenLastCalledWith([{ column: "total", direction: "asc" }]);
    fireEvent.keyDown(grid(), { key: " ", shiftKey: true });
    expect(onSort).toHaveBeenLastCalledWith([{ column: "total", direction: "asc" }]);
    expect(header("Total").getAttribute("aria-sort")).not.toBe("ascending");
  });

  it("sorts the rows on screen itself when the page does not", async () => {
    const { header, column } = await drawn("orders", "table", { sorted: [] });
    const index = Number(header("Total").getAttribute("aria-colindex")) - 1;
    press(header("Total"));
    await waitFor(() => expect(header("Total").getAttribute("aria-sort")).toBe("ascending"));
    const ascending = numbers(column(index, 6));
    expect(ascending).toEqual([...ascending].sort((a, b) => a - b));
    press(header("Total"));
    await waitFor(() => expect(header("Total").getAttribute("aria-sort")).toBe("descending"));
    const descending = numbers(column(index, 6));
    expect(descending).toEqual([...descending].sort((a, b) => b - a));
    // Not sorted by it: the rows as they arrived.
    press(header("Total"));
    await waitFor(() => expect(header("Total").hasAttribute("aria-sort")).toBe(false));
  });

  it("keeps a person's own sort while the page says the same, and shows the page's when it changes", async () => {
    const { header, column, resort } = await drawn("orders", "table", { sorted: [] });
    const index = Number(header("Total").getAttribute("aria-colindex")) - 1;
    const arrived = column(index, 6);
    press(header("Total"));
    await waitFor(() => expect(header("Total").getAttribute("aria-sort")).toBe("ascending"));
    const sorted = column(index, 6);
    expect(sorted).not.toEqual(arrived);

    resort({ sorted: [] });
    await new Promise((done) => setTimeout(done, 50));
    expect(header("Total").getAttribute("aria-sort")).toBe("ascending");
    expect(column(index, 6)).toEqual(sorted);

    // The page's order: the rows as they arrived, under its arrows.
    resort({ sorted: [{ column: "status", direction: "desc" }] });
    await waitFor(() => expect(header("Status").getAttribute("aria-sort")).toBe("descending"));
    expect(header("Total").hasAttribute("aria-sort")).toBe(false);
    expect(column(index, 6)).toEqual(arrived);
  });

  it("adds a key with Shift to the rows it sorts itself, and the keyboard does the same", async () => {
    const { header, column, grid, arrows } = await drawn("orders", "table");
    const status = Number(header("Status").getAttribute("aria-colindex")) - 1;
    const total = Number(header("Total").getAttribute("aria-colindex")) - 1;
    press(header("Status"));
    focusHeader(grid(), total);
    fireEvent.keyDown(grid(), { key: "Enter", shiftKey: true });
    await waitFor(() => expect(arrows()).toMatchObject({ Status: "ascending ▲1", Total: "▲2" }));
    // By status, then within a status by total.
    const statuses = column(status, 40);
    const totals = numbers(column(total, 40));
    expect(statuses).toEqual([...statuses].sort());
    for (let row = 1; row < statuses.length; row++) {
      if (statuses[row] === statuses[row - 1]) {
        expect(totals[row]).toBeGreaterThanOrEqual(totals[row - 1] ?? 0);
      }
    }
  });
});

describe("sorting a pivot from its headers", () => {
  useBoxes();

  it("sorts its rows by the column clicked", async () => {
    const { header, column } = await drawn("category-status", "pivot");
    const before = column(0, 5);
    const count = header("Count");
    const index = Number(count.getAttribute("aria-colindex")) - 1;
    press(count);
    await waitFor(() => expect(count.getAttribute("aria-sort")).toBe("ascending"));
    const ascending = numbers(column(index, 5));
    expect(ascending).toEqual([...ascending].sort((a, b) => a - b));
    expect(column(0, 5)).not.toEqual(before);
    // Only the column clicked is sorted by.
    const sorted = [...document.querySelectorAll("[role=columnheader]")].filter(
      (element) =>
        element.hasAttribute("aria-sort") || element.querySelector(".hg-sort")?.textContent,
    );
    expect(sorted).toEqual([count]);
  });
});
