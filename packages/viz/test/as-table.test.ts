import { describe, expect, it } from "vitest";
import {
  asTable,
  columnNamed,
  drawsAsPicture,
  isMeasure,
  type StoredSettings,
  TABLE_VISUALIZATION,
  upgradeSettings,
} from "../src/index.ts";
import { draw, registry } from "./helpers.ts";

/** A chart's example told as a table, and the columns the table then shows. */
async function told(id: string, settings: StoredSettings = {}) {
  const example = await registry
    .list()
    .find((definition) => definition.id === id)
    ?.example?.();
  if (!example) throw new Error(`Missing example for ${id}`);
  const { result } = example;
  const stored = { ...example.settings, ...settings };
  const drawn = await draw(id, result, stored);
  const implementation = await registry.load(id);
  const table = asTable(implementation, drawn, result, upgradeSettings(implementation, stored, 1));
  const { drawing } = await draw(TABLE_VISUALIZATION, result, table.settings);
  if (drawing.kind !== "grid") throw new Error(drawing.kind);
  const shown = drawing.columns.filter((column) => !column.hidden);
  return { result, table, drawn, shown };
}

describe("a drawing told as a table", () => {
  it.each(registry.list().map((definition) => definition.id))(
    "shows the columns %s is drawn from, groupings first",
    async (id) => {
      const { result, table, drawn, shown } = await told(id);
      if (!drawsAsPicture(drawn.drawing)) return;
      expect(shown.map((column) => column.column)).toEqual(table.columns);
      const measures = table.columns.map((name) => {
        const column = columnNamed(result.columns, name);
        return column ? isMeasure(column) : null;
      });
      expect(measures).toEqual([...measures].sort());
      // Every amount drawn is among them. (A point stands for groupings only its tooltip says,
      // which a picture does not have either.)
      const marks = drawn.drawing.kind === "chart" ? Object.values(drawn.drawing.marks) : [];
      const drawnFrom = marks.flatMap((mark) => mark.measures);
      const own = new Set(result.columns.map((column) => column.name));
      expect(table.columns).toEqual(
        expect.arrayContaining(drawnFrom.filter((name) => own.has(name))),
      );
    },
  );

  it("shows every part of a mark, though a mark is read by one of them", async () => {
    // A candle is clicked as its close and a box as its category.
    expect((await told("candlestick")).table.columns).toHaveLength(5);
    expect((await told("boxplot")).table.columns.length).toBeGreaterThan(1);
  });

  it("carries the title and description, and each column by the name the chart gives it", async () => {
    const { result } = await told("bar");
    const [x, y] = result.columns.map((column) => column.name);
    if (!x || !y) throw new Error();
    const { table, shown } = await told("bar", {
      title: " Paid orders ",
      description: "Without returns",
      x,
      xTitle: "Status in the shop",
      seriesSettings: { [y]: { title: "Orders" } },
    });
    expect(table).toMatchObject({ title: "Paid orders", description: "Without returns" });
    expect(shown.map((column) => column.title)).toEqual(["Status in the shop", "Orders"]);
  });

  it("names a column nobody chose by its axis's own title", async () => {
    const { table, shown } = await told("bar", { xTitle: "Status in the shop", yTitle: "Paid" });
    expect(table.columns).toHaveLength(2);
    expect(shown.map((column) => column.title)).toEqual(["Status in the shop", "Paid"]);
  });
});
