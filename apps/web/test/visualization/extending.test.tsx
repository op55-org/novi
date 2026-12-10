import { type ResultSet, valueAt } from "@novi/core";
import {
  baseOptions,
  builtinVisualizations,
  type CommonSettings,
  createVisualizationRegistry,
  type ElementInput,
  type ElementRenderer,
  family,
  fit,
  IssueList,
  isNumber,
  misfit,
  readCommon,
  rowsMeeting,
  SettingsReader,
  type StoredSettings,
  shapeOf,
  titleSection,
  type VisualizationDefinition,
  type VisualizationGroup,
  type VisualizationImplementation,
} from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { point } from "herceg";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  Visualization,
  type VisualizationClickEvent,
  VisualizationPicker,
  VisualizationRegistryProvider,
  type VisualizationRendered,
  type VisualizationRun,
  VisualizationSettings,
} from "../../src/features/visualization/index.ts";
import { TooltipProvider } from "../../src/ui/index.ts";
import { useBoxes } from "./harness.tsx";

/**
 * Two visualizations written here, with only what `@novi/viz` exports, and
 * registered: a dot plot that builds Herceg options, and a ranked list
 * that draws itself. The web app learns of them from the registry alone:
 * the picker, the settings panel, the drawing, the states, and clicks.
 */

const EXPERIMENTS: VisualizationGroup = { id: "experiments", label: "Experiments" };

/** Fits a grouping of names and a number to measure; says what is missing otherwise. */
function namesAndNumber(reason: string): VisualizationDefinition["suitability"] {
  return (columns, stats) => {
    const shape = shapeOf(columns, stats);
    if (shape.names.length === 0 || shape.measures.length === 0) return misfit(reason);
    return fit(0.2);
  };
}

/** Reads the name and number columns both visualizations draw. */
function readNamesAndNumber(reader: SettingsReader, columns: ResultSet["columns"]) {
  const names = columns.find((column) => family(column) === "string");
  const number = columns.find((column) => column.role === "measure" && isNumber(column));
  return {
    label: reader.column(
      "label",
      (column) => family(column) === "string",
      () => names?.name ?? null,
    ),
    value: reader.column("value", isNumber, () => number?.name ?? null),
  };
}

const dataSection = {
  title: "Data",
  controls: [
    {
      kind: "column" as const,
      key: "label",
      label: "Names",
      accepts: { families: ["string" as const] },
      min: 1,
      max: 1,
    },
    {
      kind: "column" as const,
      key: "value",
      label: "Number",
      accepts: { families: ["number" as const] },
      min: 1,
      max: 1,
    },
  ],
};

// A dot plot: Herceg options.

interface DotSettings extends CommonSettings {
  label: string | null;
  value: string | null;
  large: boolean;
}

const dotPlotImplementation: VisualizationImplementation<DotSettings> = {
  panel: {
    sections: [
      dataSection,
      { title: "Display", controls: [{ kind: "toggle", key: "large", label: "Large dots" }] },
      titleSection(),
    ],
  },
  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const settings: DotSettings = {
      ...readCommon(reader),
      ...readNamesAndNumber(reader, columns as ResultSet["columns"]),
      large: reader.boolean("large", false),
    };
    return { settings, issues: reader.issues };
  },
  build(input) {
    const { settings, table } = input;
    const x = settings.label ?? "";
    const y = settings.value ?? "";
    // Herceg leaves out a dot with no number: count those rows, so the page
    // and the description say how many and why.
    const issues = new IssueList(input);
    rowsMeeting(table, [{ column: y, need: "value" }], issues);
    return {
      kind: "chart",
      options: {
        ...baseOptions(input, settings),
        marks: [point(table, { id: "dots", x, y, radius: settings.large ? 8 : 4 })],
      },
      series: [],
      marks: { dots: { table, dimensions: [x], measures: [y] } },
      issues: issues.issues,
      truncated: input.result.truncated,
    };
  },
};

