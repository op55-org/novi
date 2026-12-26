import { resultStats } from "@novi/viz";
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { rankedList } from "../../src/features/dev/rankedList.ts";
import {
  Visualization,
  type VisualizationRendered,
  type VisualizationRun,
} from "../../src/features/visualization/index.ts";
import {
  registry,
  renderWithRegistry,
  useBoxes,
  useCanvases,
  useConsoleRecorder,
} from "./harness.tsx";

describe("every visualization", () => {
  useBoxes();
  useCanvases();
  const console = useConsoleRecorder();
  const definitions = registry.list().map((definition) => [definition.id, definition] as const);

  it("brings an example of its own, which it fits", async () => {
    const without: string[] = [];
    for (const definition of [...registry.list(), rankedList]) {
      const example = await definition.example?.();
      if (example === undefined) {
        without.push(`${definition.id} brings no example`);
        continue;
      }
      const fit = definition.suitability(example.result.columns, resultStats(example.result));
      if (!fit.fits) without.push(`${definition.id} does not fit its example: ${fit.reason}`);
    }
    expect(without).toEqual([]);
  });

  it.each(definitions)(
    "%s draws its example without console errors or warnings",
    async (type, definition) => {
      const example = await definition.example?.();
      if (example === undefined) throw new Error("It brings no example.");
      const run: VisualizationRun = { status: "done", result: example.result };
      const onRender = vi.fn<(rendered: VisualizationRendered) => void>();
      renderWithRegistry(
        <div style={{ width: 640, height: 400 }}>
          <Visualization
            run={run}
            type={type}
            settings={example.settings ?? {}}
            label={example.title}
            onRender={onRender}
          />
        </div>,
      );
      await waitFor(() => expect(onRender).toHaveBeenCalled());
      expect(onRender.mock.calls[0]?.[0].type).toBe(type);
      expect(screen.queryByText("Novi could not draw this visualization")).toBeNull();
      expect(console.messages).toEqual([]);
    },
  );
});
