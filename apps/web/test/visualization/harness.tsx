import {
  builtinVisualizations,
  createVisualizationRegistry,
  type VisualizationRegistry,
} from "@novi/viz";
import { fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, expect, vi } from "vitest";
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
    const laidOut: Record<PropertyKey, string> = { width: `${width}px`, height: `${height}px` };
    const styleOf = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
      const style = styleOf(element, pseudo);
      return new Proxy(style, {
        get(_, name) {
          const value = laidOut[name] ?? Reflect.get(style, name, style);
          return typeof value === "function" ? value.bind(style) : value;
        },
      });
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
}

/**
 * Gives a canvas a context, and paths, that take every call and draw
 * nothing while a test runs: happy-dom has none, and a chart without one
 * says that it could not draw.
 */
export function useCanvases(): void {
  const pixels = (width: number, height: number) => ({
    width,
    height,
    data: new Uint8ClampedArray(4 * width * height),
  });
  const taking = (answers: object): object =>
    new Proxy(
      { ...answers },
      {
        get: (held, name) => (Reflect.has(held, name) ? Reflect.get(held, name) : () => undefined),
      },
    );
  beforeEach(() => {
    const context = taking({
      measureText: (text: string) => ({ width: 7 * text.length }),
      createImageData: pixels,
      getImageData: (_x: number, _y: number, width: number, height: number) =>
        pixels(width, height),
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => context as RenderingContext,
    );
    vi.stubGlobal(
      "Path2D",
      class {
        constructor() {
          // biome-ignore lint/correctness/noConstructorReturn: a path that takes every call.
          return taking({});
        }
      },
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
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

/**
 * Hovers a cell laid out too narrow for its words, then changes them twice
 * under the pointer, as a grid does that draws another row in a cell it
 * has: the title the hover gave stays for neither.
 */
export async function titleGoesWithTheWords(cell: HTMLElement): Promise<void> {
  const words = cell.textContent;
  fireEvent.pointerOver(cell);
  expect(cell.title).toBe(words);
  for (const next of ["Returns from first-time customers", "Few"]) {
    cell.textContent = next;
    await waitFor(() => expect(cell.hasAttribute("title")).toBe(false));
  }
}
