import type { ResultSet } from "@novi/core";
import {
  drawingColors,
  type ElementDrawing,
  type ElementInput,
  type ElementRenderer,
  type ElementView as MountedView,
} from "@novi/viz";
import { useLayoutEffect, useRef, useState } from "react";
import { locale } from "../../../i18n/index.ts";
import { useLatest } from "../../../ui/refs.ts";
import type { TakesClick, VisualizationClickEvent } from "../contracts.ts";
import { clickEvent } from "./clicks.ts";
import { DrawFailure } from "./DrawFailure.tsx";

export interface ElementViewProps {
  drawing: ElementDrawing;
  /** The complete settings the drawing was made with. */
  settings: unknown;
  result: ResultSet;
  /** The box's size, which the drawing was made for. */
  size: { width: number; height: number };
  /** The drawing's accessible name: the question's. */
  label: string | undefined;
  onClick: ((event: VisualizationClickEvent) => void) | undefined;
  takesClick?: TakesClick | undefined;
  onRender: (() => void) | undefined;
  /**
   * The id of the notice beside the drawing (what it does not show, and
   * settings drawn otherwise), which describes a drawing that writes no
   * description of its own.
   */
  describedBy?: string | undefined;
}

/** The page's colors, as variables that follow light and dark mode. */
const COLORS = drawingColors("auto");

/**
 * A visualization that draws itself (`ElementDrawing`), in an element that
 * fills the box. The renderer mounts once; later drawings of the same
 * renderer update it, and another renderer (another visualization) is
 * mounted in its place. What it reports as clicks becomes the page's click
 * event, as a chart item's does.
 */
export function ElementView({
  drawing,
  settings,
  result,
  size,
  label,
  onClick,
  takesClick,
  onRender,
  describedBy,
}: ElementViewProps) {
  const box = useRef<HTMLElement>(null);
  const mounted = useRef<{ renderer: ElementRenderer; view: MountedView } | null>(null);
  const [failure, setFailure] = useState<{ error: unknown; drawing: ElementDrawing } | null>(null);
  const latestClick = useLatest({ onClick, takesClick });
  const clickable = onClick !== undefined;
  const { width, height } = size;
  const failed = failure !== null && failure.drawing === drawing;

  useLayoutEffect(() => {
    const element = box.current;
    if (element === null || failed) return;
    const input: ElementInput = {
      result,
      settings,
      width,
      height,
      colors: COLORS,
      timeZone: result.timeZone,
      locale: locale(),
      onClick: clickable
        ? (report) => {
            const { onClick: heard, takesClick: takes } = latestClick.current;
            const event = clickEvent(
              "item",
              { kind: "element", values: report.values },
              { result, drawing, takes },
              () => report.at,
              report.cause,
            );
            if (event) heard?.(event);
          }
        : undefined,
    };
    try {
      const current = mounted.current;
      if (current !== null && current.renderer === drawing.renderer) {
        current.view.update(input);
      } else {
        unmount(mounted.current);
        mounted.current = null;
        element.replaceChildren();
        mounted.current = {
          renderer: drawing.renderer,
          view: drawing.renderer.mount(element, input),
        };
      }
      onRender?.();
    } catch (error) {
      unmount(mounted.current);
      mounted.current = null;
      setFailure({ error, drawing });
    }
  }, [drawing, settings, result, width, height, clickable, failed, onRender]);

  // Taken down when the view goes; strict mode's second mount mounts again.
  useLayoutEffect(
    () => () => {
      unmount(mounted.current);
      mounted.current = null;
    },
    [],
  );

  if (failed) return <DrawFailure error={failure.error} />;
  return (
    <figure className="viz-element" ref={box} aria-label={label} aria-describedby={describedBy} />
  );
}

/** Destroys a mounted view; a renderer's error in leaving is not the page's. */
function unmount(mounted: { view: MountedView } | null): void {
  try {
    mounted?.view.destroy();
  } catch {
    // What it left behind goes with the element.
  }
}
