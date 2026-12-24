import type { ResultSet } from "@novi/core";
import type { StoredSettings } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Visualization, VisualizationSettings } from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/**
 * Names every plain object answers to by itself, and the one that sets an
 * object's prototype, given to a column, a series, and an axis: each is
 * drawn, said, and set in the panel as any other name is.
 */
const NAMES = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"] as const;

/** Three measures by team, the last called `name` on an axis of its own. */
const measures = (name: string): ResultSet =>
  fixtures.makeResult(
    [
      { name: "team", displayName: "Team", baseType: "string" },
      { name: "revenue", displayName: "Revenue", baseType: "float", kind: "aggregation" },
      { name: "orders", displayName: "Orders", baseType: "integer", kind: "aggregation" },
      { name, displayName: name, baseType: "float", kind: "aggregation" },
    ],
    [
      ["A", 700000, 420, 0.12],
      ["B", 900000, 380, 0.3],
    ],
  );

const ownAxis = (name: string): StoredSettings => ({
  seriesSettings: Object.fromEntries([
    ["orders", { axis: "right" }],
    [name, { axis: "own" }],
  ]),
});

const drawn = (result: ResultSet, type: string, settings: StoredSettings = {}) =>
  renderWithRegistry(
    <Visualization
      run={{ status: "done", result }}
      type={type}
      settings={settings}
      label="Sample"
    />,
  );

describe("on a chart too narrow for its axes", () => {
  useBoxes(100, 200);

  it.each(NAMES)("the axis %s is said by its name", async (name) => {
    drawn(measures(name), "line", ownAxis(name));
    await userEvent.setup().click(await screen.findByRole("button", { name: /more$/i }));
    const said = await screen.findByRole("dialog", { name: "What the drawing does not show" });
    expect(said.textContent).toContain(
      `The ${name} axis does not fit. Its values are still shown.`,
    );
  });
});

describe("with room", () => {
  useBoxes();

  it.each(NAMES)("a chart draws the measure and the axis %s", async (name) => {
    const { container } = drawn(measures(name), "line", ownAxis(name));
    await waitFor(() => expect(container.querySelector("svg")?.textContent).toContain(name));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(NAMES)("a table draws the column %s", async (name) => {
    drawn(measures(name), "table");
    const grid = await screen.findByRole("grid");
    await waitFor(() => expect(grid.textContent).toContain(name));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(NAMES)("the panel sets the series %s, and puts it back", async (name) => {
    const result = measures(name);
    function Panel() {
      const [settings, setSettings] = useState<StoredSettings>({});
      return (
        <>
          <VisualizationSettings
            result={result}
            type="line"
            settings={settings}
            onChange={(next) => setSettings(next)}
          />
          <output data-testid="stored">{JSON.stringify(settings)}</output>
        </>
      );
    }
    renderWithRegistry(<Panel />);
    const user = userEvent.setup();
    const stored = () => screen.getByTestId("stored").textContent ?? "";
    // The column of the same name has an entry too, in a list of its own.
    const list = within(await screen.findByRole("list", { name: "Colors and names" }));
    const opens = list.getByRole("button", { name });
    await user.click(opens);
    const entry = opens.closest("li");
    if (!(entry instanceof HTMLElement)) throw new Error("The series has no entry.");
    expect(entry.dataset.changed).toBeUndefined();
    const swatch = within(entry).getAllByRole("radio")[2];
    if (swatch === undefined) throw new Error("No color to choose.");
    await user.click(swatch);
    expect(stored()).toMatch(new RegExp(`"${name}":\\{"color":"#[0-9a-f]{6}"\\}`, "i"));
    expect(entry.dataset.changed).toBe("");
    await user.click(within(entry).getByRole("button", { name: /back to automatic/ }));
    expect(stored()).not.toContain(`"${name}":{`);
    expect(entry.dataset.changed).toBeUndefined();
  });
});
