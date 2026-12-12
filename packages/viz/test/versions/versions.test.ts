import { NoviError, visualizationSchema } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  drawVisualization,
  NEWER_SETTINGS,
  newerSettings,
  resolveSettings,
  resultStats,
  type StoredSettings,
  settingsVersionOf,
  storedVersionOf,
  upgradeSettings,
  type VisualizationDefinition,
  type VisualizationImplementation,
  type VizContext,
} from "../../src/index.ts";

/**
 * Stored settings carry the version of their visualization's settings:
 * older ones are brought up step by step, newer ones are not read, and
 * every step an implementation declares is held by the settings it says
 * were stored at its version.
 */

const registry = createVisualizationRegistry(builtinVisualizations());

const CONTEXT: VizContext = {
  timeZone: "UTC",
  locale: "en-US",
  width: 640,
  height: 360,
  mode: "static",
  theme: "light",
};

/**
 * The bar chart at version 3: version 1 stored its axis title as
 * `valueTitle`, version 2 as `yAxisTitle`, and version 3 as `yTitle`.
 */
async function barAtVersion3(): Promise<VisualizationImplementation> {
  const bar = await registry.load("bar");
  return {
    ...bar,
    settingsVersion: 3,
    upgrades: {
      1: {
        step: ({ valueTitle, ...rest }) =>
          valueTitle === undefined ? rest : { ...rest, yAxisTitle: valueTitle },
        examples: [{ stored: { valueTitle: "Revenue" }, upgraded: { yAxisTitle: "Revenue" } }],
      },
      2: {
        step: ({ yAxisTitle, ...rest }) =>
          yAxisTitle === undefined ? rest : { ...rest, yTitle: yAxisTitle },
        examples: [{ stored: { yAxisTitle: "Revenue" }, upgraded: { yTitle: "Revenue" } }],
      },
    },
  };
}

