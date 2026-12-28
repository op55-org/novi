import type { ResultSet } from "@novi/core";
import { drawVisualization } from "@novi/viz";
import { makeResult } from "@novi/viz/fixtures";
import { fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { sample } from "../../src/features/dev/visualizationSamples.ts";
import { takenItems, takenValues } from "../../src/features/visualization/drawing/clicks.ts";
import {
  type TakesClick,
  Visualization,
  type VisualizationClickEvent,
} from "../../src/features/visualization/index.ts";
import { registry, renderWithRegistry, useBoxes } from "./harness.tsx";

/** A sample, or a result, drawn as `type`, with every click it reports collected. */
async function drawn(of: string | ResultSet, type: string, takesClick?: TakesClick) {
  const result = typeof of === "string" ? sample(of)?.result() : of;
  if (result === undefined) throw new Error(`No sample ${String(of)}.`);
  const onClick = vi.fn<(event: VisualizationClickEvent) => void>();
  const onRender = vi.fn();
  const view = renderWithRegistry(
    <Visualization
      run={{ status: "done", result }}
      type={type}
      settings={{}}
      label="Sample"
      onClick={onClick}
      takesClick={takesClick}
      onRender={onRender}
    />,
  );
  await waitFor(() => expect(onRender).toHaveBeenCalled());
  const clicks = () => onClick.mock.calls.map(([event]) => event);
  return { container: view.container, clicks };
}

/** A pointer's click on an element at a place in the window. */
function clickAt(element: Element, x: number, y: number) {
  fireEvent.pointerDown(element, { clientX: x, clientY: y, button: 0 });
  fireEvent.pointerUp(element, { clientX: x, clientY: y, button: 0 });
  fireEvent.click(element, { clientX: x, clientY: y });
}

/** Amounts of two regions, each of several cities. */
const cities = () =>
  makeResult(
    [
      { name: "region", baseType: "string", kind: "breakout" },
      { name: "city", baseType: "string", kind: "breakout" },
      { name: "sales", baseType: "integer", kind: "aggregation", additive: true },
    ],
    [
      ["North", "Oslo", 5],
      ["North", "Bergen", 3],
      ["South", "Rome", 4],
      ["South", "Naples", 2],
    ],
  );

const figureOf = (container: HTMLElement) => {
  const figure = container.querySelector<HTMLElement>("[role=figure]");
  if (figure === null) throw new Error("No chart was drawn.");
  return figure;
};

/**
 * Every kind of drawing reports clicks through the one callback, as values
 * of the result's columns and a place on screen to anchor a menu to.
 */
describe("the click contract", () => {
  useBoxes();

  // Herceg names a radar's vertex and a dial's value by a key alone.
  it.each(["bar", "radar", "gauge"])("a %s's first value, by Enter and pressed", async (type) => {
    const teams = makeResult(
      [
        { name: "team", baseType: "string" },
        { name: "count", baseType: "integer", kind: "aggregation", additive: true },
      ],
      [
        ["A", 1],
        ["B", 2],
        ["C", 3],
      ],
    );
    const { container, clicks } = await drawn(teams, type);
    const figure = figureOf(container);
    figure.focus();
    const user = userEvent.setup();
    await user.keyboard("{ArrowRight}{Enter}");
    const values = [
      { column: "team", value: "A" },
      { column: "count", value: 1 },
    ];
    expect(clicks().map((click) => [click.cause, click.values])).toEqual([["keyboard", values]]);
    const { x, y, width, height } = clicks()[0]?.anchor ?? { x: 0, y: 0, width: 0, height: 0 };
    const svg = figure.querySelector("svg");
    if (!svg) throw new Error("No drawing.");
    clickAt(svg, x + width / 2, y + height / 2);
    await waitFor(() => expect(clicks()).toHaveLength(2));
    expect(clicks()[1]).toMatchObject({ cause: "pointer", values });
  });

  it("a chart's item: its grouping's value and the measure, from the keyboard too", async () => {
    const { container, clicks } = await drawn("orders-by-status", "bar");
    figureOf(container).focus();
    await userEvent.setup().keyboard("{ArrowRight}{Enter}");
    expect(clicks()).toEqual([
      {
        kind: "item",
        values: [
          { column: "status", value: "Delivered" },
          { column: "count", value: 9412 },
        ],
        anchor: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
        cause: "keyboard",
      },
    ]);
  });

  it("a density's cell: a bin of each of its two numbers, and its count", async () => {
    const { container, clicks } = await drawn("orders-by-total-discount", "density");
    figureOf(container).focus();
    await userEvent.setup().keyboard("{ArrowRight}{Enter}");
    const [cell] = clicks();
    expect(cell?.kind).toBe("item");
    expect(cell?.values).toEqual([
      { column: "total_bins", from: expect.any(Number), to: expect.any(Number) },
      { column: "discount_bins", from: expect.any(Number), to: expect.any(Number) },
      { column: "count", value: expect.any(Number) },
    ]);
    const widths = cell?.values.flatMap((value) =>
      "from" in value ? [Number(value.to) - Number(value.from)] : [],
    );
    expect(widths).toEqual([20, 4]);
  });

  it("a network's items: a link's own row, and the links a thing's number is of", async () => {
    const { container, clicks } = await drawn("items-between-shops", "network");
    figureOf(container).focus();
    const user = userEvent.setup();
    // Past everything drawn: ten shops and fifteen links.
    for (let step = 0; step < 26; step++) await user.keyboard("{ArrowRight}{Enter}");
    const heard = new Map(
      clicks().map(({ values }) => [
        JSON.stringify(values),
        values.map(({ column }) => column).join(" "),
      ]),
    );
    // Three shops have one link, whose row theirs is; one only receives;
    // six send items and receive some, which no end says but their groups.
    expect([...heard.values()].sort()).toEqual([
      ...Array.from({ length: 15 }, () => "from_shop to_shop sum_items"),
      ...Array.from({ length: 6 }, () => "sum_items"),
      "to_shop sum_items",
    ]);
  });

  it("a brush across a time axis: one range, once the keys let go", async () => {
    const { container, clicks } = await drawn("revenue-by-month", "line");
    figureOf(container).focus();
    const user = userEvent.setup();
    await user.keyboard("{ArrowRight}{Shift>}{ArrowRight}{ArrowRight}");
    expect(clicks()).toEqual([]);
    await user.keyboard("{ArrowRight}{/Shift}");
    expect(clicks()).toHaveLength(1);
    const [range] = clicks();
    expect(range?.kind).toBe("range");
    expect(range?.cause).toBe("keyboard");
    // January 2024 to the start of April 2024: three months, as a half-open range.
    expect(range?.values).toEqual([
      {
        column: "created_at_month",
        from: Date.UTC(2024, 0, 1),
        to: Date.UTC(2024, 3, 1),
      },
    ]);
    expect(range?.anchor.width).toBeGreaterThan(0);
    expect(range?.anchor.height).toBeGreaterThan(0);
  });

  it("a calendar's day of several hours: the whole day and the hours its number counts, from the keyboard", async () => {
    // Monday, January 5, 2026, and the Tuesday after, twelve hours each.
    const monday = Date.UTC(2026, 0, 5);
    const hours = makeResult(
      [
        { name: "hour", displayName: "Hour", baseType: "datetime", unit: "hour" },
        {
          name: "count",
          displayName: "Count",
          baseType: "integer",
          kind: "aggregation",
          additive: true,
        },
      ],
      Array.from({ length: 24 }, (_, index) => [monday + index * 2 * 3_600_000, index + 1]),
    );
    const { container, clicks } = await drawn(hours, "calendar");
    figureOf(container).focus();
    // Home goes to the first cell, the week's first day.
    await userEvent.setup().keyboard("{ArrowRight}{Home}{Enter}");
    expect(clicks()).toEqual([
      expect.objectContaining({
        kind: "item",
        values: [
          { column: "hour", from: monday, to: monday + 86_400_000 },
          {
            column: "count",
            of: Array.from({ length: 12 }, (_, index) => {
              const from = monday + index * 2 * 3_600_000;
              return [{ column: "hour", from, to: from + 3_600_000 }];
            }),
            whole: true,
          },
        ],
        cause: "keyboard",
      }),
    ]);
  });

  it("a timeline's bar: its row, from the keyboard", async () => {
    const day = (date: number) => Date.UTC(2026, 0, date);
    const work = makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string", kind: "raw" },
        { name: "started_at", displayName: "Started at", baseType: "datetime", kind: "raw" },
        { name: "ended_at", displayName: "Ended at", baseType: "datetime", kind: "raw" },
      ],
      [
        ["Design", day(1), day(9)],
        ["Data", day(12), day(20)],
      ],
    );
    const { container, clicks } = await drawn(work, "timeline");
    figureOf(container).focus();
    await userEvent.setup().keyboard("{ArrowRight}{Home}{Enter}");
    expect(clicks()).toHaveLength(1);
    expect(clicks()[0]?.values).toContainEqual({ column: "team", value: "Design" });
    expect(clicks()[0]?.values).toContainEqual({ column: "started_at", value: day(1) });
  });

  it("an arrow from one number to another: its name and the number after, from the keyboard", async () => {
    const count = { baseType: "integer", kind: "aggregation", additive: true } as const;
    const moves = makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string" },
        { name: "last_year", displayName: "Last year", ...count },
        { name: "this_year", displayName: "This year", ...count },
      ],
      [
        ["Design", 4, 9],
        ["Data", 12, 7],
      ],
    );
    const { container, clicks } = await drawn(moves, "change");
    figureOf(container).focus();
    await userEvent.setup().keyboard("{ArrowRight}{Home}{Enter}");
    expect(clicks()).toHaveLength(1);
    expect(clicks()[0]?.values).toEqual([
      { column: "team", value: "Design" },
      { column: "this_year", value: 9 },
    ]);
  });

  it("a table's cell: its value, anchored where the pointer was", async () => {
    const { container, clicks } = await drawn("orders", "table");
    const cell = [...container.querySelectorAll("[role=gridcell]")].find(
      (element) => element.textContent === "Toys",
    );
    if (cell === undefined) throw new Error("No cell reads Toys.");
    clickAt(cell, 120, 48);
    expect(clicks()).toEqual([
      {
        kind: "cell",
        values: [{ column: "product__category", value: "Toys" }],
        anchor: { x: 120, y: 48, width: 0, height: 0 },
        cause: "pointer",
      },
    ]);
  });

  it("a pivot's cell: its row's value, its column's, and the measure", async () => {
    const { container, clicks } = await drawn("category-status", "pivot");
    const cells = [...container.querySelectorAll("[role=gridcell]")];
    // The first row: Kitchen, then Delivered's count and revenue.
    expect(cells.slice(0, 3).map((cell) => cell.textContent)).toEqual([
      "Kitchen",
      "1,944",
      "119,067.50",
    ]);
    const revenue = cells[2];
    if (revenue === undefined) throw new Error("No pivot cell.");
    clickAt(revenue, 300, 60);
    expect(clicks()).toEqual([
      {
        kind: "cell",
        values: [
          { column: "product__category", value: "Kitchen" },
          { column: "status", value: "Delivered" },
          { column: "sum_total", value: 119067.5 },
        ],
        anchor: { x: 300, y: 60, width: 0, height: 0 },
        cause: "pointer",
      },
    ]);
  });

  it("a tile: the value it shows, by pointer and by Enter", async () => {
    const { container, clicks } = await drawn("total-revenue", "number");
    const tile = container.querySelector<HTMLElement>(".viz-tile[role=button]");
    if (tile === null) throw new Error("The tile is not a button.");
    expect(tile.getAttribute("aria-label")).toBe("Sample: Sum of Total 1,368,253.10");
    const user = userEvent.setup();
    await user.click(tile);
    tile.focus();
    await user.keyboard("{Enter}");
    const values = [{ column: "sum_total", value: 1368253.1 }];
    expect(clicks()).toEqual([
      { kind: "tile", values, anchor: expect.any(Object), cause: "pointer" },
      { kind: "tile", values, anchor: { x: 0, y: 0, width: 640, height: 400 }, cause: "keyboard" },
    ]);
  });

  it("nothing is clickable without a callback", async () => {
    const result = sample("total-revenue")?.result();
    if (result === undefined) throw new Error("No sample.");
    const onRender = vi.fn();
    const view = renderWithRegistry(
      <Visualization
        run={{ status: "done", result }}
        type="number"
        settings={{}}
        onRender={onRender}
      />,
    );
    await waitFor(() => expect(onRender).toHaveBeenCalled());
    expect(view.container.querySelector("[role=button]")).toBeNull();
  });
});

