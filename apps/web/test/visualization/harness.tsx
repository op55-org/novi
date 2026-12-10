import { builtinVisualizations, createVisualizationRegistry } from "@novi/viz";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, vi } from "vitest";
import { VisualizationRegistryProvider } from "../../src/features/visualization/index.ts";
import { TooltipProvider } from "../../src/ui/index.ts";

/** One registry for the visualization tests, as the app makes at its root. */
export const registry = createVisualizationRegistry(builtinVisualizations());

/**
 * Renders under the registry's provider and the tooltips', as the app does;
 * `rerender` renders under them too.
 */
export function renderWithRegistry(element: ReactElement) {
  const provided = (inner: ReactElement) => (
    <VisualizationRegistryProvider registry={registry}>
      <TooltipProvider>{inner}</TooltipProvider>
    </VisualizationRegistryProvider>
  );
  const view = render(provided(element));
  return { ...view, rerender: (next: ReactElement) => view.rerender(provided(next)) };
}

/**
 * Gives every element a box of `width` by `height` pixels while a test
 * runs: happy-dom lays nothing out, and a visualization draws only in a box
 * with room.
 */
export function useBoxes(width = 640, height = 400): void {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => DOMRect.fromRect({ x: 0, y: 0, width, height }) as DOMRect,
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(height);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
}

/**
 * Collects what is written to the console while a test runs, so a test can
 * say none was; the messages are kept, not printed.
 */
export function useConsoleRecorder(): { messages: string[] } {
  const recorded = { messages: [] as string[] };
  beforeEach(() => {
    recorded.messages.length = 0;
    for (const level of ["error", "warn"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        recorded.messages.push(`${level}: ${args.map(String).join(" ")}`);
      });
    }
  });
  return recorded;
}