const dotPlot: VisualizationDefinition = {
  id: "dot-plot",
  name: "Dot plot",
  icon: [
    ["circle", { cx: "6", cy: "16", r: "2" }],
    ["circle", { cx: "12", cy: "8", r: "2" }],
    ["circle", { cx: "18", cy: "12", r: "2" }],
  ],
  group: EXPERIMENTS,
  suitability: namesAndNumber("Needs a grouping of names and a number for the dots."),
  load: async () => dotPlotImplementation as VisualizationImplementation,
};

// A ranked list: it draws itself.

interface RankedSettings extends CommonSettings {
  label: string | null;
  value: string | null;
  order: "descending" | "ascending";
}

function rankedRows({ result, settings }: ElementInput<RankedSettings>) {
  const at = (name: string | null) => result.data[result.columns.findIndex((c) => c.name === name)];
  const labels = at(settings.label);
  const values = at(settings.value);
  if (labels === undefined || values === undefined) return [];
  const rows = Array.from({ length: result.rowCount }, (_, row) => ({
    label: String(valueAt(labels, row) ?? ""),
    value: Number(valueAt(values, row) ?? 0),
  }));
  const sign = settings.order === "ascending" ? 1 : -1;
  return rows.sort((a, b) => sign * (a.value - b.value));
}

const rankedRenderer: ElementRenderer<RankedSettings> = {
  mount(element: HTMLElement, first) {
    const list = document.createElement("ol");
    element.append(list);
    const draw = (input: ElementInput<RankedSettings>) => {
      const items = rankedRows(input).map((row) => {
        const item = document.createElement("li");
        const part = document.createElement(input.onClick ? "button" : "span");
        part.textContent = `${row.label}: ${row.value}`;
        part.style.color = input.colors.text;
        const report = input.onClick;
        if (report) {
          part.addEventListener("click", (event) => {
            const box = part.getBoundingClientRect();
            report({
              values: [
                { column: input.settings.label ?? "", value: row.label },
                { column: input.settings.value ?? "", value: row.value },
              ],
              at: { x: box.x, y: box.y, width: box.width, height: box.height },
              cause: event instanceof MouseEvent && event.detail === 0 ? "keyboard" : "pointer",
            });
          });
        }
        item.append(part);
        return item;
      });
      list.replaceChildren(...items);
    };
    draw(first);
    return { update: draw, destroy: () => list.remove() };
  },
};

const rankedImplementation: VisualizationImplementation<RankedSettings> = {
  panel: {
    sections: [
      dataSection,
      {
        title: "Display",
        controls: [
          {
            kind: "choice",
            key: "order",
            label: "Order",
            options: [
              { value: "descending", label: "Most first" },
              { value: "ascending", label: "Least first" },
            ],
          },
        ],
      },
      titleSection(),
    ],
  },
  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const settings: RankedSettings = {
      ...readCommon(reader),
      ...readNamesAndNumber(reader, columns as ResultSet["columns"]),
      order: reader.text("order", "descending") === "ascending" ? "ascending" : "descending",
    };
    return { settings, issues: reader.issues };
  },
  build: ({ result }) => ({
    kind: "element",
    renderer: rankedRenderer,
    truncated: result.truncated,
  }),
};

const rankedList: VisualizationDefinition = {
  id: "ranked-list",
  name: "Ranked list",
  icon: [["path", { d: "M4 6h16M4 12h10M4 18h6" }]],
  group: EXPERIMENTS,
  skeleton: "rows",
  suitability: namesAndNumber("Needs a grouping of names and a number to rank them by."),
  load: async () => rankedImplementation as VisualizationImplementation,
};

const registry = createVisualizationRegistry([...builtinVisualizations(), dotPlot, rankedList]);

function withRegistry(element: React.ReactElement) {
  return render(
    <VisualizationRegistryProvider registry={registry}>
      <TooltipProvider>{element}</TooltipProvider>
    </VisualizationRegistryProvider>,
  );
}

