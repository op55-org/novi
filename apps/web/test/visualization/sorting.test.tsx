import { fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { sample } from "../../src/features/dev/visualizationSamples.ts";
import {
  type ColumnSort,
  type HeaderSort,
  Visualization,
} from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/** A table of a sample, with how its headers sort. */
async function table(headerSort: HeaderSort | undefined) {
  const result = sample("orders")?.result();
  if (result === undefined) throw new Error("No sample orders.");
  const onRender = vi.fn();
  const view = renderWithRegistry(
    <Visualization
      run={{ status: "done", result }}
      type="table"
      settings={{}}
      label="Orders"
      headerSort={headerSort}
      onRender={onRender}
    />,
  );
  await waitFor(() => expect(onRender).toHaveBeenCalled());
  const header = (name: string) => {
    const found = [...view.container.querySelectorAll("[role=columnheader]")].find((element) =>
      element.textContent?.startsWith(name),
    );
    if (!found) throw new Error(`No header ${name}.`);
    return found as HTMLElement;
  };
  const firstColumn = (column: number) =>
    [...view.container.querySelectorAll("[role=row]")]
      .slice(1, 4)
      .map((row) => row.querySelectorAll("[role=gridcell]")[column]?.textContent);
  return { header, firstColumn };
}

const press = (element: HTMLElement) => {
  fireEvent.pointerDown(element, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.pointerUp(element, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.click(element, { button: 0, clientX: 10, clientY: 10 });
};

describe("sorting a table from its headers", () => {
  useBoxes();

  it("shows the order the rows arrived in on the headers", async () => {
    const { header } = await table({ sorted: [{ column: "total", direction: "desc" }] });
    expect(header("Total").getAttribute("aria-sort")).toBe("descending");
  });

  it("hands a header click to the page when the page sorts, leaving the rows as they are", async () => {
    const onSort = vi.fn<(sorted: ColumnSort[]) => void>();
    const { header, firstColumn } = await table({ sorted: [], onSort });
    const before = firstColumn(0);
    press(header("Total"));
    expect(onSort).toHaveBeenCalledWith([{ column: "total", direction: "asc" }]);
    expect(firstColumn(0)).toEqual(before);
    expect(header("Total").getAttribute("aria-sort")).not.toBe("ascending");
  });

  it("asks for descending, then no sort, as the table's own headers go", async () => {
    const onSort = vi.fn<(sorted: ColumnSort[]) => void>();
    const { header } = await table({ sorted: [{ column: "total", direction: "asc" }], onSort });
    press(header("Total"));
    expect(onSort).toHaveBeenLastCalledWith([{ column: "total", direction: "desc" }]);
  });

  it("sorts the rows on screen itself when the page does not", async () => {
    const { header } = await table({ sorted: [] });
    press(header("Total"));
    await waitFor(() => expect(header("Total").getAttribute("aria-sort")).toBe("ascending"));
  });
});
