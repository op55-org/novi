import { NoviError } from "@novi/core";
import { resultStats } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { describe, expect, it } from "vitest";
import {
  type VisualizationRun,
  visualizationState,
} from "../../src/features/visualization/index.ts";
import { registry } from "./harness.tsx";

const byMonth = fixtures.revenueByMonth();
const noRows = fixtures.makeResult([{ name: "status", baseType: "string" }], []);
const state = (run: VisualizationRun, type: string, showTable = false) =>
  visualizationState({ run, type, registry, showTable });

describe("the state a visualization shows", () => {
  it("loads, in the shape of what is coming where that is known", () => {
    expect(state({ status: "running" }, "auto")).toEqual({ kind: "loading", type: null });
    expect(state({ status: "running" }, "pie")).toEqual({ kind: "loading", type: "pie" });
    expect(state({ status: "running" }, "pie", true)).toEqual({ kind: "loading", type: "table" });
  });

  it("says a run failed, with its error", () => {
    const error = new NoviError("query-failed", "The database refused the query.");
    expect(state({ status: "failed", error }, "auto")).toEqual({ kind: "error", error });
  });

  it("says no rows matched, and whether a newer run is under way", () => {
    expect(state({ status: "done", result: noRows }, "bar")).toEqual({
      kind: "empty",
      result: noRows,
      busy: false,
    });
    expect(state({ status: "running", result: noRows }, "bar")).toMatchObject({ busy: true });
  });

  it("draws what automatic chooses, and keeps the last result while a run goes", () => {
    expect(state({ status: "done", result: byMonth }, "auto")).toMatchObject({
      kind: "draw",
      type: "line",
      busy: false,
    });
    expect(state({ status: "running", result: byMonth }, "bar")).toMatchObject({
      kind: "draw",
      type: "bar",
      result: byMonth,
      busy: true,
    });
  });

  it("says why a chosen visualization does not fit, and offers one that does", () => {
    const misfit = state({ status: "done", result: byMonth }, "pie");
    expect(misfit).toMatchObject({ kind: "misfit", type: "pie", name: "Pie" });
    if (misfit.kind !== "misfit") return;
    expect(misfit.reason).toMatch(/grouping of names/);
    const alternative = misfit.alternative;
    expect(alternative?.id).not.toBe("pie");
    expect(alternative?.suitability(byMonth.columns, resultStats(byMonth)).fits).toBe(true);
  });

  it("draws a saved funnel of 150 steps, though it would recommend another chart", () => {
    const steps = fixtures.makeResult(
      [
        { name: "step", baseType: "string" },
        { name: "count", baseType: "integer", kind: "aggregation", additive: true },
      ],
      Array.from({ length: 150 }, (_, row) => [`Step ${row}`, 1_000 - row]),
    );
    expect(state({ status: "done", result: steps }, "funnel")).toMatchObject({
      kind: "draw",
      type: "funnel",
    });
    expect(state({ status: "done", result: steps }, "auto")).toMatchObject({ type: "table" });
  });

  it("says a visualization this version does not have is missing", () => {
    expect(state({ status: "done", result: byMonth }, "sparkline")).toMatchObject({
      kind: "misfit",
      reason: "There is no visualization “sparkline” in this version of Novi.",
    });
  });

  it("shows the table whatever was chosen, when the table is asked for", () => {
    expect(state({ status: "done", result: byMonth }, "pie", true)).toMatchObject({
      kind: "draw",
      type: "table",
    });
  });
});