/** A visualization and its settings panel, kept as a page keeps them. */
function Page({
  type,
  run,
  onClick,
  onRender,
}: {
  type: string;
  run: VisualizationRun;
  onClick?: (event: VisualizationClickEvent) => void;
  onRender?: (rendered: VisualizationRendered) => void;
}) {
  const [settings, setSettings] = useState<StoredSettings>({});
  const result = run.status === "failed" ? undefined : run.result;
  return (
    <>
      <div data-testid="drawing">
        <Visualization
          run={run}
          type={type}
          settings={settings}
          label="Revenue by category"
          onClick={onClick}
          onRender={onRender}
        />
      </div>
      <div data-testid="panel">
        <VisualizationSettings
          result={result}
          type={type}
          settings={settings}
          onChange={setSettings}
        />
      </div>
      <output data-testid="stored">{JSON.stringify(settings)}</output>
    </>
  );
}

const byCategory = fixtures.revenueByCategory();
/** Revenue by category in the sample: Kitchen the most, Books the least. */
const revenue: Record<string, number> = {
  Kitchen: 412870.4,
  Toys: 231660.05,
  Books: 118204.6,
};
const stored = () => JSON.parse(screen.getByTestId("stored").textContent ?? "{}") as StoredSettings;

describe("a visualization added by registering it", () => {
  useBoxes();

  it("is listed by the picker in its own group, after the built-in ones, with its icon", () => {
    withRegistry(<VisualizationPicker result={undefined} value="auto" onValueChange={() => {}} />);
    const groups = screen
      .getAllByRole("group")
      .map(
        (group) =>
          group.getAttribute("aria-label") ?? within(group).getByRole("heading").textContent,
      );
    expect(groups.at(-1)).toBe("Experiments");
    const experiments = screen.getByRole("group", { name: "Experiments" });
    const items = within(experiments).getAllByRole("button");
    expect(items.map((item) => item.textContent)).toEqual(["Dot plot", "Ranked list"]);
    expect(items[0]?.querySelectorAll("svg circle")).toHaveLength(3);
  });

  it("is ranked against a result, and says why it does not fit one", () => {
    const { unmount } = withRegistry(
      <VisualizationPicker result={byCategory} value="auto" onValueChange={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "Ranked list" }).dataset.fits).toBe("");
    unmount();
    withRegistry(
      <VisualizationPicker
        result={fixtures.revenueByMonth()}
        value="auto"
        onValueChange={() => {}}
      />,
    );
    const misfit = screen.getByRole("button", { name: "Ranked list" });
    expect(misfit.dataset.fits).toBeUndefined();
    const reason = document.getElementById(misfit.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe(
      "Does not fit: Needs a grouping of names and a number to rank them by.",
    );
  });

  it("draws itself, with a panel from its description, stored sparsely, and reports clicks", async () => {
    const onClick = vi.fn<(event: VisualizationClickEvent) => void>();
    const onRender = vi.fn<(rendered: VisualizationRendered) => void>();
    withRegistry(
      <Page
        type="ranked-list"
        run={{ status: "done", result: byCategory }}
        onClick={onClick}
        onRender={onRender}
      />,
    );
    const drawing = within(screen.getByTestId("drawing"));
    const first = () => drawing.getAllByRole("listitem")[0]?.textContent;
    await waitFor(() =>
      expect(onRender).toHaveBeenCalledWith({ type: "ranked-list", kind: "element" }),
    );
    expect(screen.getByRole("figure", { name: "Revenue by category" })).toBeDefined();
    expect(first()).toBe(`Kitchen: ${revenue.Kitchen}`);

    // The panel is its description; a change applies at once and is stored alone.
    const user = userEvent.setup();
    const panel = within(screen.getByTestId("panel"));
    // The data mapping is closed while the automatic one stands, and opens to its pickers.
    const data = await panel.findByRole("button", { name: "Data" });
    expect(data.getAttribute("aria-expanded")).toBe("false");
    await user.click(data);
    expect(await panel.findByText("Names")).toBeDefined();
    await user.click(panel.getByRole("radio", { name: "Least first" }));
    expect(stored()).toEqual({ order: "ascending" });
    await waitFor(() => expect(first()).toBe(`Books: ${revenue.Books}`));
    await user.click(panel.getByRole("button", { name: "Put “Order” back to automatic" }));
    expect(stored()).toEqual({});
    await waitFor(() => expect(first()).toBe(`Kitchen: ${revenue.Kitchen}`));

    await user.click(drawing.getByRole("button", { name: `Toys: ${revenue.Toys}` }));
    expect(onClick).toHaveBeenCalledWith({
      kind: "item",
      values: [
        { column: "product__category", value: "Toys" },
        { column: "sum_total", value: revenue.Toys },
      ],
      anchor: { x: 0, y: 0, width: 640, height: 400 },
      cause: "pointer",
    });
  });

  it("draws Herceg options, and reports a click on an item", async () => {
    const onClick = vi.fn<(event: VisualizationClickEvent) => void>();
    const onRender = vi.fn<(rendered: VisualizationRendered) => void>();
    withRegistry(
      <Page
        type="dot-plot"
        run={{ status: "done", result: byCategory }}
        onClick={onClick}
        onRender={onRender}
      />,
    );
    await waitFor(() => expect(onRender).toHaveBeenCalledWith({ type: "dot-plot", kind: "chart" }));
    const figure = screen.getByRole("figure", { name: "Revenue by category" });
    figure.focus();
    await userEvent.setup().keyboard("{ArrowRight}{Enter}");
    expect(onClick.mock.calls[0]?.[0]).toMatchObject({
      kind: "item",
      values: [
        { column: "product__category", value: "Kitchen" },
        { column: "sum_total", value: revenue.Kitchen },
      ],
      cause: "keyboard",
    });
    const panel = within(screen.getByTestId("panel"));
    await userEvent.setup().click(await panel.findByRole("switch", { name: "Large dots" }));
    expect(stored()).toEqual({ large: true });
  });

  it("says how many rows it leaves out and why, as the built-in ones do", async () => {
    const onRender = vi.fn<(rendered: VisualizationRendered) => void>();
    const gap = fixtures.makeResult(byCategory.columns, [
      ["Kitchen", 10],
      ["Books", null],
      ["Toys", 7],
    ]);
    withRegistry(
      <Page type="dot-plot" run={{ status: "done", result: gap }} onRender={onRender} />,
    );
    await waitFor(() => expect(onRender).toHaveBeenCalledWith({ type: "dot-plot", kind: "chart" }));
    expect(screen.getByRole("note").textContent).toBe(
      "1 row has no Sum of Total and is not shown.",
    );
  });

  it("has every state: its skeleton while loading, and a way out where it does not fit", async () => {
    const { unmount } = withRegistry(<Page type="ranked-list" run={{ status: "running" }} />);
    await waitFor(() =>
      expect(document.querySelector(".viz-skeleton")?.getAttribute("data-shape")).toBe("rows"),
    );
    unmount();
    withRegistry(
      <Page type="ranked-list" run={{ status: "done", result: fixtures.revenueByMonth() }} />,
    );
    expect(await screen.findByText("Ranked list does not fit these results")).toBeDefined();
    expect(screen.getByRole("button", { name: /^Show as / })).toBeDefined();
  });

  it("is shown as its table when the table is asked for", async () => {
    const onRender = vi.fn<(rendered: VisualizationRendered) => void>();
    withRegistry(
      <VisualizationRegistryProvider registry={registry}>
        <Visualization
          run={{ status: "done", result: byCategory }}
          type="ranked-list"
          settings={{}}
          showTable
          onRender={onRender}
        />
      </VisualizationRegistryProvider>,
    );
    await waitFor(() => expect(onRender).toHaveBeenCalledWith({ type: "table", kind: "grid" }));
  });
});