/**
 * The page says which clicks it takes, for the values a target stands for:
 * one it takes nothing for is not reported, and shows no pointer.
 */
describe("which clicks are taken", () => {
  useBoxes();

  /** Moves the pointer across the chart, a frame drawn at each place, until `seen`; whether it was. */
  async function pointerAcross(container: HTMLElement, seen: () => boolean): Promise<boolean> {
    const figure = figureOf(container);
    for (let x = 20; x < 640; x += 20) {
      for (let y = 380; y > 0; y -= 20) {
        fireEvent.pointerMove(figure, { clientX: x, clientY: y, pointerType: "mouse" });
        await new Promise((resolve) => requestAnimationFrame(resolve));
        if (seen()) return true;
      }
    }
    return false;
  }

  /** Whether the pointer cursor shows: Herceg sets it on the elements of its own that take the pointer. */
  function pointerShows(container: HTMLElement): boolean {
    const box = container.querySelector<HTMLElement>(".viz-chart");
    if (box === null) throw new Error("No chart box.");
    return [box, ...box.querySelectorAll<HTMLElement>("*")].some(
      (element) => element.style.cursor === "pointer",
    );
  }

  it("a chart's item the page takes nothing for reports no click", async () => {
    const asked: unknown[] = [];
    const { container, clicks } = await drawn("orders-by-status", "bar", (values) => {
      asked.push(values);
      return false;
    });
    figureOf(container).focus();
    await userEvent.setup().keyboard("{ArrowRight}{Enter}");
    expect(clicks()).toEqual([]);
    expect(asked).toContainEqual([
      { column: "status", value: "Delivered" },
      { column: "count", value: 9412 },
    ]);
  });

  it.each([
    { click: "taken", takes: true },
    { click: "not taken", takes: false },
  ])("over an item whose click is $click, the pointer shows: $takes", async ({ takes }) => {
    const asked = vi.fn<TakesClick>(() => takes);
    const { container } = await drawn("orders-by-status", "bar", asked);
    // What takes the pointer is loaded as it first moves, and what finds the item under it after
    // that: until the page has been asked about one, a chart that shows nothing has said nothing.
    await waitFor(async () => {
      expect(await pointerAcross(container, () => asked.mock.calls.length > 0)).toBe(true);
    });
    expect(await pointerAcross(container, () => pointerShows(container))).toBe(takes);
  });

  it("the keyboard's cursor says Enter acts only where the click is taken", async () => {
    /** What the chart says of the item the keyboard's cursor comes to. */
    const said = async (takes: boolean) => {
      const { container } = await drawn("orders-by-status", "bar", () => takes);
      figureOf(container).focus();
      await userEvent.setup().keyboard("{ArrowRight}");
      const words = () =>
        [...container.querySelectorAll("[aria-live]")].map((one) => one.textContent).join(" ");
      await waitFor(() => expect(words()).toContain("Delivered"));
      return words();
    };
    expect(await said(true)).toContain("Press Enter to activate.");
    expect(await said(false)).not.toContain("Press Enter to activate.");
  });

  // The page takes a group's number and no one city's, so only a group can show it acts:
  // each region has two cities, so a click on one never names a city beside it.
  it.each([
    { type: "tree", group: "Total" },
    { type: "tree", group: "North" },
    { type: "treemap", group: "North" },
  ])(
    "a $type's group of several rows, $group, shows the pointer and says Enter acts",
    async ({ type, group }) => {
      const isGroup: TakesClick = (values) =>
        !values.some(({ column }) => column === "city") &&
        values.some((value) => "of" in value) &&
        values.some((value) => "value" in value && value.value === "North") === (group === "North");
      const { container, clicks } = await drawn(cities(), type, isGroup);
      await waitFor(async () => {
        expect(await pointerAcross(container, () => pointerShows(container))).toBe(true);
      });
      figureOf(container).focus();
      const user = userEvent.setup();
      const words = () =>
        [...container.querySelectorAll("[aria-live]")].map((one) => one.textContent).join(" ");
      for (let step = 0; step < 8 && !words().includes("Press Enter to activate."); step++) {
        await user.keyboard("{ArrowRight}");
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      expect(words()).toContain(group);
      expect(words()).toContain("Press Enter to activate.");
      await user.keyboard("{Enter}");
      expect(clicks()).toHaveLength(1);
    },
  );

  it("the pointer reads an item's rows only where its groups do not say enough, once", async () => {
    const result = cities();
    const { drawing } = await drawVisualization(
      registry,
      result,
      { type: "tree", settings: {} },
      {
        timeZone: "UTC",
        locale: "en-US",
        width: 640,
        height: 400,
        mode: "interactive",
        theme: "light",
      },
    );
    if (drawing.kind !== "chart") throw new Error("not a chart");
    const { table } = drawing.marks.tree ?? {};
    if (table === undefined) throw new Error("no tree");
    const reads = { North: 0, Total: 0 };
    const item = (name: keyof typeof reads, positions: number[], groups: object[]) =>
      ({
        kind: "item",
        mark: 0,
        markId: "tree",
        item: name,
        panel: "",
        provenance: { groups, condition: null },
        rows: () => {
          reads[name]++;
          return { table, positions: Uint32Array.from(positions) };
        },
      }) as unknown as Parameters<ReturnType<typeof takenItems>>[0];
    const north = item("North", [0, 1], [{ field: "region", value: "North" }]);
    const total = item("Total", [0, 1, 2, 3], []);
    const over = takenItems({ result, drawing });
    expect([north, north, total, total].map(over)).toEqual([true, true, true, true]);
    expect(reads).toEqual({ North: 0, Total: 1 });
    // A page that takes no number whose groups it is not told, as a drill of a period's: the rows say them.
    const takes: TakesClick = (values) =>
      values.every((value) => !("of" in value) || value.of === undefined || value.of.length > 0);
    const asked = takenItems({ result, drawing, takes });
    expect([north, north, total].map(asked)).toEqual([true, true, true]);
    expect(reads).toEqual({ North: 1, Total: 2 });
    expect(takenValues({ target: north }, { result, drawing, takes })).not.toBeNull();
  });

  it("a tile whose click is not taken is no button", async () => {
    const { container } = await drawn("total-revenue", "number", () => false);
    expect(container.querySelector("[role=button]")).toBeNull();
    expect(container.querySelector(".viz-tile")).not.toBeNull();
  });

  it("a table's cell whose click is not taken reports nothing", async () => {
    const { container, clicks } = await drawn("orders", "table", () => false);
    const cell = [...container.querySelectorAll("[role=gridcell]")].find(
      (element) => element.textContent === "Toys",
    );
    if (cell === undefined) throw new Error("No cell reads Toys.");
    clickAt(cell, 120, 48);
    expect(clicks()).toEqual([]);
  });
});
