import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { EVERY_VISUALIZATION, sample } from "../../src/features/dev/visualizationSamples.ts";
import {
  Visualization,
  type VisualizationRendered,
  type VisualizationRun,
} from "../../src/features/visualization/index.ts";
import { registry, renderWithRegistry, useBoxes, useConsoleRecorder } from "./harness.tsx";

describe("every visualization", () => {
  useBoxes();
  const console = useConsoleRecorder();

  it("is registered and has a sample in the gallery", () => {
    const sampled = new Set(EVERY_VISUALIZATION.map((entry) => entry.type));
    expect([...sampled].sort()).toEqual(
      registry
        .list()
        .map((definition) => definition.id)
        .sort(),
    );
  });

  it.each(EVERY_VISUALIZATION.map((entry) => [entry.type, entry] as const))(
    "%s draws its sample without console errors or warnings",
    async (_type, entry) => {
      const result = sample(entry.sample)?.result();
      if (result === undefined) throw new Error(`No sample ${entry.sample}.`);
      const run: VisualizationRun = { status: "done", result };
      const onRender = vi.fn<(rendered: VisualizationRendered) => void>();
      renderWithRegistry(
        <div style={{ width: 640, height: 400 }}>
          <Visualization
            run={run}
            type={entry.type}
            settings={entry.settings ?? {}}
            label={`Sample ${entry.type}`}
            onRender={onRender}
          />
        </div>,
      );
      await waitFor(() => expect(onRender).toHaveBeenCalled(), { timeout: 4000 });
      expect(onRender.mock.calls[0]?.[0].type).toBe(entry.type);
      expect(screen.queryByText("Novi could not draw this visualization")).toBeNull();
      expect(console.messages).toEqual([]);
    },
  );
});
