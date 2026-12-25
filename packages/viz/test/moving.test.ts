import type { ResultSet } from "@novi/core";
import { type ChartConfig, type InteractionConfig, panels } from "herceg";
import { describe, expect, it } from "vitest";
import { drawWith, MOVABLE_VIEW, resultStats, type StoredSettings } from "../src/index.ts";
import { crossBases } from "./cross.ts";
import { settingsToTry } from "./every.ts";
import { fixtureResults, registry, withResources } from "./helpers.ts";

/**
 * On a phone a chart is as wide as the page, so one that takes a finger
 * drawn up or down for its own view holds the page still. Herceg takes it
 * for the whole chart where the chart's interaction does, or any panel's.
 */

/**
 * Whether an interaction takes a finger drawn up or down, by Herceg's guide
 * ("Interaction", Bindings): its own bindings are tried in order, then
 * those its presets stand for. What takes a drag along x alone (a brush
 * that chooses a range, a cursor) leaves the page its scroll. A `zoom` or a
 * `pan` that names no axis moves a map both ways, and is held to that
 * whatever the chart.
 */
function holdsFinger(interaction: InteractionConfig = {}): boolean {
  const { zoom, pan = zoom, drag, brush, bindings = [] } = interaction;
  for (const { gesture, action } of bindings) {
    if (gesture.type !== "drag" || gesture.button || gesture.modifiers?.length) continue;
    if (gesture.pointer !== undefined && gesture.pointer !== "touch") continue;
    switch (action.type) {
      case "pageScroll":
      case "cursor":
        return false;
      case "pan":
        return action.axes !== "x";
      case "brush":
        return (action.shape ?? "x") !== "x";
      case "moveItem":
        return true;
      // Of these, only a drag on the brush, or in a 3D chart, is taken: the next is tried.
      default:
    }
  }
  const shape = typeof brush === "object" ? brush.shape : brush;
  if (shape !== undefined) return shape !== "x";
  return drag === true || (!!pan && pan !== "x");
}

/** Where a chart holds a finger: in its own interaction, or in the one in force in a panel. */
function holding({ interaction, panels: own }: ChartConfig): string[] {
  return [
    ...(holdsFinger(interaction) ? ["the chart"] : []),
    ...(own?.list ?? [])
      .filter(({ id }) => holdsFinger(own?.interactionOf(interaction, id)))
      .map(({ id }) => `panel ${id}`),
  ];
}

describe("a finger drawn over a chart", () => {
  const drag = { type: "drag" } as const;
  const touch = { type: "drag", pointer: "touch" } as const;
  const panel = (interaction?: InteractionConfig) =>
    panels([{ id: "a" }, { id: "b", ...(interaction && { interaction }) }]);
  const cases: [string, Omit<ChartConfig, "marks">, string[]][] = [
    ["no interaction", {}, []],
    ["the shared one", { interaction: MOVABLE_VIEW }, []],
    ["a zoom alone", { interaction: { zoom: true } }, ["the chart"]],
    ["a pan alone", { interaction: { pan: true } }, ["the chart"]],
    ["a zoom that does not pan", { interaction: { zoom: true, pan: false } }, []],
    ["nodes that move", { interaction: { drag: true } }, ["the chart"]],
    ["a brush along x", { interaction: { brush: "x" } }, []],
    ["a lasso", { interaction: { brush: "lasso" } }, ["the chart"]],
    [
      "a drag bound to pan, with no zoom",
      { interaction: { bindings: [{ gesture: drag, action: { type: "pan", axes: "xy" } }] } },
      ["the chart"],
    ],
    [
      "a drag bound before the page's",
      {
        interaction: {
          ...MOVABLE_VIEW,
          bindings: [{ gesture: drag, action: { type: "pan" } }, ...MOVABLE_VIEW.bindings],
        },
      },
      ["the chart"],
    ],
    [
      "a mouse's drag bound before the page's",
      {
        interaction: {
          ...MOVABLE_VIEW,
          bindings: [
            { gesture: { ...drag, pointer: "mouse" }, action: { type: "pan" } },
            ...MOVABLE_VIEW.bindings,
          ],
        },
      },
      [],
    ],
    ["a panel with none of its own", { interaction: MOVABLE_VIEW, panels: panel() }, []],
    [
      "a panel that zooms, and keeps the chart's bindings",
      { interaction: MOVABLE_VIEW, panels: panel({ zoom: true }) },
      [],
    ],
    [
      "a panel that takes the chart's bindings away",
      { interaction: MOVABLE_VIEW, panels: panel({ bindings: [] }) },
      ["panel b"],
    ],
    ["a panel that zooms alone", { panels: panel({ zoom: true }) }, ["panel b"]],
    [
      "a panel that leaves the finger where its chart does not",
      {
        interaction: { zoom: true },
        panels: panel({ bindings: [{ gesture: touch, action: { type: "pageScroll" } }] }),
      },
      ["the chart", "panel a"],
    ],
  ];

  it.each(cases)("is told of %s", (_name, options, expected) => {
    expect(holding({ marks: [], ...options })).toEqual(expected);
  });

  // Each over every setting its panel offers and it declares worth trying
  // (`settingsToTry`): a setting may be what turns a view that moves on.
  for (const definition of registry.list()) {
    it(`scrolls the page over ${definition.id}, whatever its settings`, async () => {
      const implementation = await definition.load();
      const example = await definition.example?.();
      const results: { name: string; result: ResultSet; own?: StoredSettings | undefined }[] = [
        ...fixtureResults(),
        ...crossBases(),
      ];
      if (example) {
        results.push({ name: "its example", result: example.result, own: example.settings });
      }
      const faults: string[] = [];
      let drawn = 0;
      for (const { name, result, own } of results) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        const build = (settings: StoredSettings) => {
          try {
            return drawWith(implementation, definition.id, result, settings, withResources, stats);
          } catch (error) {
            faults.push(
              `${definition.id} is not drawn: ${name} ${JSON.stringify(settings)}: ${error}`,
            );
            return undefined;
          }
        };
        const first = build({});
        for (const settings of [
          ...(own ? [own] : []),
          ...settingsToTry(implementation, definition.id, result, stats, first),
        ]) {
          const drawing = build(settings)?.drawing;
          if (drawing === undefined) continue;
          drawn++;
          if (drawing.kind !== "chart") continue;
          for (const where of holding(drawing.options)) {
            faults.push(`${name} ${JSON.stringify(settings)}: ${where} holds it`);
          }
        }
      }
      expect(drawn, "no result it fits is drawn").toBeGreaterThan(0);
      expect(faults).toEqual([]);
    }, 60_000);
  }

  it("is asked of a street map, whose view moves", async () => {
    const example = await registry.get("map")?.example?.();
    if (example === undefined) throw new Error("the map has no example");
    const { drawing } = drawWith(
      await registry.load("map"),
      "map",
      example.result,
      example.settings ?? {},
      withResources,
    );
    if (drawing.kind !== "chart") throw new Error("not a chart");
    expect(drawing.options.interaction).toMatchObject({ zoom: true });
  });
});
