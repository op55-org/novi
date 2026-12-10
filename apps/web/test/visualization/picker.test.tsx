import * as fixtures from "@novi/viz/fixtures";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VisualizationPicker,
  VisualizationPickerButton,
} from "../../src/features/visualization/index.ts";
import { en } from "../../src/i18n/en.ts";
import { setLocale } from "../../src/i18n/index.ts";
import { renderWithRegistry } from "./harness.tsx";

const byMonth = fixtures.revenueByMonth();

function picker(value = "auto") {
  const onValueChange = vi.fn<(type: string) => void>();
  renderWithRegistry(
    <VisualizationPicker result={byMonth} value={value} onValueChange={onValueChange} />,
  );
  const item = (name: string | RegExp) => screen.getByRole("button", { name });
  return { onValueChange, item };
}

describe("the visualization picker", () => {
  it("offers Automatic first, saying what it draws now", () => {
    const { item } = picker();
    const automatic = item(/^Automatic/);
    expect(automatic.textContent).toBe("AutomaticLine");
    expect(automatic.getAttribute("aria-pressed")).toBe("true");
  });

  it("lists by group, the group of the best fit first, misfits quieter with their reason", () => {
    picker();
    const groups = screen
      .getAllByRole("group")
      .map(
        (group) =>
          group.getAttribute("aria-label") ?? within(group).getByRole("heading").textContent,
      );
    expect(groups[0]).toBe("Automatic");
    expect(groups[1]).toBe("Time and comparison");
    const timeGroup = screen.getByRole("group", { name: "Time and comparison" });
    expect(within(timeGroup).getAllByRole("button")[0]?.textContent).toBe("Line");

    const pie = screen.getByRole("button", { name: "Pie" });
    expect(pie.dataset.fits).toBeUndefined();
    expect(pie.getAttribute("aria-describedby")).not.toBeNull();
    const reason = document.getElementById(pie.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toMatch(/^Does not fit: .*grouping of names/);
    expect(screen.getByRole("button", { name: "Line" }).dataset.fits).toBe("");
  });

  it("stores only the type chosen, misfits included", async () => {
    const { item, onValueChange } = picker();
    const user = userEvent.setup();
    await user.click(item("Bar"));
    await user.click(item("Pie"));
    await user.click(item(/^Automatic/));
    expect(onValueChange.mock.calls).toEqual([["bar"], ["pie"], ["auto"]]);
  });

  it("moves with the arrow keys within a group, and finds a name as it is typed", async () => {
    const { item } = picker("line");
    const user = userEvent.setup();
    // One stop a group: the chosen item, or the group's first.
    const timeGroup = screen.getByRole("group", { name: "Time and comparison" });
    const stops = within(timeGroup)
      .getAllByRole("button")
      .filter((button) => button.tabIndex === 0);
    expect(stops.map((button) => button.textContent)).toEqual(["Line"]);

    item("Line").focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement?.textContent).toBe(
      within(timeGroup).getAllByRole("button")[1]?.textContent,
    );
    await user.keyboard("{End}");
    const last = within(timeGroup).getAllByRole("button").at(-1);
    expect(document.activeElement).toBe(last);
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement?.textContent).toBe("Line");

    await user.keyboard("gau");
    expect(document.activeElement?.textContent).toBe("Gauge");
  });

  it("lists every visualization before there is a result, with no Automatic choice to show", () => {
    renderWithRegistry(
      <VisualizationPicker result={undefined} value="auto" onValueChange={() => {}} />,
    );
    expect(screen.getByRole("button", { name: /^Automatic/ }).textContent).toBe("Automatic");
    expect(screen.getByRole("button", { name: "Sankey" })).toBeDefined();
  });

  describe("in another language", () => {
    afterEach(() => setLocale("en", en));

    it("names the visualizations, their groups, and why they do not fit through the app's catalog", () => {
      setLocale("de", {
        ...en,
        Line: "Linie",
        Pie: "Kreis",
        "Time and comparison": "Zeit und Vergleich",
        "Needs a grouping of names, such as a category, to slice by.":
          "Braucht eine Gruppierung nach Namen.",
        "Does not fit: {reason}": "Passt nicht: {reason}",
      });
      picker();
      expect(screen.getByRole("button", { name: /^Automatic/ }).textContent).toBe("AutomaticLinie");
      const group = screen.getByRole("group", { name: "Zeit und Vergleich" });
      expect(within(group).getAllByRole("button")[0]?.textContent).toBe("Linie");
      const pie = screen.getByRole("button", { name: "Kreis" });
      const reason = document.getElementById(pie.getAttribute("aria-describedby") ?? "");
      expect(reason?.textContent).toBe("Passt nicht: Braucht eine Gruppierung nach Namen.");
    });
  });
});

describe("the button that opens the picker", () => {
  it("shows the type's own name and icon, and says it is the chart type", () => {
    renderWithRegistry(<VisualizationPickerButton value="bar" result={byMonth} />);
    const button = screen.getByRole("button", { name: "Chart type: Bar" });
    expect(button.textContent).toBe("Bar");
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows what Automatic draws now, and that it is automatic", () => {
    renderWithRegistry(<VisualizationPickerButton value="auto" result={byMonth} pressed />);
    const button = screen.getByRole("button", { name: "Chart type: Automatic, Line" });
    expect(button.textContent).toBe("Line");
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });

  it("says Automatic before there is a result to choose for", () => {
    renderWithRegistry(<VisualizationPickerButton value="auto" result={undefined} />);
    expect(screen.getByRole("button", { name: "Chart type: Automatic" })).toBeTruthy();
  });
});
