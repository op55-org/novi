import "./editGrid.css";
import { type ReactNode, useCallback, useMemo, useRef } from "react";
import {
  type EventCallback,
  GridLayout,
  type Layout,
  type LayoutItem,
  noCompactor,
  useContainerWidth,
  verticalCompactor,
} from "react-grid-layout";
import { useLatest } from "../../../ui/refs.ts";
import { type Box, COLUMNS, GAP, ROW_HEIGHT } from "../layout.ts";
import { wholeTitles } from "./ViewGrid.tsx";

/**
 * The grid while editing: cards dragged by their header and resized from
 * their edges and corner, snapping to the schema's grid, other cards moving
 * down to make room, and a guide where a card will land. This is the only
 * module that knows the grid library; what it reports is Novi's layout, in
 * the schema's units, once a drag or a resize ends.
 *
 * A dashboard whose cards are packed to the top stays packed: a gap a move
 * leaves closes. One laid out with gaps of its own keeps them, cards moving
 * only to make room, so entering the editor moves nothing.
 *
 * A card's drawing is kept while its frame moves: dragging moves the frame
 * alone, and while a card is resized its content keeps the size it had, so
 * a chart is drawn again once, at its new size, when it is dropped.
 */

export interface EditGridItem extends Box {
  id: string;
  minW: number;
  minH: number;
}

export interface EditGridProps {
  items: readonly EditGridItem[];
  /** Draws a card; the element gets the grid's position. */
  renderItem: (id: string) => ReactNode;
  /** The cards' boxes after a drag or a resize ends. */
  onLayout: (boxes: (Box & { id: string })[]) => void;
  /** Whether cards are kept packed to the top (see `EditorState.packed`). */
  packed: boolean;
}

/** What the drag handle is: a card's header, not the buttons in it. */
const HANDLE = ".dash-card__header";
const CANCEL = "button, a, input, textarea, select, [role='menu']";

/** Default export: the editor grid is loaded with the editor, not with the page. */
export default function EditGrid({ items, renderItem, onLayout, packed }: EditGridProps) {
  const { width, containerRef, mounted } = useContainerWidth({ measureBeforeMount: true });
  const layout = useMemo<Layout>(
    () =>
      items.map(
        (item): LayoutItem => ({
          i: item.id,
          x: item.x,
          y: item.y,
          w: item.w,
          h: item.h,
          minW: item.minW,
          minH: item.minH,
        }),
      ),
    [items],
  );
  const compactor = packed ? verticalCompactor : noCompactor;
  const latest = useLatest(onLayout);

  // While a card is resized, its content keeps its size, so its chart is not drawn at every step.
  const frozen = useRef<HTMLElement | null>(null);
  const onResizeStart = useCallback<EventCallback>(
    (_layout, _old, _item, _placeholder, _event, element) => {
      const body = element?.querySelector<HTMLElement>("[data-card-body]");
      if (!body) return;
      const rect = body.getBoundingClientRect();
      body.style.width = `${rect.width}px`;
      body.style.height = `${rect.height}px`;
      body.style.flex = "none";
      frozen.current = body;
    },
    [],
  );
  const report = useCallback<EventCallback>((next) => {
    latest.current(
      next.map((item) => ({ id: item.i, x: item.x, y: item.y, w: item.w, h: item.h })),
    );
  }, []);
  const onResizeStop = useCallback<EventCallback>(
    (next, oldItem, newItem, placeholder, event, element) => {
      report(next, oldItem, newItem, placeholder, event, element);
      const body = frozen.current;
      frozen.current = null;
      // Released after the new size is laid out: the chart is drawn again once, at that size.
      requestAnimationFrame(() => {
        if (!body) return;
        body.style.width = "";
        body.style.height = "";
        body.style.flex = "";
      });
    },
    [report],
  );

  return (
    <div ref={containerRef} className="dash-edit-grid" onPointerOver={wholeTitles}>
      {mounted ? (
        <GridLayout
          width={width}
          layout={layout}
          gridConfig={{
            cols: COLUMNS,
            rowHeight: ROW_HEIGHT,
            margin: [GAP, GAP],
            containerPadding: [0, 0],
          }}
          dragConfig={{ enabled: true, handle: HANDLE, cancel: CANCEL, threshold: 4 }}
          resizeConfig={{ enabled: true, handles: ["se", "e", "s"] }}
          compactor={compactor}
          onDragStop={report}
          onResizeStart={onResizeStart}
          onResizeStop={onResizeStop}
        >
          {items.map((item) => (
            <div key={item.id} className="dash-edit-grid__item" data-card-id={item.id}>
              {renderItem(item.id)}
            </div>
          ))}
        </GridLayout>
      ) : null}
    </div>
  );
}
