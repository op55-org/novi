import { makeResult } from "@novi/viz/fixtures";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { DrillMenu, type MenuReturn, menuReturn } from "../../src/features/drills/index.ts";
import {
  Visualization,
  type VisualizationClickEvent,
} from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/** One bar, as wide as a bar gets, about the middle of its plot. */
const ONE_BAR = makeResult(
  [
    { name: "status", displayName: "Status", baseType: "string" },
    { name: "count", displayName: "Count", baseType: "integer", kind: "aggregation" },
  ],
  [["Delivered", 9412]],
);
const ON_THE_BAR = { x: 340, y: 250 };

/** A chart whose clicks open the menu, as a question's and a dashboard's do, beside a button. */
function Page({
  onAction,
  onRender,
  onTable,
}: {
  onAction: () => void;
  onRender: () => void;
  onTable: () => void;
}) {
  const [clicked, setClicked] = useState<{
    event: VisualizationClickEvent;
    returnTo: MenuReturn | null;
  } | null>(null);
  return (
    <>
      <button type="button" onClick={onTable}>
        Table
      </button>
      <Visualization
        run={{ status: "done", result: ONE_BAR }}
        type="bar"
        settings={{}}
        label="Orders"
        onClick={(event) => setClicked({ event, returnTo: menuReturn(event.cause) })}
        onRender={onRender}
      />
      <DrillMenu
        drills={clicked ? [] : null}
        actions={[{ label: "Filter by Delivered", onSelect: onAction }]}
        anchor={clicked?.event.anchor ?? null}
        onDrill={() => {}}
        onClose={() => setClicked(null)}
        returnTo={clicked?.returnTo ?? null}
      />
    </>
  );
}

async function drawn() {
  const onAction = vi.fn();
  const onRender = vi.fn();
  const onTable = vi.fn();
  const { container } = renderWithRegistry(
    <Page onAction={onAction} onRender={onRender} onTable={onTable} />,
  );
  await waitFor(() => expect(onRender).toHaveBeenCalled());
  const figure = container.querySelector<HTMLElement>("[role=figure]");
  const svg = figure?.querySelector("svg");
  if (!figure || !svg) throw new Error("No chart was drawn.");
  // What finds the item under a click loads with the first one, which the
  // page hears late; every later click is heard as it is made.
  tap(svg, ON_THE_BAR);
  await waitFor(() => expect(menu()).not.toBeNull());
  await settled();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(menu()).toBeNull());
  const table = finger(screen.getByRole("button", { name: "Table" }), { x: 20, y: 10 }, 7);
  return { figure, svg, onAction, onTable, table };
}

interface Point {
  x: number;
  y: number;
}

/**
 * A finger as a browser sends it: the pointer's events and the touch's,
 * which name it by numbers of their own; then, unless the touch's end was
 * prevented, a mouse's at the same place, whose press moves the focus to
 * what is under it. `pointerUp` and `touchEnd` are apart, as two fingers
 * lifted at once send both pointers' before either touch's.
 */
function finger(element: Element, { x, y }: Point, number = 0) {
  const at = { clientX: x, clientY: y, button: 0 };
  const pointer = { ...at, pointerId: 20 + number, pointerType: "touch" };
  const touch = { changedTouches: [{ identifier: number, target: element, ...at }] as never };
  return {
    land() {
      fireEvent.pointerDown(element, pointer);
      fireEvent.touchStart(element, touch);
    },
    pointerUp: () => fireEvent.pointerUp(element, pointer),
    /** Whether the browser goes on to the mouse's events. */
    touchEnd(focuses?: HTMLElement): boolean {
      if (!fireEvent.touchEnd(element, touch)) return false;
      if (fireEvent.mouseDown(element, at)) act(() => focuses?.focus());
      fireEvent.mouseUp(element, at);
      fireEvent.click(element, at);
      return true;
    },
  };
}

function tap(element: Element, at: Point, focuses?: HTMLElement, number = 0) {
  const own = finger(element, at, number);
  own.land();
  own.pointerUp();
  own.touchEnd(focuses);
}