describe("the version of stored settings", () => {
  it("is 1 where an implementation says nothing, and not stored", async () => {
    const number = await registry.load("number");
    expect(settingsVersionOf(number)).toBe(1);
    expect(storedVersionOf(number)).toBeUndefined();
    const stored = { compact: "on" };
    expect(upgradeSettings(number, stored, undefined)).toBe(stored);
    expect(upgradeSettings(number, stored, 1)).toBe(stored);
  });

  it("brings older settings up one step at a time, settings without a version as 1", async () => {
    const bar = await barAtVersion3();
    expect(storedVersionOf(bar)).toBe(3);
    expect(upgradeSettings(bar, { valueTitle: "Sales", sort: "desc" }, undefined)).toEqual({
      yTitle: "Sales",
      sort: "desc",
    });
    expect(upgradeSettings(bar, { yAxisTitle: "Sales" }, 2)).toEqual({ yTitle: "Sales" });
    expect(upgradeSettings(bar, { yTitle: "Sales" }, 3)).toEqual({ yTitle: "Sales" });
  });

  it("does not read settings of a newer version, saying a newer Novi made them", async () => {
    const number = await registry.load("number");
    let refused: unknown;
    try {
      upgradeSettings(number, { compact: "on" }, 2);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(NoviError);
    expect(newerSettings(refused)).toBe(true);
    expect((refused as NoviError).message).toBe(NEWER_SETTINGS);
    expect(newerSettings(new NoviError("unsupported", "Something else."))).toBe(false);
  });

  it("refuses to read settings it has no step from", async () => {
    const bar = { ...(await barAtVersion3()), upgrades: {} };
    expect(() => upgradeSettings(bar, {}, 1)).toThrow(/no step from it/);
  });

  it("is read when a question is drawn: older brought up, newer refused", async () => {
    const bar = await barAtVersion3();
    const definition: VisualizationDefinition = {
      ...(registry.get("bar") as VisualizationDefinition),
      id: "bar-3",
      load: async () => bar,
    };
    const own = createVisualizationRegistry([definition]);
    const result = fixtures.ordersByStatus();
    const drawn = await drawVisualization(
      own,
      result,
      { type: "bar-3", settings: { valueTitle: "Orders" }, version: 1 },
      CONTEXT,
    );
    expect((drawn.settings as { yTitle: string }).yTitle).toBe("Orders");
    await expect(
      drawVisualization(own, result, { type: "bar-3", settings: {}, version: 4 }, CONTEXT),
    ).rejects.toThrow(NEWER_SETTINGS);
  });

  it("is stored with a question's visualization, left out for 1", () => {
    expect(visualizationSchema.safeParse({ type: "bar", settings: {} }).success).toBe(true);
    expect(visualizationSchema.safeParse({ type: "bar", settings: {}, version: 2 }).success).toBe(
      true,
    );
    for (const version of [0, 1.5, -1, "2"]) {
      expect(visualizationSchema.safeParse({ type: "bar", settings: {}, version }).success).toBe(
        false,
      );
    }
  });
});

describe("every implementation's versions", () => {
  /** What is wrong with an implementation's versions: a step missing, or one its examples do not hold. */
  function faults(
    implementation: VisualizationImplementation,
    example: { result: ReturnType<typeof fixtures.ordersByStatus> } | undefined,
  ): string[] {
    const found: string[] = [];
    const version = settingsVersionOf(implementation);
    if (!Number.isInteger(version) || version < 1)
      return [`version ${version} is not a whole number from 1`];
    for (let at = 1; at < version; at++) {
      const upgrade = implementation.upgrades?.[at];
      if (upgrade === undefined) {
        found.push(`no step from version ${at}`);
        continue;
      }
      if (upgrade.examples.length === 0) found.push(`no stored example of version ${at}`);
      for (const { stored, upgraded } of upgrade.examples) {
        const stepped = upgrade.step(stored);
        if (JSON.stringify(stepped) !== JSON.stringify(upgraded)) {
          found.push(
            `version ${at}: ${JSON.stringify(stored)} steps to ${JSON.stringify(stepped)}`,
          );
        }
        // Brought up the rest of the way, each is read without a setting of the wrong kind.
        if (example === undefined) continue;
        let current: StoredSettings;
        try {
          current = upgradeSettings(implementation, stored, at);
        } catch {
          continue; // The missing step is said above.
        }
        const { issues } = resolveSettings(
          implementation,
          example.result.columns,
          resultStats(example.result),
          current,
        );
        for (const issue of issues.filter((each) => each.reason === "invalid")) {
          found.push(`version ${at}: ${issue.message}`);
        }
      }
    }
    for (const key of Object.keys(implementation.upgrades ?? {})) {
      if (Number(key) >= version) found.push(`a step from version ${key}, which is not older`);
    }
    return found;
  }

  it("has a step from each older version, held by settings stored at it", async () => {
    const found: string[] = [];
    for (const definition of registry.list()) {
      const implementation = await registry.load(definition.id);
      const example = await definition.example?.();
      for (const fault of faults(implementation, example)) found.push(`${definition.id}: ${fault}`);
    }
    expect(found).toEqual([]);
  });

  it("finds a step its stored examples do not hold", async () => {
    const bar = await barAtVersion3();
    const result = fixtures.ordersByStatus();
    expect(faults(bar, { result })).toEqual([]);
    const drifted: VisualizationImplementation = {
      ...bar,
      upgrades: {
        ...bar.upgrades,
        2: {
          step: (stored) => stored,
          examples: [{ stored: { yAxisTitle: "A" }, upgraded: { yTitle: "A" } }],
        },
      },
    };
    expect(faults(drifted, { result })).toEqual([
      'version 2: {"yAxisTitle":"A"} steps to {"yAxisTitle":"A"}',
    ]);
    expect(
      faults(
        { ...bar, upgrades: { 1: bar.upgrades?.[1] ?? { step: (s) => s, examples: [] } } },
        { result },
      ),
    ).toEqual(["no step from version 2"]);
  });
});
