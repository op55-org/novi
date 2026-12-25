import {
  builtinVisualizations,
  createVisualizationRegistry,
  type VisualizationRegistry,
} from "@novi/viz";
import { render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, vi } from "vitest";
import {
  SignedInProvider,
  VisualizationRegistryProvider,
} from "../../src/features/visualization/index.ts";
import { TooltipProvider } from "../../src/ui/index.ts";

/** One registry for the visualization tests, as the app makes at its root. */
export const registry = createVisualizationRegistry(builtinVisualizations());

/** What the app's root gives every page of someone signed in: that they are, the visualizations, and tooltips. */
export function AppRoot({
  visualizations = registry,
  children,
}: {
  visualizations?: VisualizationRegistry;
  children: ReactNode;
}) {
  return (
    <SignedInProvider signedIn>
      <VisualizationRegistryProvider registry={visualizations}>
        <TooltipProvider>{children}</TooltipProvider>
      </VisualizationRegistryProvider>
    </SignedInProvider>
  );
}

/** Renders under the app's root; `rerender` renders under it too. */
export function renderWithRegistry(element: ReactElement) {
  const provided = (inner: ReactElement) => <AppRoot>{inner}</AppRoot>;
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
