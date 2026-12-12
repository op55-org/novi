import type { GroupKey } from "herceg";
import { useLayoutEffect, useRef } from "react";

/**
 * Keeping a table's open groups open. Herceg keeps a model's groups open
 * as rows arrive and through a refresh of the same model; these keep them
 * open where the page makes the model anew for the same table (a new
 * answer, an answer run again) or gives it groups anew (a totals row
 * turned on), where the group is still there.
 */

/** What keeping open groups reads and writes of a grid's model, local or remote. */
export interface GroupedModel {
  isExpanded(key: GroupKey): boolean;
  setExpanded(key: GroupKey, expanded: boolean): void;
}

/** The groups opened on each model followed, by their keys as JSON (`followOpenGroups`). */
const opened = new WeakMap<GroupedModel, Map<string, GroupKey>>();

/**
 * Follows the groups opened and closed on a model, by key, however far
 * down the grid they are. Herceg's models answer whether a group is open
 * (`isExpanded`) but list none, and a table that reads on has too many
 * rows to look through; every group is opened and closed through the
 * model's `setExpanded`, the grid's toggles and keys included, which this
 * hears. Following a model twice follows it once.
 */
export function followOpenGroups(model: GroupedModel): Map<string, GroupKey> {
  const known = opened.get(model);
  if (known !== undefined) return known;
  const keys = new Map<string, GroupKey>();
  opened.set(model, keys);
  const setExpanded = model.setExpanded.bind(model);
  model.setExpanded = (key, expanded) => {
    setExpanded(key, expanded);
    // As the model took it: it may refuse to open more groups than it holds.
    const id = JSON.stringify(key);
    if (model.isExpanded(key)) keys.set(id, key);
    else keys.delete(id);
  };
  return keys;
}

/**
 * The key paths of the groups a grid has open, wherever they are, each
 * group before the groups in it. A key whose group the model no longer has
 * open (its grouping changed, its rows read again) is left out.
 */
export function openGroups(model: GroupedModel): GroupKey[] {
  const keys = followOpenGroups(model);
  for (const [id, key] of keys) if (!model.isExpanded(key)) keys.delete(id);
  return [...keys.values()].sort((a, b) => a.length - b.length);
}

/** Opens these groups on a grid, those it has (Herceg forgets a key no group has). */
export function reopen(model: GroupedModel, keys: readonly GroupKey[]): void {
  for (const key of keys) model.setExpanded(key, true);
}

/** Keeps the groups open on each model the page makes that were open on the one before. */
export function useOpenGroups(model: GroupedModel): void {
  const kept = useRef<GroupKey[]>([]);
  useLayoutEffect(() => {
    followOpenGroups(model);
    reopen(model, kept.current);
    return () => {
      kept.current = openGroups(model);
    };
  }, [model]);
}
