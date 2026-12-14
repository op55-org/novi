import type { Json, ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  drawWith,
  type PanelControl,
  resolveSettings,
  resultStats,
  type StoredSettings,
  type VisualizationImplementation,
} from "../src/index.ts";
import { fixtureResults, registry, staticContext } from "./helpers.ts";

/**
 * No stored value is set aside in silence: every visualization, resolved
 * over every result it fits with each setting of its panel stored as a
 * wrong value of its kind (out of its range, not one of its options, of
 * another type, a column the result lacks), either draws with that value
 * or says, by the setting, that it could not. A branch of a `resolve` that
 * drops a value without an issue fails here without a test of its own.
 */

/** Wrong values of a control's kind, as a person or an older Novi could have stored them. */
function wrongValues(control: PanelControl): Json[] {
  switch (control.kind) {
    case "text":
      return [7];
    case "number": {
      const values: Json[] = ["many"];
      if (control.min !== undefined) values.push(control.min - 1);
      if (control.max !== undefined) values.push(control.max + 1);
      if (control.integer === true) values.push((control.min ?? 0) + 1.5);
      return values;
    }
    case "toggle":
      return ["yes"];
    case "choice":
      return ["sideways", 7];
    case "color":
      return ["green", 7];
    case "column":
      return control.max === 1
        ? ["no_such_column", 7]
        : ["no_such_column", ["no_such_column"], [7]];
    case "member":
      return [7];
    case "bands":
      return [
        "high",
        [{ to: "high" }],
        [{ to: 1, color: "green" }],
        [{ to: Number.MAX_SAFE_INTEGER }, { to: Number.MAX_SAFE_INTEGER }],
      ];
    case "format":
      return [7, "percent"];
    case "per-series":
    case "per-column":
      return [];
  }
}

/** What resolved settings hold at a path. */
function at(settings: unknown, path: readonly string[]): unknown {
  let value = settings;
  for (const key of path) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Stored settings with one value at a path, from nothing. */
function storing(path: readonly string[], value: Json): StoredSettings {
  const [key, ...rest] = path;
  if (key === undefined) return {};
  let nested: Json = value;
  for (const part of [...rest].reverse()) nested = { [part]: nested };
  return { [key]: nested };
}

/** The places each control of a panel stores at for a result: its key, or an entry's. */
function places(
  implementation: VisualizationImplementation,
  id: string,
  result: ResultSet,
): { path: string[]; control: PanelControl }[] {
  const out: { path: string[]; control: PanelControl }[] = [];
  let series: string[] | undefined;
  for (const section of implementation.panel.sections) {
    for (const control of section.controls) {
      if (control.kind === "per-series") {
        series ??= (() => {
          try {
            const { drawing } = drawWith(implementation, id, result, {}, staticContext());
            return drawing.kind === "chart" ? drawing.series.map((entry) => entry.key) : [];
          } catch {
            return [];
          }
        })();
        for (const name of series.slice(0, 2)) {
          for (const inner of control.controls)
            out.push({ path: [control.key, name, inner.key], control: inner });
        }
      } else if (control.kind === "per-column") {
        for (const column of result.columns.slice(0, 2)) {
          for (const inner of control.controls) {
            out.push({ path: [control.key, column.name, inner.key], control: inner });
          }
        }
      } else {
        out.push({ path: [control.key], control });
      }
    }
  }
  return out;
}

describe("a stored value is used or said", () => {
  for (const definition of registry.list()) {
    it(`${definition.id}: each setting stored wrong is drawn with or said`, async () => {
      const implementation = await definition.load();
      const faults = new Set<string>();
      for (const { name: fixture, result } of fixtureResults()) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        for (const { path, control } of places(implementation, definition.id, result)) {
          for (const wrong of wrongValues(control)) {
            const stored = storing(path, wrong);
            const { settings, issues } = resolveSettings(
              implementation,
              result.columns,
              stats,
              stored,
            );
            const [key] = path;
            const said = issues.some((issue) => issue.key === key);
            const used = JSON.stringify(at(settings, path)) === JSON.stringify(wrong);
            if (!said && !used) {
              faults.add(
                `${path.join(".")} = ${JSON.stringify(wrong)} (${fixture}): drawn as ${JSON.stringify(at(settings, path))}, unsaid`,
              );
            }
          }
        }
      }
      expect([...faults]).toEqual([]);
    }, 60_000);
  }
});
