import { NoviError, type ResultSet } from "@novi/core";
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
import userEvent from "@testing-library/user-event";
import { custom, line } from "herceg";
import { createRoot, type Root as ReactRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { rankedList } from "../../src/features/dev/rankedList.ts";
import { publicRoot } from "../../src/features/public/root.ts";
import {
  DrawBoundary,
  type ReportFailure,
} from "../../src/features/visualization/drawing/DrawBoundary.tsx";
import { Failure } from "../../src/features/visualization/Failure.tsx";
import {
  SignedInProvider,
  Visualization,
  VisualizationRegistryProvider,
  type VisualizationRun,
} from "../../src/features/visualization/index.ts";
import { TooltipProvider } from "../../src/ui/index.ts";
import { AppRoot, useBoxes, useConsoleRecorder } from "./harness.tsx";

/**
 * Whatever way a drawing fails, whoever reads a published page is told
 * that it could not be drawn, in Novi's words, and nothing of what was
 * thrown; whoever is signed in can read why. A page that does not say who
 * is looking is a visitor's. The cards beside a failed one draw, and it
 * draws again once what it draws changes.
 */

/** Something only the people who run Novi should read, as an error's message could hold. */
const INTERNAL = "internal_margin at https://novi.internal/assets/chart.js";

const builtins = builtinVisualizations();
const builtin = createVisualizationRegistry(builtins);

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
const fits: VisualizationDefinition["suitability"] = () => ({ fits: true, score: 1 });

function chartOf(drawing: Drawing) {
  if (drawing.kind !== "chart") throw new Error("Not a chart");
  const info = Object.values(drawing.marks)[0];
  if (info === undefined) throw new Error("No mark");
  return { drawing, table: info.table };
}

/** One that throws as it is asked whether it fits a result of more than two rows. */
const asks: VisualizationDefinition = {
  ...changed("bar", (own) => own),
  suitability: (columns, stats) =>
    stats.rowCount > 2 ? fail() : { fits: true, score: columns.length },
};

/** Each way a drawing fails, the visualization that fails so, and what an error of it holds. */
const WAYS: Record<string, { broken: VisualizationDefinition; holds: string }> = {
  "loading what draws it": { broken: changed("bar", fail), holds: INTERNAL },
  "loading it, at once": { broken: { ...asks, suitability: fits, load: fail }, holds: INTERNAL },
  "being asked whether it fits": { broken: asks, holds: INTERNAL },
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

/** The roots a page is drawn in: the app's, a published page's, and one that does not say whose it is. */
const ROOTS = {
  app: AppRoot,
  published: ({ visualizations, children }: Parameters<typeof AppRoot>[0]) => (
    <SignedInProvider signedIn={false}>
      <Unsaid visualizations={visualizations}>{children}</Unsaid>
    </SignedInProvider>
  ),
  unsaid: Unsaid,
};
type Root = keyof typeof ROOTS;

function Unsaid({ visualizations = builtin, children }: Parameters<typeof AppRoot>[0]) {
  return (
    <VisualizationRegistryProvider registry={visualizations}>
      <TooltipProvider>{children}</TooltipProvider>
    </VisualizationRegistryProvider>
  );
}

/** Novi's visualizations and one that fails. */
const withBroken = (broken: VisualizationDefinition) =>
  createVisualizationRegistry([...builtins, rankedList, broken]);

/** A card that fails beside one that does not, as a page draws them. */
function cards(
  broken: VisualizationDefinition,
  root: Root,
  result: ResultSet,
  visualizations = withBroken(broken),
) {
  const run: VisualizationRun = { status: "done", result };
  const Page = ROOTS[root];
  return (
    <Page visualizations={visualizations}>
      <section aria-label="Failing">
        <Visualization run={run} type="broken" settings={{}} label="Failing" />
      </section>
      <section aria-label="Beside">
        <Visualization run={run} type="number" settings={{}} label="Beside" />
      </section>
    </Page>
  );
}

describe("a drawing that fails", () => {
  useBoxes();
  // React writes what a boundary caught to the console, which nobody on the page is shown.
  useConsoleRecorder();

  describe.each(Object.entries(WAYS))("%s", (way, { broken, holds }) => {
    it.each(["published", "unsaid"] as const)(
      "tells a visitor only that it could not be drawn: %s",
      async (root) => {
        const { container } = render(cards(broken, root, many()));
        const failing = screen.getByRole("region", { name: "Failing" });
        const alert = await within(failing).findByRole("alert");
        expect(within(alert).getByRole("heading").textContent).toMatch(
          /^Novi could not (load|draw)/,
        );
        expect(alert.textContent).toMatch(/Try (refreshing the page|loading the chart again)\./);
        expect(within(alert).queryByText("Show details")).toBeNull();
        // Nowhere in the page, in no attribute, and in no text only a screen reader is given.
        expect(container.ownerDocument.documentElement.outerHTML).not.toContain(holds);
        const beside = screen.getByRole("region", { name: "Beside" });
        expect(await within(beside).findByRole("figure")).toBeTruthy();
        expect(within(beside).queryByRole("alert")).toBeNull();
      },
    );

    it("lets whoever is signed in read why", async () => {
      render(cards(broken, "app", many()));
      const failing = screen.getByRole("region", { name: "Failing" });
      const alert = await within(failing).findByRole("alert");
      expect(within(alert).getByText("Show details")).toBeTruthy();
      expect(alert.textContent).toContain(holds);
    });

    if (!way.startsWith("loading")) {
      it("is drawn again once its result can be", async () => {
        // A page keeps its visualizations: with others, all of it would be drawn from the start.
        const kept = withBroken(broken);
        const { rerender } = render(cards(broken, "published", many(), kept));
        const failing = screen.getByRole("region", { name: "Failing" });
        await within(failing).findByRole("alert");
        rerender(cards(broken, "published", few(), kept));
        await waitFor(() => expect(within(failing).queryByRole("alert")).toBeNull());
        await waitFor(() =>
          expect(failing.querySelector("svg, canvas, [role=grid], ol")).not.toBeNull(),
        );
      });
    }
  });
});

/** What refuses a result in a definition's own words, and what a visitor reads instead. */
const REFUSALS: Record<string, { broken: VisualizationDefinition; reads: string }> = {
  "thrown as the drawing is made": {
    broken: drawnAs("bar", () => {
      throw new NoviError("unsupported", INTERNAL);
    }),
    reads: "Bar does not fit these results",
  },
  "thrown as a column that is gone": {
    broken: drawnAs("bar", () => {
      const stale = [{ key: "y", label: INTERNAL, column: "internal_margin", reason: "gone" }];
      throw new NoviError("unsupported", INTERNAL, { details: { stale } });
    }),
    reads: "This chart cannot be drawn from the latest results",
  },
  "given as why it does not fit": {
    broken: { ...asks, suitability: () => ({ fits: false, reason: INTERNAL }) },
    reads: "Bar does not fit these results",
  },
};

describe("a visualization that refuses a result in its own words", () => {
  useBoxes();
  const written = useConsoleRecorder();

  describe.each(Object.entries(REFUSALS))("%s", (_, { broken, reads }) => {
    it.each(["published", "unsaid"] as const)("tells a visitor Novi's: %s", async (root) => {
      const { container } = render(cards(broken, root, many()));
      const failing = screen.getByRole("region", { name: "Failing" });
      expect(await within(failing).findByText(reads)).toBeTruthy();
      expect(container.ownerDocument.documentElement.outerHTML).not.toContain("internal");
      expect(written.messages.join("\n")).not.toContain("internal");
    });

    it("tells whoever is signed in its own", async () => {
      render(cards(broken, "app", many()));
      const failing = screen.getByRole("region", { name: "Failing" });
      expect(await within(failing).findByText(INTERNAL)).toBeTruthy();
    });
  });
});

describe("a visualization that cannot say whether it fits", () => {
  useBoxes();
  useConsoleRecorder();

  it("is not chosen, and keeps no other from being chosen or offered", async () => {
    const Page = ROOTS.published;
    const run: VisualizationRun = { status: "done", result: many() };
    const { container } = render(
      <Page visualizations={withBroken(asks)}>
        <Visualization run={run} type="auto" settings={{}} label="Automatic" />
        <Visualization run={run} type="scatter" settings={{}} label="Misfit" />
      </Page>,
    );
    expect(await screen.findByRole("figure", { name: /^Automatic/ })).toBeTruthy();
    expect(await screen.findByRole("button", { name: /^Show as / })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(container.innerHTML).not.toContain("internal");
  });
});

describe("the browser's console", () => {
  useBoxes();
  const written = useConsoleRecorder();

  /** What is written there while a card fails in a page of its own, drawn in the root given. */
  async function whileFailing(make: (element: Element) => ReactRoot, whose: Root, way: string) {
    const page = document.body.appendChild(document.createElement("div"));
    const root = make(page);
    try {
      const { broken } = WAYS[way] ?? {};
      if (broken === undefined) throw new Error(`No way ${way}`);
      await act(async () => root.render(cards(broken, whose, many())));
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
      expect(await whileFailing(publicRoot, "published", way)).not.toContain(holds);
    },
  );

  it("of whoever is signed in holds what was thrown as React rendered: a table's", async () => {
    expect(await whileFailing(createRoot, "app", "drawing a table")).toContain("internal_margin");
  });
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
  const show = (root: Root) => {
    const Page = ROOTS[root];
    return render(
      <Page visualizations={drawn}>
        <Visualization
          run={{ status: "done", result: fixtures.revenueByMonth() }}
          type="broken"
          settings={{}}
          label="Takings"
        />
      </Page>,
    );
  };

  it("keeps its number, and says of the line only that it could not be drawn", async () => {
    const { container } = show("published");
    expect(await screen.findByText("Could not draw")).toBeTruthy();
    expect(container.querySelector(".viz-tile__value")?.textContent).not.toBe("");
    expect(container.innerHTML).not.toContain("internal_margin");
  });

  it("says why to whoever is signed in", async () => {
    const { container } = show("app");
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
    const guard = (guarding: unknown) => (
      <DrawBoundary guarding={guarding}>
        {(onFailure) => {
          report = onFailure;
          return <p>Drawn</p>;
        }}
      </DrawBoundary>
    );
    const { rerender, container } = render(guard(first));
    act(() => report(new Error(INTERNAL), second));
    expect(screen.getByText("Drawn")).toBeTruthy();
    act(() => report(new Error(INTERNAL), first));
    expect(screen.queryByText("Drawn")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain(
      "Novi could not draw this visualization",
    );
    expect(container.innerHTML).not.toContain(INTERNAL);
    rerender(guard(second));
    expect(screen.getByText("Drawn")).toBeTruthy();
    act(() => report(new Error(INTERNAL), first));
    expect(screen.getByText("Drawn")).toBeTruthy();
  });
});

describe("a failure", () => {
  const sizes = ["compact", "small", "line"] as const;
  const failure = (size: (typeof sizes)[number]) => (
    <Failure
      title="Could not draw"
      advice="Try refreshing the page."
      error={new Error(INTERNAL)}
      ownMessage
      size={size}
    />
  );

  it.each(sizes)("under no root tells nothing of what was thrown: %s", async (size) => {
    const { container } = render(failure(size));
    expect(container.textContent).toContain("Could not draw");
    if (size === "small") {
      await userEvent.setup().click(screen.getByRole("button", { name: "Why?" }));
    }
    if (size !== "line") expect(await screen.findByText("Try refreshing the page.")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(INTERNAL);
    expect(document.querySelector("details")).toBeNull();
  });

  it.each(["compact", "line"] as const)(
    "under the app's root says why to whoever is signed in: %s",
    (size) => {
      const { container } = render(<AppRoot>{failure(size)}</AppRoot>);
      expect(container.textContent).toContain(INTERNAL);
    },
  );
});
