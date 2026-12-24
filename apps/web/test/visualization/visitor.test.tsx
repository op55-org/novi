import type { ResultSet } from "@novi/core";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  type Drawing,
  type ElementRenderer,
  type TrendTile,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { custom, line } from "herceg";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { rankedList } from "../../src/features/dev/rankedList.ts";
import { publicRoot } from "../../src/features/public/root.ts";
import {
  DrawBoundary,
  type ReportFailure,
} from "../../src/features/visualization/drawing/DrawBoundary.tsx";
import {
  Visualization,
  VisualizationRegistryProvider,
  type VisualizationRun,
} from "../../src/features/visualization/index.ts";
import { TooltipProvider } from "../../src/ui/index.ts";
import { useBoxes, useConsoleRecorder } from "./harness.tsx";

/**
 * Whatever way a drawing fails, whoever reads a published page is told
 * that it could not be drawn, in Novi's words, and nothing of what was
 * thrown; whoever is signed in can read why. The cards beside it draw, and
 * it draws again once what it draws changes.
 */

/** Something only the people who run Novi should read, as an error's message could hold. */
const INTERNAL = "internal_margin at https://novi.internal/assets/chart.js";

const builtins = builtinVisualizations();

/** A visualization of Novi's with its implementation changed. */
function changed(
  id: string,
  change: (own: VisualizationImplementation) => VisualizationImplementation,
): VisualizationDefinition {
  const base = [...builtins, rankedList].find((definition) => definition.id === id);
  if (base === undefined) throw new Error(`No visualization ${id}`);
  return { ...base, id: "broken", load: async () => change(await base.load()) };
}

/** One whose drawing is changed for a result of more than two rows, and as it was for fewer. */
const drawnAs = (id: string, change: (drawing: Drawing) => Drawing) =>
  changed(id, (own) => ({
    ...own,
    build: (input) => (input.result.rowCount > 2 ? change(own.build(input)) : own.build(input)),
  }));

const fail = (): never => {
  throw new Error(INTERNAL);
};

function chartOf(drawing: Drawing) {
  if (drawing.kind !== "chart") throw new Error("Not a chart");
  const info = Object.values(drawing.marks)[0];
  if (info === undefined) throw new Error("No mark");
  return { drawing, table: info.table };
}

/** Each way a drawing fails, the visualization that fails so, and what an error of it holds. */
const WAYS: Record<string, { broken: VisualizationDefinition; holds: string }> = {
  "loading what draws it": { broken: changed("bar", fail), holds: INTERNAL },
  "making the drawing": { broken: drawnAs("bar", fail), holds: INTERNAL },
  "a chart Herceg refuses": {
    broken: drawnAs("bar", (drawing) => {
      const { drawing: chart, table } = chartOf(drawing);
      const refused = line(table, { id: "refused", x: "internal_margin", y: "internal_margin" });
      return { ...chart, options: { ...chart.options, marks: [refused] } };
    }),
    holds: "internal_margin",
  },
  "painting a chart": {
    broken: drawnAs("bar", (drawing) => {
      const { drawing: chart } = chartOf(drawing);
      const painted = custom({ id: "painted", draw: fail });
      return { ...chart, options: { ...chart.options, marks: [...chart.options.marks, painted] } };
    }),
    holds: "internal_margin",
  },
  "drawing a table": {
    broken: drawnAs("table", (drawing) => {
      if (drawing.kind !== "grid") throw new Error("Not a table");
      const [first] = drawing.columns;
      if (first === undefined) throw new Error("No column");
      return { ...drawing, columns: [{ ...first, column: "internal_margin" }] };
    }),
    holds: "internal_margin",
  },
  "a renderer of its own": {
    broken: drawnAs(rankedList.id, (drawing) => {
      if (drawing.kind !== "element") throw new Error("Not self-drawn");
      const renderer: ElementRenderer = { ...drawing.renderer, mount: fail };
      return { ...drawing, renderer };
    }),
    holds: INTERNAL,
  },
};

const few = (): ResultSet =>
  fixtures.makeResult(fixtures.revenueByCategory().columns, [
    ["Kitchen", 10],
    ["Books", 12],
  ]);
const many = (): ResultSet => fixtures.revenueByCategory();

/** A card that fails beside one that does not, as a page draws them. */
function cards(broken: VisualizationDefinition, visitor: boolean, result: ResultSet) {
  const run: VisualizationRun = { status: "done", result };
  return (
    <VisualizationRegistryProvider
      registry={createVisualizationRegistry([...builtins, rankedList, broken])}
    >
      <TooltipProvider>
        <section aria-label="Failing">
          <Visualization visitor={visitor} run={run} type="broken" settings={{}} label="Failing" />
        </section>
        <section aria-label="Beside">
          <Visualization visitor={visitor} run={run} type="number" settings={{}} label="Beside" />
        </section>
      </TooltipProvider>
    </VisualizationRegistryProvider>
  );
}

