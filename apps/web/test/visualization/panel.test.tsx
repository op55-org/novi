import type { ResultSet } from "@novi/core";
import { orderedSections, type StoredSettings, sectionPurpose } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { VisualizationSettings } from "../../src/features/visualization/index.ts";
import { VizResourcesContext } from "../../src/features/visualization/registry.tsx";
import { registry, renderWithRegistry, useBoxes } from "./harness.tsx";

/**
 * The settings panel puts what people change most first, the same way for
 * every visualization: names and colors, then the data mapping (closed
 * while the automatic one stands), then the rest; a section never repeats
 * its one field's word, and controls that cannot act are not shown.
 */

function Panel({
  result,
  type,
  start,
}: {
  result: ResultSet;
  type: string;
  start: StoredSettings;
}) {
  const [settings, setSettings] = useState(start);
  return (
    <div data-testid="panel">
      <VisualizationSettings
        result={result}
        type={type}
        settings={settings}
        onChange={(next) => setSettings(next)}
      />
    </div>
  );
}

/** The panel's sections as shown: each heading, whether it is open, and its fields' labels. */
function shownSections() {
  const panel = screen.getByTestId("panel");
  return [...panel.querySelectorAll<HTMLElement>(".viz-panel__section")].map((section) => {
    const toggle = section.querySelector<HTMLElement>(".viz-panel__toggle");
    const labels = [...section.querySelectorAll<HTMLElement>(".viz-setting__label")].map(
      (label) => label.textContent?.trim() ?? "",
    );
    return {
      heading: toggle?.textContent?.trim() ?? null,
      open: toggle?.getAttribute("aria-expanded") === "true",
      labels,
    };
  });
}

/** The words of a name that say what it is: not "and", "of", "the", or the like. */
function words(text: string): Set<string> {
  const small = new Set(["and", "of", "the", "a", "an", "by", "for", "in", "on", "to", "each"]);
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length > 0 && !small.has(word)),
  );
}

describe("the order and words of every visualization's panel", () => {
  useBoxes();
  const definitions = registry.list().map((definition) => [definition.id, definition] as const);

  it.each(definitions)("%s", async (type, definition) => {
    const example = await definition.example?.();
    if (example === undefined) throw new Error("It brings no example.");
    const settings = example.settings ?? {};
    renderWithRegistry(<Panel result={example.result} type={type} start={settings} />);
    await waitFor(() =>
      expect(screen.getByTestId("panel").querySelector("[aria-busy]")).toBeNull(),
    );
    // Series are read from a drawing, once it is made.
    await new Promise((done) => setTimeout(done, 50));
    const implementation = await registry.load(type);
    const declared = orderedSections(implementation.panel);
    const shown = shownSections();
    const faults: string[] = [];

    // The headings shown come in the declared order: names and colors, the mapping, the rest.
    const headings = shown.flatMap((section) => (section.heading ? [section.heading] : []));
    const order = declared
      .map((section) => section.title)
      .filter((title) => headings.includes(title));
    if (headings.join(" | ") !== order.join(" | ")) {
      faults.push(`sections shown as ${headings.join(" | ")}, declared ${order.join(" | ")}`);
    }
    if (headings.includes("Colors and names") && headings[0] !== "Colors and names") {
      faults.push("names and colors are not first");
    }

    for (const section of shown) {
      if (section.heading === null) continue;
      const declaredSection = declared.find((each) => each.title === section.heading);
      // The mapping is closed while the automatic one stands; open where someone set it.
      if (declaredSection !== undefined && sectionPurpose(declaredSection) === "mapping") {
        const set = declaredSection.controls.some((control) => settings[control.key] !== undefined);
        if (section.open !== set) {
          faults.push(`${section.heading} is ${section.open ? "open" : "closed"}`);
        }
      }
      // A section never repeats its one field's word.
      if (section.labels.length === 1) {
        const heading = words(section.heading);
        const repeated = [...words(section.labels[0] ?? "")].filter((word) => heading.has(word));
        if (repeated.length > 0) faults.push(`${section.heading} over ${section.labels[0]}`);
      }
    }
    expect(faults).toEqual([]);
  });
});

