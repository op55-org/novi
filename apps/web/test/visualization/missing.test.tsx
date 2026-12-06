import * as fixtures from "@novi/viz/fixtures";
import { waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Visualization,
  type VisualizationClickEvent,
} from "../../src/features/visualization/index.ts";
import { en } from "../../src/i18n/en.ts";
import { setLocale } from "../../src/i18n/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/** `category, total`: Kitchen 100, no category 250, Books 50. */
const knownCase = () =>
  fixtures.makeResult(
    [
      { name: "category", displayName: "Category", baseType: "string" },
      {
        name: "total",
        displayName: "Total",
        baseType: "float",
        kind: "aggregation",
        additive: true,
      },
    ],
    [
      ["Kitchen", 100],
      [null, 250],
      ["Books", 50],
    ],
  );

async function drawn(result: ReturnType<typeof knownCase>, type: string) {
  const onClick = vi.fn<(event: VisualizationClickEvent) => void>();
  const onRender = vi.fn();
  const view = renderWithRegistry(
    <Visualization
      run={{ status: "done", result }}
      type={type}
      settings={{}}
      label="Sample"
      onClick={onClick}
      onRender={onRender}
    />,
  );
  await waitFor(() => expect(onRender).toHaveBeenCalled());
  return { container: view.container, clicks: () => onClick.mock.calls.map(([event]) => event) };
}

describe("rows with missing values", () => {
  useBoxes();
  afterEach(() => setLocale("en", en));

  it("draw a bar for the empty group, last, and a click on it reports no value", async () => {
    const { container, clicks } = await drawn(knownCase(), "bar");
    const figure = container.querySelector<HTMLElement>("[role=figure]");
    if (figure === null) throw new Error("No chart was drawn.");
    figure.focus();
    await userEvent.setup().keyboard("{ArrowRight}{ArrowRight}{ArrowRight}{Enter}");
    expect(clicks().map((click) => click.values)).toEqual([
      [
        { column: "category", value: null },
        { column: "total", value: 250 },
      ],
    ]);
  });

  it("left out of a drawing are said under it", async () => {
    const result = fixtures.revenueByMonth();
    const times = result.data[0];
    if (Array.isArray(times)) {
      times[3] = null;
      times[7] = null;
    }
    const { container } = await drawn(result, "line");
    const note = within(container).getByRole("note");
    expect(note.textContent).toBe("2 rows have no Created at: Month and are not shown.");
  });

  it("are named in the app's language", async () => {
    setLocale("de", {
      ...en,
      "(empty)": "(leer)",
      "{count} rows have no {column} and are not shown.": {
        one: "{count} Zeile ohne {column} wird nicht gezeigt.",
        other: "{count} Zeilen ohne {column} werden nicht gezeigt.",
      },
    });
    const { container } = await drawn(knownCase(), "pie");
    expect(container.textContent).toContain("(leer)");
  });
});