describe("a drawing that fails", () => {
  useBoxes();
  // React writes what a boundary caught to the console, which nobody on the page is shown.
  useConsoleRecorder();

  describe.each(Object.entries(WAYS))("%s", (way, { broken, holds }) => {
    it("tells a visitor only that it could not be drawn", async () => {
      const { container } = render(cards(broken, true, many()));
      const failing = screen.getByRole("region", { name: "Failing" });
      const alert = await within(failing).findByRole("alert");
      expect(within(alert).getByRole("heading").textContent).toMatch(/^Novi could not (load|draw)/);
      expect(alert.textContent).toMatch(/Try (refreshing the page|loading the chart again)\./);
      expect(within(alert).queryByText("Show details")).toBeNull();
      // Nowhere in the page, in no attribute, and in no text only a screen reader is given.
      expect(container.ownerDocument.documentElement.outerHTML).not.toContain(holds);
      const beside = screen.getByRole("region", { name: "Beside" });
      expect(await within(beside).findByRole("figure")).toBeTruthy();
      expect(within(beside).queryByRole("alert")).toBeNull();
    });

    it("lets whoever is signed in read why", async () => {
      render(cards(broken, false, many()));
      const failing = screen.getByRole("region", { name: "Failing" });
      const alert = await within(failing).findByRole("alert");
      expect(within(alert).getByText("Show details")).toBeTruthy();
      expect(alert.textContent).toContain(holds);
    });

    if (way !== "loading what draws it") {
      it("is drawn again once its result can be", async () => {
        const { rerender } = render(cards(broken, true, many()));
        const failing = screen.getByRole("region", { name: "Failing" });
        await within(failing).findByRole("alert");
        rerender(cards(broken, true, few()));
        await waitFor(() => expect(within(failing).queryByRole("alert")).toBeNull());
        await waitFor(() =>
          expect(failing.querySelector("svg, canvas, [role=grid], ol")).not.toBeNull(),
        );
      });
    }
  });
});

describe("the browser's console", () => {
  useBoxes();
  const written = useConsoleRecorder();

  /** What is written there while a card fails in a page of its own, drawn in the root given. */
  async function whileFailing(make: (element: Element) => Root, visitor: boolean, way: string) {
    const page = document.body.appendChild(document.createElement("div"));
    const root = make(page);
    try {
      const { broken } = WAYS[way] ?? {};
      if (broken === undefined) throw new Error(`No way ${way}`);
      await act(async () => root.render(cards(broken, visitor, many())));
      await within(page).findByRole("alert");
      return written.messages.join("\n");
    } finally {
      act(() => root.unmount());
      page.remove();
    }
  }

  it.each(Object.entries(WAYS))(
    "of a visitor holds nothing of what was thrown: %s",
    async (way, { holds }) => {
      expect(await whileFailing(publicRoot, true, way)).not.toContain(holds);
    },
  );

  it.each(["a chart Herceg refuses", "drawing a table"])(
    "of whoever is signed in holds it: %s",
    async (way) => {
      expect(await whileFailing(createRoot, false, way)).toContain("internal_margin");
    },
  );
});

describe("a trend whose line fails", () => {
  useBoxes();
  useConsoleRecorder();
  const broken = drawnAs("trend", (drawing) => {
    if (drawing.kind !== "tile" || drawing.tile.type !== "trend") throw new Error("Not a trend");
    const tile: TrendTile = drawing.tile;
    if (tile.sparkline === null) throw new Error("No line");
    return {
      ...drawing,
      tile: {
        ...tile,
        sparkline: { ...tile.sparkline, marks: [custom({ id: "painted", draw: fail })] },
      },
    };
  });
  const drawn = createVisualizationRegistry([...builtins, broken]);
  const show = (visitor: boolean) =>
    render(
      <VisualizationRegistryProvider registry={drawn}>
        <Visualization
          visitor={visitor}
          run={{ status: "done", result: fixtures.revenueByMonth() }}
          type="broken"
          settings={{}}
          label="Takings"
        />
      </VisualizationRegistryProvider>,
    );

  it("keeps its number, and says of the line only that it could not be drawn", async () => {
    const { container } = show(true);
    expect(await screen.findByText("Could not draw")).toBeTruthy();
    expect(container.querySelector(".viz-tile__value")?.textContent).not.toBe("");
    expect(container.innerHTML).not.toContain("internal_margin");
  });

  it("says why to whoever is signed in", async () => {
    const { container } = show(false);
    await waitFor(() =>
      expect(container.querySelector(".viz-state__line")?.textContent).toContain(INTERNAL),
    );
    expect(container.querySelector(".viz-tile__value")?.textContent).not.toBe("");
  });
});

describe("what a drawing reports after it was drawn", () => {
  useConsoleRecorder();

  it("takes its place while it is what is drawn, and is not heard once it is not", async () => {
    const first = { drawing: 1 };
    const second = { drawing: 2 };
    let report: ReportFailure = () => {};
    const guard = (guarding: unknown, visitor: boolean) => (
      <DrawBoundary guarding={guarding} visitor={visitor}>
        {(onFailure) => {
          report = onFailure;
          return <p>Drawn</p>;
        }}
      </DrawBoundary>
    );
    const { rerender, container } = render(guard(first, true));
    act(() => report(new Error(INTERNAL), second));
    expect(screen.getByText("Drawn")).toBeTruthy();
    act(() => report(new Error(INTERNAL), first));
    expect(screen.queryByText("Drawn")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain(
      "Novi could not draw this visualization",
    );
    expect(container.innerHTML).not.toContain(INTERNAL);
    rerender(guard(second, true));
    expect(screen.getByText("Drawn")).toBeTruthy();
    act(() => report(new Error(INTERNAL), first));
    expect(screen.getByText("Drawn")).toBeTruthy();
  });
});
