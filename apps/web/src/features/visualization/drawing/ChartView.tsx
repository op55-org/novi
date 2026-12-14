import { Chart } from "@herceg/react";
import type { ResultSet } from "@novi/core";
import { type ChartDrawing, type Notice, omissionNotices } from "@novi/viz";
import type { ChartEvents, ClickablePredicate, Chart as HercegChart } from "herceg";
import { type KeyboardEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { watchCoverage } from "../../../ui/floating.tsx";
import type { TakesClick, VisualizationClickEvent } from "../contracts.ts";
import { pointAt, rectOf, within } from "./anchor.ts";
import { causeOf, clickEvent, takenValues } from "./clicks.ts";
import { DrawFailure } from "./DrawFailure.tsx";

export interface ChartViewProps {
  drawing: ChartDrawing;
  onBaseMapFailure: (reason: "load" | "layout") => void;
  result: ResultSet;
  /** The chart's accessible name: the question's. */
  label: string | undefined;
  onClick: ((event: VisualizationClickEvent) => void) | undefined;
  /** Which clicks `onClick` hears; a target whose click is not heard shows no pointer. */
  takesClick?: TakesClick | undefined;
  onRender: ((omissions?: Notice[]) => void) | undefined;
}

/** Brushing selects along x, and only where the drawing says a brush means something. */
const BRUSH = { brush: "x" } as const;

/**
 * A chart drawing in Herceg's React chart, filling its box. Its options and
 * marks are the drawing's; Herceg compares them by value, so a drawing made
 * again with the same options leaves the chart as it is. Herceg follows the
 * box's size itself, reducing lines to its pixels and choosing its renderer.
 */
export function ChartView({
  drawing,
  onBaseMapFailure,
  result,
  label,
  onClick,
  takesClick,
  onRender,
}: ChartViewProps) {
  const chart = useRef<HercegChart | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  // A keyboard brush's range, reported once Shift is let go.
  const pendingRange = useRef<(() => void) | null>(null);
  const [failure, setFailure] = useState<{ error: unknown; drawing: ChartDrawing } | null>(null);
  const { marks, ...options } = drawing.options;
  // Dashboards prepare nearby cards. Wait for the viewer before mounting
  // a tiled chart. After that Herceg tracks the viewport and document
  // itself, but only the page knows which charts a dialog or drawer covers.
  const tiled = !!options.basemap && failure?.drawing !== drawing;
  const [seen, setSeen] = useState(false);
  if (seen && !tiled) setSeen(false);
  const waiting = tiled && !seen;
  useLayoutEffect(() => {
    const element = box.current;
    if (!tiled || !element) return;
    if (!waiting) return watchCoverage(element, (covered) => chart.current?.setCovered(covered));
    let visible = typeof IntersectionObserver === "undefined";
    let covered = true;
    const show = () => {
      if (visible && !document.hidden && !covered) setSeen(true);
    };
    const stop = watchCoverage(element, (next) => {
      covered = next;
      show();
    });
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(
            ([entry]) => {
              visible =
                !!entry?.isIntersecting &&
                entry.intersectionRect.width > 0 &&
                entry.intersectionRect.height > 0;
              show();
            },
            { threshold: Number.EPSILON },
          );
    observer?.observe(element);
    document.addEventListener("visibilitychange", show);
    return () => {
      stop();
      observer?.disconnect();
      document.removeEventListener("visibilitychange", show);
    };
  }, [tiled, waiting]);
  const brushes = drawing.brush !== undefined && onClick !== undefined;
  const context = { result, drawing, takes: takesClick };

  // Herceg names a chart without a drawn title "Chart"; in the page the card
  // draws the title, so the figure takes the question's name instead.
  const name = () => {
    const root = chart.current?.root;
    if (root && label && root.getAttribute("aria-label") !== label) {
      root.setAttribute("aria-label", label);
    }
  };
  useLayoutEffect(name);
  // Herceg shows the pointer over the items whose click the page takes (a
  // drill, a filter), and the keyboard's cursor says Enter acts on them.
  // What the page takes is asked when the pointer or the keyboard comes to
  // an item: `takesClick` keeps its reference while what it reads changes,
  // and Herceg asks again when the drawing changes.
  const clickable = useMemo((): ClickablePredicate | undefined => {
    if (onClick === undefined) return undefined;
    return (target) => takenValues({ target }, { result, drawing, takes: takesClick }) !== null;
  }, [onClick, result, drawing, takesClick]);
  const interaction = useMemo(
    () =>
      brushes || clickable !== undefined
        ? {
            ...options.interaction,
            ...(brushes ? BRUSH : {}),
            ...(clickable === undefined ? {} : { clickable }),
          }
        : options.interaction,
    [options.interaction, brushes, clickable],
  );

  if (waiting) return <div ref={box} className="viz-chart" />;
  if (failure !== null && failure.drawing === drawing) {
    return <DrawFailure error={failure.error} />;
  }

  const handleClick = (event: ChartEvents["click"]) => {
    if (onClick === undefined) return;
    const root = chart.current?.root;
    const target = event.target;
    const reported = clickEvent(
      "item",
      { target },
      context,
      () => {
        if (root === undefined) return pointAt(0, 0);
        if (event.pointer) return within(root, pointAt(event.pointer.x, event.pointer.y));
        if (target?.kind === "item") return within(root, target.box);
        return rectOf(root);
      },
      causeOf(event.cause),
    );
    if (reported) onClick(reported);
  };

  const handleSelect = (event: ChartEvents["select"]) => {
    if (event.phase === "cancel") pendingRange.current = null;
    if (onClick === undefined || event.phase !== "commit") return;
    const selection = event.selection;
    if (selection?.kind !== "brush" || !selection.x) {
      pendingRange.current = null;
      return;
    }
    const [from, to] = selection.x;
    const root = chart.current?.root;
    const report = () => {
      const reported = clickEvent(
        "range",
        { kind: "brush", from, to },
        context,
        () => {
          const handle = chart.current;
          if (handle === null || root === undefined) return pointAt(0, 0);
          const plot = handle.getPanels()[0]?.plot;
          const left = handle.toPixel(Math.min(from, to), { axis: "x" });
          const right = handle.toPixel(Math.max(from, to), { axis: "x" });
          if (plot === undefined || left === undefined || right === undefined) return rectOf(root);
          return within(root, { x: left, y: plot.y, width: right - left, height: plot.height });
        },
        causeOf(event.cause),
      );
      if (reported) onClick(reported);
    };
    // Shift with the arrow keys widens a range a step at a time, and Herceg
    // commits each step; the range is reported once, when Shift is let go,
    // as a pointer's brush is when the button is released.
    if (causeOf(event.cause) === "keyboard") pendingRange.current = report;
    else {
      pendingRange.current = null;
      report();
    }
  };

  const handleKeyUp = (event: KeyboardEvent) => {
    if (event.key !== "Shift") return;
    const report = pendingRange.current;
    pendingRange.current = null;
    report?.();
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys are the chart's (its figure has the focus); this only hears Shift let go after a keyboard brush.
    <div ref={box} className="viz-chart" onKeyUp={brushes ? handleKeyUp : undefined}>
      <Chart
        // A viewport belongs to its projection. Refit when changing layers.
        key={options.basemap ? "tiles" : "plain"}
        {...options}
        marks={marks}
        ref={chart}
        className="viz-chart__chart"
        style={{ width: "100%", height: "100%" }}
        errorMode={options.basemap ? "inline" : "throw"}
        interaction={interaction}
        onClick={onClick ? handleClick : undefined}
        onSelect={brushes ? handleSelect : undefined}
        onRender={() => {
          name();
          const report = chart.current?.getOmissions();
          onRender?.(report ? omissionNotices(report, drawing, result, t) : []);
        }}
        onError={(error) => {
          // The React adapter rethrows even recoverable layer errors in
          // "throw" mode. A tile failure needs a redraw, not a boundary.
          if (options.basemap && (error.path === "basemap" || error.path?.startsWith("basemap."))) {
            if (error.code === "load-failed") return onBaseMapFailure("load");
            if (error.code === "layout-failed") return onBaseMapFailure("layout");
          }
          setFailure({ error, drawing });
        }}
      />
    </div>
  );
}
