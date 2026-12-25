import type { ResultSet } from "@novi/core";
import {
  type PivotDrawing,
  PivotHeadingMismatch,
  pivotAggregates,
  ReadingPivotModel,
  type ReadingState,
  ReadingTooLarge,
  remotePivotModelOptions,
  tableSource,
} from "@novi/viz";
import type { RunPhase } from "../../runs/index.ts";
import type { TableReads } from "../contracts.ts";
import { windowReader } from "./RemoteGridView.tsx";
import { gridMessages } from "./readingWords.ts";

interface Status {
  phase: RunPhase | null;
  reading: ReadingState | null;
}

/** The card and its expanded view share the model, its blocks and their progress. */
export type PivotSession = ReturnType<typeof pivotSession>;

/** One model per table and drawing. Only the top grid sets its viewport. */
export function pivotSession(
  settings: string,
  shape: string,
  drawing: PivotDrawing,
  result: ResultSet,
  reads: TableReads,
) {
  const latest = { current: reads };
  let status: Status = { phase: null, reading: null };
  const listeners = new Set<() => void>();
  const update = (change: Partial<Status>) => {
    status = { ...status, ...change };
    for (const listener of listeners) listener();
  };
  const source = tableSource({
    columns: result.columns,
    textEquality: result.textEquality,
    sealedColumns: result.sealedColumns,
    only: pivotAggregates(drawing, result),
    pivotKeys: [drawing.rows, drawing.pivot],
    read: windowReader(latest, (phase) => update({ phase })),
    restart: () => latest.current.refresh(),
    fresh: !result.fromCache,
    onReading: (reading) => update({ reading }),
  });
  const left = reads.view?.current()?.pivot;
  const model = new ReadingPivotModel(
    remotePivotModelOptions(drawing, source, {
      sort: left?.shape === shape ? left.sort : undefined,
      messages: gridMessages(),
    }),
  );
  const views: (() => () => void)[] = [];
  let hide: (() => void) | undefined;
  // What becomes of each reading is told here, once for the card and its expanded view.
  const axes = JSON.stringify([reads.key, shape]);
  let drew: string | undefined;
  let telling: ReturnType<typeof setTimeout> | undefined;
  const tell = () => {
    const { error } = model.status;
    const { view } = latest.current;
    if (error instanceof PivotHeadingMismatch) view?.lost(axes, result.runId);
    if (error instanceof ReadingTooLarge)
      view?.tooLarge(axes, result.runId, error.message, !!model.query.pivot.sort?.length);
    if (telling !== undefined || drew === result.runId) return;
    // The grid asks for its next block after its listeners hear of this one.
    telling = setTimeout(() => {
      telling = undefined;
      const { total, loading, starting, error } = model.status;
      if (!session.users || total === null || loading > 0 || starting || error) return;
      drew = result.runId;
      latest.current.view?.drew(axes, result.runId);
    });
  };
  const session = {
    settings,
    latest,
    source,
    model,
    users: 0,
    show(mount: () => () => void) {
      hide?.();
      views.push(mount);
      hide = mount();
      return () => {
        const top = views.at(-1) === mount;
        views.splice(views.indexOf(mount), 1);
        if (!top) return;
        hide?.();
        hide = views.at(-1)?.();
      };
    },
    answer(next: ResultSet) {
      if (next === result) return;
      result = next;
      update({ reading: null });
      source.freshen();
      model.refresh();
    },
    status: () => status,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  model.subscribe(tell);
  return session;
}
