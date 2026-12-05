import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { sample, showcaseOf } from "../../src/features/dev/visualizationSamples.ts";
import {
  Visualization,
  type VisualizationRendered,
  type VisualizationRun,
} from "../../src/features/visualization/index.ts";
import { registry, renderWithRegistry, useBoxes, useConsoleRecorder } from "./harness.tsx";

describe("every visualization", () => {
  useBoxes();
  const console = useConsoleRecorder();

  const showcases = registry
    .list()
    .map((definition) => [definition.id, showcaseOf(definition)] as const);

  it("has a sample in the gallery for every registered visualization", () => {
    expect(showcases.filter(([, showcase]) => showcase === undefined)).toEqual([]);
  });

  it.each(showcases)(
    "%s draws its sample without console errors or warnings",
    async (_type, entry) => {
      if (entry === undefined) throw new Error("No sample fits it.");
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
