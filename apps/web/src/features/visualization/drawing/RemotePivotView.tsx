import type { ResultSet } from "@novi/core";
import {
  hercegTheme,
  type PivotDrawing,
  pivotAggregates,
  type ReadingState,
  remotePivotClick,
  remotePivotModelOptions,
  type TableSource,
  tableSource,
} from "@novi/viz";
import type { GridEvents } from "herceg/grid";
import { createRemotePivotGrid, createRemotePivotModel } from "herceg/grid/remote";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../../i18n/index.ts";
import type { TableReads, TakesClick, VisualizationClickEvent } from "../contracts.ts";
import type { ViewDrawer } from "../keptView.ts";
import { clickEvent } from "./clicks.ts";
import { titleIfCut, useClickPlace } from "./GridView.tsx";
import {
  ReadingFooter,
  readingEnded,
  useClicksEnd,
  useLine,
  useReadingModel,
  useWindowReader,
} from "./RemoteGridView.tsx";
import { gridMessages } from "./readingWords.ts";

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
export function RemotePivotView({
  drawing,
  result,
  reads,
  label,
  description,
  onClick,
  takesClick,
  onRender,
}: Props) {
  const [heard, setHeard] = useState<{ source: TableSource; state: ReadingState } | null>(null);
  const { latest, read, phase } = useWindowReader(reads);
  const kept = reads.view;
  const shape = JSON.stringify([
    drawing.rows,
    drawing.pivot,
    drawing.measures.map((m) => m.column),
    drawing.apart,
    drawing.totals,
  ]);
  // Resizing a card can draw it anew without changing the query or its displays.
  const settings = JSON.stringify([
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
  const { model, source } = useMemo(() => {
    const source: TableSource = tableSource({
      columns: result.columns,
      textEquality: result.textEquality,
      sealedColumns: result.sealedColumns,
      only: pivotAggregates(drawing, result),
      pivotKeys: [drawing.rows, drawing.pivot],
      read,
      restart: () => latest.current.refresh(),
      fresh: !result.fromCache,
      onReading: (state) => setHeard({ source, state }),
    });
    const left = kept?.current()?.pivot;
    const model = createRemotePivotModel(
      remotePivotModelOptions(drawing, source, {
        sort: left?.shape === shape ? left.sort : undefined,
        messages: gridMessages(),
      }),
    );
    return { model, source };
  }, [settings, kept, latest, read]);
  useReadingModel(model, source, result);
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
  const line = useLine(model, heard?.source === source ? heard.state : null);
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
    const grid = createRemotePivotGrid(node, {
      model,
      theme: hercegTheme(),
      ariaLabel: label ?? t("Results"),
      ariaDescription: description,
    });
    grid.on("cellClick", (event) => handlers.current.click(event));
    grid.on("render", () => handlers.current.onRender?.());
    return () => grid.destroy();
  }, [model, box, label, description]);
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
