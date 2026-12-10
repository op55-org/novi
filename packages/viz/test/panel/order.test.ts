import { describe, expect, it } from "vitest";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  orderedSections,
  type SettingsPanel,
  sectionPurpose,
} from "../../src/index.ts";

/**
 * The order of a settings panel's sections is declared once, for every
 * visualization, from what each section holds.
 */

const registry = createVisualizationRegistry(builtinVisualizations());

describe("the order of a panel's sections", () => {
  it("puts names and colors first, then the data mapping, then the rest as declared", () => {
    const panel: SettingsPanel = {
      sections: [
        { title: "Display", controls: [{ kind: "toggle", key: "labels", label: "Show values" }] },
        {
          title: "Colors and names",
          controls: [{ kind: "per-series", key: "seriesSettings", label: "Series", controls: [] }],
        },
        {
          title: "Data",
          controls: [
            { kind: "column", key: "x", label: "X axis", accepts: {}, min: 1, max: 1 },
            { kind: "column", key: "y", label: "Y axis", accepts: {}, min: 1, max: 1 },
            { kind: "toggle", key: "totals", label: "Totals" },
          ],
        },
        { title: "Title", controls: [{ kind: "text", key: "title", label: "Title" }] },
      ],
    };
    expect(orderedSections(panel).map((section) => section.title)).toEqual([
      "Colors and names",
      "Data",
      "Display",
      "Title",
    ]);
  });

  it("reads every built-in visualization's data and names as such", async () => {
    const found: string[] = [];
    for (const definition of registry.list()) {
      const { panel } = await registry.load(definition.id);
      for (const section of panel.sections) {
        const purpose = sectionPurpose(section);
        const series = section.controls.some((control) => control.kind === "per-series");
        if (section.title === "Data" && purpose !== "mapping") {
          found.push(`${definition.id}: its Data is read as ${purpose}`);
        }
        if (series && purpose !== "names") found.push(`${definition.id}: ${section.title}`);
      }
      // A single number's section is its number's words and format, not a mapping to close.
      if (definition.group.id === "numbers") {
        const main = panel.sections[0];
        if (main !== undefined && sectionPurpose(main) === "mapping") {
          found.push(`${definition.id}: ${main.title} would be closed`);
        }
      }
    }
    expect(found).toEqual([]);
  });
});