describe("the panel's fields", () => {
  useBoxes();

  it("explains a missing street map service and clears the explanation when available", async () => {
    const panel = <Panel result={fixtures.customersByCity()} type="map" start={{}} />;
    const { rerender } = renderWithRegistry(panel);
    await screen.findByText("Legend");
    await screen.findByText("An administrator needs to set up a street map.");
    expect(screen.getByRole("switch", { name: /Street map/ })).toBeTruthy();
    rerender(
      <VizResourcesContext.Provider
        value={{
          baseMap: {
            version: 1,
            tiles: "https://tiles.example/{z}/{x}/{y}",
            attribution: { text: "Example", url: "https://example.org" },
          },
        }}
      >
        {panel}
      </VizResourcesContext.Provider>,
    );
    const toggle = await screen.findByRole("switch", { name: /Street map/, checked: true });
    expect(screen.queryByText(/administrator needs to set up/)).toBeNull();
    await userEvent.setup().click(toggle);
    expect(screen.getByRole("switch", { name: /Street map/, checked: false })).toBeTruthy();
  });

  it("shows a goal's label once there is a goal", async () => {
    renderWithRegistry(<Panel result={fixtures.ordersByStatus()} type="bar" start={{}} />);
    const goal = await screen.findByLabelText("Goal line");
    expect(screen.queryByLabelText("Goal label")).toBeNull();
    await userEvent.setup().type(goal, "1000");
    expect(await screen.findByLabelText("Goal label")).toBeTruthy();
  });

  it("asks which measure a goal is for only with a goal and several measures, by the names the chart shows", async () => {
    let stored: StoredSettings = {};
    function Kept({ start }: { start: StoredSettings }) {
      const [settings, setSettings] = useState(start);
      stored = settings;
      return (
        <VisualizationSettings
          result={fixtures.revenueByMonth()}
          type="line"
          settings={settings}
          onChange={setSettings}
        />
      );
    }
    const start = {
      y: ["sum_total", "count"],
      seriesSettings: { count: { title: "Orders placed" } },
      curve: "step",
    };
    const user = userEvent.setup();
    const { unmount } = renderWithRegistry(<Kept start={start} />);
    const goal = await screen.findByLabelText("Goal line");
    expect(screen.queryByLabelText("Goal for")).toBeNull();
    await user.type(goal, "500");
    const whose = await screen.findByLabelText("Goal for");
    expect(whose.textContent).toContain("Sum of Total");
    await user.click(whose);
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Sum of Total",
      "Orders placed",
    ]);
    await user.click(screen.getByRole("option", { name: "Orders placed" }));
    await waitFor(() => expect(stored).toEqual({ ...start, goal: 500, goalFor: "count" }));
    // A setting that holds a stored value says so in its name.
    expect((await screen.findByLabelText("Goal for, changed")).textContent).toContain(
      "Orders placed",
    );
    unmount();

    // One measure: there is no choice to make, and what the goal was set for is said.
    const one = renderWithRegistry(
      <Kept start={{ y: ["sum_total"], goal: 500, goalFor: "count" }} />,
    );
    await screen.findByLabelText("Goal label");
    expect(screen.queryByLabelText(/^Goal for/)).toBeNull();
    expect((await screen.findByRole("note")).textContent).toContain(
      "The goal was set for Count; it is drawn for Sum of Total.",
    );
    one.unmount();

    // A measure the chart no longer draws: said, shown as the first, and left stored.
    const gone = { y: ["sum_total", "count"], goal: 500, goalFor: "avg_total" };
    renderWithRegistry(<Kept start={gone} />);
    expect((await screen.findByRole("note")).textContent).toContain(
      "The goal was set for Average of Total; it is drawn for Sum of Total.",
    );
    expect((await screen.findByLabelText("Goal for, changed")).textContent).toContain(
      "Sum of Total",
    );
    expect(stored).toEqual(gone);
  });

  it("does not say a goal is drawn for another measure where its axis cannot show it", async () => {
    const settings = { y: ["sum_total"], yScale: "log", goal: -15, goalFor: "count" };
    renderWithRegistry(
      <VisualizationSettings
        result={fixtures.revenueByMonth()}
        type="line"
        settings={settings}
        onChange={() => {}}
      />,
    );
    // The series are the drawing's: once they are listed, so is what drawing decides.
    await screen.findByRole("list", { name: "Colors and names" });
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("tells measures of one name apart where a goal's is chosen, with the keyboard alone", async () => {
    let stored: StoredSettings = {};
    function Kept() {
      const [settings, setSettings] = useState<StoredSettings>({
        y: ["sum_total", "count", "avg_total"],
        columns: { count: { title: "Sales" }, avg_total: { title: "Sales" } },
        goal: 500,
      });
      stored = settings;
      return (
        <VisualizationSettings
          result={fixtures.revenueByMonth()}
          type="line"
          settings={settings}
          onChange={setSettings}
        />
      );
    }
    renderWithRegistry(<Kept />);
    const user = userEvent.setup();
    const whose = await screen.findByLabelText("Goal for");
    whose.focus();
    await user.keyboard("{Enter}");
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Sum of Total",
      "Sales",
      "Sales (2)",
    ]);
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await waitFor(() => expect(stored.goalFor).toBe("avg_total"));
    const chosen = await screen.findByLabelText("Goal for, changed");
    expect(chosen.textContent).toContain("Sales (2)");
    expect(document.activeElement).toBe(chosen);
  });

  it("offers no order or way out for the only measure, and both for two", async () => {
    renderWithRegistry(
      <Panel result={fixtures.revenueByMonth()} type="line" start={{ y: ["sum_total"] }} />,
    );
    const user = userEvent.setup();
    // The only grouping leaves the X axis no choice: the mapping is the measures alone.
    expect(screen.queryByLabelText("X axis")).toBeNull();
    const y = await screen.findByRole("group", { name: /^Y axis/ });
    expect(within(y).queryByRole("button", { name: /^Move / })).toBeNull();
    expect(within(y).queryByRole("button", { name: /^Take / })).toBeNull();
    await user.click(within(y).getByRole("combobox", { name: /^Add a column to Y axis/ }));
    await user.click(await screen.findByRole("option", { name: "Count" }));
    expect(within(y).getAllByRole("button", { name: /^Move / })).toHaveLength(4);
    expect(within(y).getAllByRole("button", { name: /^Take / })).toHaveLength(2);
  });

  it("says under a picker a choice elsewhere left empty what to choose", async () => {
    const user = userEvent.setup();
    // The only grouping, chosen to split the bars, leaves the X axis none.
    renderWithRegistry(<Panel result={fixtures.ordersByStatus()} type="bar" start={{}} />);
    await user.click(await screen.findByLabelText("Split by"));
    await user.click(await screen.findByRole("option", { name: "Status" }));
    const x = await screen.findByLabelText("X axis");
    const need = screen.getByText(
      "Split by holds what fits here: choose another column for Split by.",
    );
    expect(x.getAttribute("aria-describedby")?.split(" ")).toContain(need.id);
    // Choosing none to split by gives the X axis its column back, and the line goes.
    await user.click(screen.getByLabelText(/^Split by/));
    await user.click(await screen.findByRole("option", { name: "None" }));
    await waitFor(() => expect(document.querySelector(".viz-setting__need")).toBeNull());
  });

  it("says to choose a column where a picker left empty offers one", async () => {
    // Bubbles sized by revenue leave the Y axis a number other than the X axis' to choose.
    renderWithRegistry(
      <Panel
        result={fixtures.revenueAndCostByMonthAndRegion()}
        type="scatter"
        start={{ size: "sum_total" }}
      />,
    );
    const y = await screen.findByLabelText("Y axis");
    const need = screen.getByText("Choose a column here to draw the chart.");
    expect(y.getAttribute("aria-describedby")?.split(" ")).toContain(need.id);
  });

  it("opens the data mapping where the chart needs a choice", async () => {
    // Saved with a column the results no longer have.
    renderWithRegistry(
      <Panel result={fixtures.revenueByMonth()} type="line" start={{ x: "created_at_week" }} />,
    );
    const data = await screen.findByRole("button", { name: /^Data/ });
    expect(data.getAttribute("aria-expanded")).toBe("true");
  });
});
