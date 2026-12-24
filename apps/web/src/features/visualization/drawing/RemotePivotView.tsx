import type { ResultSet } from "@novi/core";
import { hercegTheme, type PivotDrawing, PivotHeadingMismatch, remotePivotClick } from "@novi/viz";
import type { GridEvents } from "herceg/grid";
import { createRemotePivotGrid } from "herceg/grid/remote";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../../i18n/index.ts";
import type { TableReads, TakesClick, VisualizationClickEvent } from "../contracts.ts";
import { pivotViewShape, type ViewDrawer } from "../keptView.ts";
import { clickEvent } from "./clicks.ts";
import { titleIfCut, useClickPlace } from "./GridView.tsx";
import { type PivotSession, pivotSession } from "./pivotSession.ts";
import { ReadingFooter, readingEnded, useClicksEnd, useLine } from "./RemoteGridView.tsx";

interface Props {
  drawing: PivotDrawing;
  result: ResultSet;
  reads: TableReads;
  label: string | undefined;
  description: string | undefined;
  onClick: ((event: VisualizationClickEvent) => void) | undefined;
  takesClick: TakesClick | undefined;
  onRender: (() => void) | undefined;
}

/** A pivot with one source per shape. A refresh keeps the sort and the place on screen. */
export function RemotePivotView(props: Props) {
  const { reads, result, drawing } = props;
  const kept = reads.view;
  const shape = pivotViewShape(drawing);
  // Resizing a card can draw it anew without changing the query or its displays.
  const settings = JSON.stringify([
    reads.key,
    shape,
    result.columns,
    result.textEquality,
    result.sealedColumns,
    drawing.measures,
    drawing.rowsWidth,
    drawing.sourceFields,
    drawing.locale,
    drawing.timeZone,
  ]);
  const [session, setSession] = useState<PivotSession | null>(null);
  useLayoutEffect(() => {
    const current =
      kept?.pivot?.settings === settings
        ? kept.pivot
        : pivotSession(settings, shape, drawing, result, reads);
    if (kept) kept.pivot = current;
    current.users++;
    setSession(current);
    return () => {
      current.users--;
      // A Strict Mode remount or a handoff can take the same model immediately.
      queueMicrotask(() => {
        if (current.users) return;
        if (kept?.pivot === current) delete kept.pivot;
        current.model.dispose();
      });
    };
  }, [kept, settings]);
  if (session?.settings !== settings) return null;
  return <PivotGrid {...props} session={session} shape={shape} />;
}

function PivotGrid({
  drawing,
  result,
  reads,
  label,
  description,
  onClick,
  takesClick,
  onRender,
  session,
  shape,
}: Props & { session: PivotSession; shape: string }) {
  const kept = reads.view;
  const { model, source, latest } = session;
  const { reading, phase } = useSyncExternalStore(session.subscribe, session.status);
  useLayoutEffect(() => {
    latest.current = reads;
    session.answer(result);
  }, [session, reads, result, latest]);
  useLayoutEffect(() => {
    if (!kept) return;
    const drawer: ViewDrawer = {
      look: () => ({
        over: "[]",
        sort: [],
        groups: null,
        open: [],
        pivot: { shape, sort: model.query.pivot.sort ?? [] },
      }),
      take: ({ pivot }) => {
        if (
          pivot?.shape !== shape ||
          JSON.stringify(pivot.sort) === JSON.stringify(model.query.pivot.sort ?? [])
        )
          return;
        model.setQuery({ ...model.query, pivot: { ...model.query.pivot, sort: pivot.sort } });
      },
    };
    const left = kept.current();
    if (left) drawer.take(left);
    return kept.draw(drawer);
  }, [kept, model, shape]);
  const line = useLine(model, reading);
  useLayoutEffect(() => {
    if (line.error instanceof PivotHeadingMismatch && model.status.error === line.error)
      kept?.mismatch(JSON.stringify([reads.key, shape]), result.runId);
  }, [kept, model, line.error, reads.key, result.runId, shape]);
  const ended = readingEnded(line.error);
  const clicksEnd = useClicksEnd(source, result, ended);
  const { box, onPointerDownCapture, place } = useClickPlace();
  const handlers = useRef({ onRender, click: (_event: GridEvents["cellClick"]) => {} });
  handlers.current = {
    onRender,
    click(event) {
      if (!onClick || ended) return;
      const click = remotePivotClick(model, source, drawing, event);
      if (!click) return;
      const reported = clickEvent(
        "cell",
        click,
        { result, drawing, takes: takesClick },
        () => place(event.cause),
        event.cause,
      );
      if (reported) onClick({ ...reported, ends: clicksEnd() });
    },
  };
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    return session.show(() => {
      const grid = createRemotePivotGrid(node, {
        model,
        theme: hercegTheme(),
        ariaLabel: label ?? t("Results"),
        ariaDescription: description,
      });
      grid.on("cellClick", (event) => handlers.current.click(event));
      grid.on("render", () => handlers.current.onRender?.());
      return () => grid.destroy();
    });
  }, [session, model, box, label, description]);
  return (
    <div className="viz-reading">
      <div className="viz-reading__grid">
        <div
          className="viz-grid"
          data-kind="reading"
          ref={box}
          onPointerDownCapture={onPointerDownCapture}
          onPointerOver={titleIfCut}
        />
      </div>
      <ReadingFooter
        line={line}
        phase={phase}
        timeZone={result.timeZone}
        onRefresh={() => latest.current.refresh()}
      />
    </div>
  );
}
