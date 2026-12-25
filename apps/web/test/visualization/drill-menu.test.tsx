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

/** A chart whose clicks open the menu, as a question's and a dashboard's do. */
function Page({ onAction, onRender }: { onAction: () => void; onRender: () => void }) {
  const [clicked, setClicked] = useState<{
    event: VisualizationClickEvent;
    returnTo: MenuReturn | null;
  } | null>(null);
  return (
    <>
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
  const { container } = renderWithRegistry(<Page onAction={onAction} onRender={onRender} />);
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
  return { figure, svg, onAction };
}

/**
 * A finger's tap as a browser sends it: the pointer's events and the
 * touch's, then, unless the touch's end was prevented, a mouse's at the
 * same place, whose press moves the focus to what is under it.
 */
function tap(element: Element, { x, y }: { x: number; y: number }, focuses?: HTMLElement) {
  const at = { clientX: x, clientY: y, button: 0, pointerId: 2, pointerType: "touch" };
  fireEvent.pointerDown(element, at);
  fireEvent.touchStart(element);
  fireEvent.pointerUp(element, at);
  if (!fireEvent.touchEnd(element)) return;
  if (fireEvent.mouseDown(element, at)) act(() => focuses?.focus());
  fireEvent.mouseUp(element, at);
  fireEvent.click(element, at);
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
