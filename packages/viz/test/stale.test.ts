import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { type StoredSettings, staleSettings } from "../src/index.ts";
import { draw } from "./helpers.ts";

/**
 * A chart is never drawn as something it was not saved as: a column saved
 * for a part of it that the result no longer has is not filled with
 * another, and whatever else of its settings it cannot draw as set is
 * said beside the drawing.
 */

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("a chart whose saved column is gone", () => {
  it("is not drawn with another column under its title, and says which is gone", async () => {
    // Saved as bars of revenue titled Revenue; the results now hold orders only.
    const error = await refusal(
      draw("bar", fixtures.ordersByStatus(), { y: ["sum_total"], yTitle: "Revenue" }),
    );
    expect(staleSettings(error)).toEqual([
      { key: "y", label: "Y axis", column: "sum_total", savedName: "Revenue", reason: "gone" },
    ]);
    expect(error).toMatchObject({
      code: "unsupported",
      message: "Y axis: “Revenue” is no longer in the results.",
    });
  });

  it("names the column gone as the person saw it where the settings say, else as stored", async () => {
    const result = fixtures.ordersByStatus();
    const cases: [StoredSettings, string][] = [
      [{ y: ["sum_total"] }, "sum_total"],
      [{ y: ["sum_total"], columns: { sum_total: { title: "Revenue" } } }, "Revenue"],
      [{ y: ["sum_total"], seriesSettings: { sum_total: { title: "Sales" } } }, "Sales"],
      [{ y: ["sum_total"], yTitle: "Revenue ($)" }, "Revenue ($)"],
      // An axis title of two columns is no one column's name.
      [{ y: ["count", "sum_total"], yTitle: "Orders and revenue" }, "sum_total"],
      [{ y: ["sum_total"], columns: { sum_total: { title: " " } } }, "sum_total"],
    ];
    for (const [settings, name] of cases) {
      const error = await refusal(draw("line", result, settings));
      expect(error, JSON.stringify(settings)).toMatchObject({
        message: `Y axis: “${name}” is no longer in the results.`,
      });
    }
  });

  it("is not drawn without one of several columns it was saved with", async () => {
    const error = await refusal(
      draw("line", fixtures.revenueByMonth(), { y: ["sum_total", "refunds"] }),
    );
    expect(staleSettings(error)).toEqual([
      { key: "y", label: "Y axis", column: "refunds", reason: "gone" },
    ]);
  });

  it("is not drawn with a column that can no longer be used there", async () => {
    // Slices sized by a column that is now a grouping, not a measure.
    const error = await refusal(
      draw("pie", fixtures.revenueByCategory(), { value: "product__category" }),
    );
    expect(staleSettings(error)).toEqual([
      {
        key: "value",
        label: "Sized by",
        column: "product__category",
        columnLabel: "Product → Category",
        reason: "unfit",
      },
    ]);
    expect(error).toMatchObject({
      message: "Sized by: Product → Category can no longer be used there.",
    });
  });

  it("keeps a title and a format saved for a column with that column", async () => {
    const drawn = await draw("bar", fixtures.ordersByStatus(), {
      columns: { sum_total: { title: "Revenue" } },
    });
    // The title was for a column that is gone: it names nothing drawn.
    expect(JSON.stringify(drawn.drawing)).not.toContain("Revenue");
    expect(drawn.issues).toContainEqual(
      expect.objectContaining({ key: "columns", column: "sum_total", reason: "dropped" }),
    );
    expect(drawn.changed).toEqual([]);
  });

  it("says beside the drawing what it draws otherwise than set", async () => {
    const drawn = await draw("bar", fixtures.revenueByCategory(), { yScale: "log" });
    expect(drawn.changed).toEqual([
      {
        key: "yScale",
        message: "A logarithmic axis needs values above zero on lines; the axis is linear.",
      },
    ]);
  });

  it("is drawn as saved while its columns are there", async () => {
    const drawn = await draw("bar", fixtures.revenueByCategory(), {
      y: ["sum_total"],
      yTitle: "Revenue",
    });
    expect(drawn.changed).toEqual([]);
    expect(drawn.drawing.kind).toBe("chart");
  });
});
