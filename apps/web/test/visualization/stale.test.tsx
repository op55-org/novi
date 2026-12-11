import type { ResultSet } from "@novi/core";
import type { StoredSettings } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Visualization, VisualizationSettings } from "../../src/features/visualization/index.ts";
import { keepOwnedWithColumns } from "../../src/features/visualization/settings/owned.ts";
import { registry, renderWithRegistry, useBoxes } from "./harness.tsx";

/**
 * A visualization is never drawn as something it was not saved as: where a
 * column it was saved with is gone it says which, offering to choose again
 * where the page can; what it draws otherwise than set is said beside the
 * drawing; and a title written for a column stays with that column.
 */

function shown(result: ResultSet, type: string, settings: StoredSettings, edit?: () => void) {
  return renderWithRegistry(
    <Visualization
      run={{ status: "done", result }}
      type={type}
      settings={settings}
      label="Sample"
      onEditSettings={edit}
    />,
  );
}

describe("a visualization saved with a column that is gone", () => {
  useBoxes();
  const saved = { y: ["sum_total"], yTitle: "Revenue" };

  it("says which, by the name it was saved under, draws nothing in its place, and offers to choose again", async () => {
    const edit = vi.fn();
    const { container } = shown(fixtures.ordersByStatus(), "bar", saved, edit);
    const line = await screen.findByText("Y axis: “Revenue” is no longer in the results.");
    expect(line).toBeTruthy();
    expect(container.querySelector("[role=figure]")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose again" }));
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it("is named in the settings panel as beside the drawing", async () => {
    renderWithRegistry(
      <VisualizationSettings
        result={fixtures.ordersByStatus()}
        type="bar"
        settings={saved}
        onChange={() => {}}
      />,
    );
    const note = await screen.findByRole("note");
    expect(within(note).getByRole("listitem").textContent).toBe(
      "Y axis: “Revenue” is no longer in the results.",
    );
    expect(note.textContent).not.toContain("sum_total");
  });

  it("says which where the page cannot edit, with nothing to press", async () => {
    shown(fixtures.ordersByStatus(), "bar", saved);
    await screen.findByText("Y axis: “Revenue” is no longer in the results.");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("takes no title of the column gone to the one chosen again", async () => {
    const result = fixtures.ordersByStatus();
    let kept: StoredSettings = saved;
    function Page() {
      const [settings, setSettings] = useState<StoredSettings>(saved);
      kept = settings;
      return (
        <>
          <Visualization run={{ status: "done", result }} type="bar" settings={settings} />
          <VisualizationSettings
            result={result}
            type="bar"
            settings={settings}
            onChange={setSettings}
          />
        </>
      );
    }
    const { unmount } = renderWithRegistry(<Page />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("combobox", { name: "Add a column to Y axis" }));
    await user.click(await screen.findByRole("option", { name: "Count" }));
    await waitFor(() => expect(kept).toEqual({ y: ["count"] }));
    unmount();

    // Saved, and read again: the bars of counts, under no title of revenue.
    const { container } = shown(result, "bar", kept);
    await waitFor(() => expect(container.querySelector("[role=figure] svg")).not.toBeNull());
    expect(container.textContent).toContain("Count");
    expect(container.textContent).not.toContain("Revenue");
  });
});

describe("what a visualization draws otherwise than set", () => {
  useBoxes();

  it("is said beside the drawing", async () => {
    const { container } = shown(fixtures.revenueByCategory(), "bar", { yScale: "log" });
    await waitFor(() => expect(container.querySelector("[role=figure]")).not.toBeNull());
    const note = within(container).getByRole("note");
    expect(note.textContent).toContain(
      "Bars start at zero, which a logarithmic axis cannot show; the axis is linear.",
    );
  });
});

describe("a title written for a column", () => {
  const panelOf = async (type: string) => (await registry.load(type)).panel;
  const resolvedOf = async (type: string, result: ResultSet, stored: StoredSettings) =>
    (await registry.load(type)).resolve(
      result.columns,
      (await import("@novi/viz")).resultStats(result),
      stored,
    ).settings;

  it("goes when another column is chosen", async () => {
    const result = fixtures.revenueByMonth();
    const before = { y: ["sum_total"], yTitle: "Revenue" };
    const after = keepOwnedWithColumns(
      await panelOf("bar"),
      before,
      { ...before, y: ["count"] },
      ["y"],
      await resolvedOf("bar", result, before),
    );
    expect(after).toEqual({ y: ["count"] });
  });

  it("stays when the same column is chosen again", async () => {
    const result = fixtures.revenueByMonth();
    const before = { y: ["sum_total"], yTitle: "Revenue" };
    const after = keepOwnedWithColumns(
      await panelOf("bar"),
      before,
      before,
      ["y"],
      await resolvedOf("bar", result, before),
    );
    expect(after).toEqual(before);
  });

  it("keeps the column it was written for chosen when that was automatic", async () => {
    const result = fixtures.revenueByMonth();
    const after = keepOwnedWithColumns(
      await panelOf("bar"),
      {},
      { yTitle: "Revenue" },
      ["yTitle"],
      await resolvedOf("bar", result, {}),
    );
    expect(after).toEqual({ yTitle: "Revenue", y: ["sum_total", "count", "avg_total"] });
  });

  it("keeps a number's column for its label", async () => {
    const result = fixtures.totalRevenue();
    const after = keepOwnedWithColumns(
      await panelOf("number"),
      {},
      { label: "Revenue" },
      ["label"],
      await resolvedOf("number", result, {}),
    );
    expect(after).toEqual({ label: "Revenue", value: "sum_total" });
  });
});
