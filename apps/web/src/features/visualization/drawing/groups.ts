import type { GroupKey } from "herceg";
import type { GridModel } from "herceg/grid/model";
import type { RemoteGridModel } from "herceg/grid/remote";
import { useLayoutEffect, useRef } from "react";

type GroupedModel = GridModel | RemoteGridModel;

/**
 * Each open group before the groups in it, even when a parent was closed
 * and opened again after its children. Neither model needs to read rows.
 */
export function openGroups(model: GroupedModel): GroupKey[] {
  return model.expandedKeys().sort((a, b) => a.length - b.length);
}

/**
 * Forget keys missing from a local answer. A remote model takes keys
 * before their groups are loaded and opens them as they arrive.
 */
export function reopen(model: GroupedModel, keys: readonly GroupKey[]): void {
  for (const key of keys) {
    if ("groups" in model && (model.groups === null || model.groups.indexOf(key) < 0)) continue;
    model.setExpanded(key, true);
  }
}

/** The columns a path names, in order. */
const grouping = (model: GroupedModel) =>
  JSON.stringify(("groups" in model ? model.groups?.by : model.query.group?.by) ?? []);

/** Keeps the groups open across models of the same table and grouping. */
export function useOpenGroups(model: GroupedModel): void {
  const kept = useRef<{ by: string; keys: GroupKey[] } | null>(null);
  useLayoutEffect(() => {
    if (kept.current !== null && kept.current.by === grouping(model))
      reopen(model, kept.current.keys);
    return () => {
      kept.current = { by: grouping(model), keys: openGroups(model) };
    };
  }, [model]);
}
