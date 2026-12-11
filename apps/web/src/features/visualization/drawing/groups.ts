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
  readonly rowCount: number;
  row(
    rowIndex: number,
  ):
    | { readonly kind: "row" | "placeholder" }
    | { readonly kind: "group"; readonly key: GroupKey; readonly expanded: boolean };
  setExpanded(key: GroupKey, expanded: boolean): void;
}

/**
 * Rows looked through for open groups: a grid's first rows, where a
 * person opened what they see. A remote grid's rows not read are
 * placeholders, which cost nothing to look at.
 */
const LOOKED_THROUGH = 20_000;

/** The key paths of the groups a grid shows open, among its first rows. */
export function openGroups(model: GroupedModel): GroupKey[] {
  const open: GroupKey[] = [];
  const count = Math.min(model.rowCount, LOOKED_THROUGH);
  for (let index = 0; index < count; index++) {
    const row = model.row(index);
    if (row.kind === "group" && row.expanded) open.push(row.key);
  }
  return open;
}

/** Opens these groups on a grid, those it has (Herceg forgets a key no group has). */
export function reopen(model: GroupedModel, keys: readonly GroupKey[]): void {
  for (const key of keys) model.setExpanded(key, true);
}

/** Keeps the groups open on each model the page makes that were open on the one before. */
export function useOpenGroups(model: GroupedModel): void {
  const kept = useRef<GroupKey[]>([]);
  useLayoutEffect(() => {
    reopen(model, kept.current);
    return () => {
      kept.current = openGroups(model);
    };
  }, [model]);
}