const menu = () => screen.queryByRole("menu", { name: "Explore this value" });
/** Past the timers a menu is closed or readied in. */
const settled = () => act(() => new Promise<void>((done) => setTimeout(done, 20)));

describe("the menu a click on a chart opens", () => {
  useBoxes();

  it("stays open after the tap that opened it, and holds the focus", async () => {
    const { figure, svg } = await drawn();
    tap(svg, ON_THE_BAR, figure);
    await settled();
    expect(menu()).not.toBeNull();
    expect(menu()?.contains(document.activeElement)).toBe(true);
  });

  it("takes the next tap: on an entry, which it chooses", async () => {
    const { figure, svg, onAction } = await drawn();
    tap(svg, ON_THE_BAR, figure);
    await settled();
    expect(onAction).not.toHaveBeenCalled();
    tap(screen.getByRole("menuitem", { name: "Filter by Delivered" }), ON_THE_BAR);
    expect(onAction).toHaveBeenCalledOnce();
  });

  // A finger rests on a button while the menu opens some other way: lifted,
  // it presses the button.
  it.each([
    ["the keyboard", (figure: HTMLElement) => act(() => figure.focus()), "keyboard"],
    ["a mouse", () => {}, "mouse"],
    ["a pen", () => {}, "pen"],
  ] as const)(
    "leaves a finger already down its press where %s opens it",
    async (_by, ready, by) => {
      const { figure, svg, onTable, table } = await drawn();
      table.land();
      ready(figure);
      if (by === "keyboard") {
        fireEvent.keyDown(figure, { key: "ArrowRight" });
        fireEvent.keyDown(figure, { key: "Enter" });
      } else {
        const at = { clientX: ON_THE_BAR.x, clientY: ON_THE_BAR.y, button: 0 };
        fireEvent.pointerDown(svg, { ...at, pointerId: 1, pointerType: by });
        fireEvent.pointerUp(svg, { ...at, pointerId: 1, pointerType: by });
        fireEvent.click(svg, at);
      }
      await waitFor(() => expect(menu()).not.toBeNull());
      table.pointerUp();
      expect(table.touchEnd()).toBe(true);
      expect(onTable).toHaveBeenCalledOnce();
    },
  );

  it("ends the tap that opened it alone, whichever finger is lifted first", async () => {
    const { figure, svg, onTable, table } = await drawn();
    // Lifted after the tap.
    table.land();
    tap(svg, ON_THE_BAR, figure);
    await settled();
    expect(menu()).not.toBeNull();
    table.pointerUp();
    expect(table.touchEnd()).toBe(true);
    expect(onTable).toHaveBeenCalledOnce();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(menu()).toBeNull());
    // Lifted with it, and ended before it.
    const bar = finger(svg, ON_THE_BAR);
    table.land();
    bar.land();
    bar.pointerUp();
    table.pointerUp();
    expect(menu()).not.toBeNull();
    expect(table.touchEnd()).toBe(true);
    expect(onTable).toHaveBeenCalledTimes(2);
    expect(bar.touchEnd(figure)).toBe(false);
  });

  it("ends no later tap by the number the first had", async () => {
    const { figure, svg, onTable, table } = await drawn();
    tap(svg, ON_THE_BAR, figure, 7);
    await settled();
    expect(menu()).not.toBeNull();
    table.land();
    table.pointerUp();
    expect(table.touchEnd()).toBe(true);
    expect(onTable).toHaveBeenCalledOnce();
  });

  it("closes on a tap elsewhere", async () => {
    const { figure, svg } = await drawn();
    tap(svg, ON_THE_BAR, figure);
    await settled();
    tap(document.body, { x: 1, y: 1 });
    await settled();
    expect(menu()).toBeNull();
  });

  it("closes where the focus goes elsewhere later", async () => {
    const { figure, svg } = await drawn();
    tap(svg, ON_THE_BAR, figure);
    await settled();
    act(() => figure.focus());
    await settled();
    expect(menu()).toBeNull();
  });
});
