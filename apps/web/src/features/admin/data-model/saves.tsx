import {
  FIELD_EDITS,
  type Field,
  type FieldState,
  fieldStateSchema,
  isNoviError,
  metadataRoutes,
  sameFieldState,
  sameTableState,
  TABLE_EDITS,
  type TableMetadata,
  type TableState,
  tableStateSchema,
} from "@novi/core";
import { notifyManager, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { apiKey, call, savedTable, tablesKey } from "../../../api/index.ts";
import { isAbort, LeaveDialog } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import { useToast } from "../../../ui/index.ts";
import { type FieldChange, type TableChange, undoFieldChange, undoTableChange } from "./edits.ts";

/**
 * The data model's saves, for one data source. They live above the rows
 * that open and close and above the choice of table, so a change that has
 * not been saved, and why, stays until it is saved or given up; leaving
 * the source's data model with one asks first.
 *
 * - Saves of one table or field go one at a time, in the order made.
 * - A newer change of a property takes the place of one that waits or
 *   failed; one already sent is let finish, and its failure is then moot.
 * - An answer changes only the properties its change set (and whether
 *   each is an edit), so an older answer cannot put back a stale value of
 *   another property, a table's fields included.
 * - A change names the table or field as it was started from. When that has
 *   changed since, the server refuses it, and the person sees what is saved
 *   now before they save theirs over it.
 * - A failed change keeps its value and error; Retry sends it again.
 * - Leaving the source's data model ends them (`end`): a change that waits
 *   is not sent, one on its way is stopped and its answer disowned,
 *   nothing is said afterwards, and what was offered to undo goes with them.
 */

/** The table or field a change is of, as the change was started from it. */
export type SaveTarget =
  | { kind: "table"; id: string; expected: TableState }
  | { kind: "field"; id: string; expected: FieldState };

/** The same table or field as `state` has it; undefined when `state` is not one of it. */
function targetAt(target: SaveTarget, state: unknown): SaveTarget | undefined {
  if (target.kind === "table") {
    const expected = tableStateSchema.safeParse(state).data;
    return expected?.id === target.id ? { ...target, expected } : undefined;
  }
  const expected = fieldStateSchema.safeParse(state).data;
  return expected?.id === target.id ? { ...target, expected } : undefined;
}

/** Whether two changes were started from one table or field as it stood. */
function sameStart(a: SaveTarget, b: SaveTarget): boolean {
  if (a.kind === "table" && b.kind === "table") return sameTableState(a.expected, b.expected);
  if (a.kind === "field" && b.kind === "field") return sameFieldState(a.expected, b.expected);
  return false;
}

/** A change of one property of a table or field, until it is saved. */
export interface PendingSave {
  /** `table:<id>` or `field:<id>`: saves of one thing go one at a time. */
  thing: string;
  /** The property, which names the control that shows it. */
  property: string;
  /** The table it is of, for marking the table in the list. */
  tableId: string;
  target: SaveTarget;
  change: TableChange | FieldChange;
  /** What the control shows until it is saved; null for putting back what sync found. */
  value: { shown: unknown } | null;
  /** Names it in the confirmation. */
  what: string;
  /** Said in the confirmation in place of `what`. */
  note: string | undefined;
  /** An undo says "Undone" when saved, and offers no undo of its own. */
  undoing: boolean;
  /** When it was made, among this source's saves. */
  order: number;
  status: "waiting" | "saving" | "failed";
  error: unknown;
  /** The table or field as it is saved now, when it changed since the change was started. */
  current?: SaveTarget | undefined;
}

/** What a change sets: its properties, and those it puts back. */
function keysOf(change: TableChange | FieldChange): string[] {
  const { reset, ...rest } = change;
  return [
    ...Object.entries(rest)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key),
    ...(reset ?? []),
  ];
}

/** `current` with `keys` as `answer` has them, and their edit marks. */
function merge<T extends { edited?: readonly string[] | undefined }>(
  current: T,
  answer: { edited?: readonly string[] | undefined },
  keys: readonly string[],
  edits: readonly string[],
): T {
  const next: Record<string, unknown> = { ...current };
  const from = answer as unknown as Record<string, unknown>;
  for (const key of keys) next[key] = from[key];
  const marked = new Set<string>(current.edited ?? []);
  for (const key of keys) {
    if ((answer.edited as readonly string[] | undefined)?.includes(key)) marked.add(key);
    else marked.delete(key);
  }
  next.edited = edits.filter((key) => marked.has(key));
  return next as T;
}

/** What a save says when it is done. */
export interface SaveNotices {
  /** `ended` is aborted when these saves end: an undo pressed after that would send nothing. */
  saved: (what: string, undo: () => void, ended: AbortSignal, note?: string) => void;
  undone: (what: string) => void;
}

/** No changes, always the same array, so nothing is drawn again for it. */
const NONE: readonly PendingSave[] = [];

export class ModelSaves {
  #saves: readonly PendingSave[] = NONE;
  /** The same changes, by what they are of. */
  #byThing: ReadonlyMap<string, readonly PendingSave[]> = new Map();
  #order = 0;
  readonly #listeners = new Set<() => void>();
  readonly #queryClient: QueryClient;
  readonly #datasourceId: string;
  #notices: SaveNotices;
  /** Stops the requests on their way when the screen that holds the saves goes away. */
  #leaving = new AbortController();

  constructor(queryClient: QueryClient, datasourceId: string, notices: SaveNotices) {
    this.#queryClient = queryClient;
    this.#datasourceId = datasourceId;
    this.#notices = notices;
  }

  /** Says what saves do through `notices` from now on. */
  setNotices(notices: SaveNotices): void {
    this.#notices = notices;
  }

  /** Starts taking saves; a provider calls it when it is shown. */
  begin(): void {
    if (this.#leaving.signal.aborted) this.#leaving = new AbortController();
  }

  /**
   * Ends every save: a provider calls it when it goes away. What waited is
   * dropped, what was on its way is stopped, and the tables are read again
   * when next shown, since a change that was on its way may have been made.
   */
  end(): void {
    const pending = new Set(this.#saves.map((save) => save.tableId));
    this.#leaving.abort(new DOMException("The data model was left.", "AbortError"));
    this.#set([]);
    // Marked, not asked for: the screen that shows them next reads them.
    if (pending.size) {
      const tables = [...pending].map((id) => apiKey(metadataRoutes.table, { params: { id } }));
      for (const queryKey of [...this.#keys(), ...tables]) {
        void this.#queryClient.invalidateQueries({ queryKey, refetchType: "none" });
      }
    }
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Every change not saved yet; the same array until one changes. */
  readonly saves = (): readonly PendingSave[] => this.#saves;

  /** The latest change of a property not saved yet. */
  of(thing: string, property: string): PendingSave | undefined {
    return this.#saves.findLast((save) => save.thing === thing && save.property === property);
  }

  /** Every change of one thing not saved yet; the same array until a save changes, or while there are none. */
  ofThing(thing: string): readonly PendingSave[] {
    return this.#byThing.get(thing) ?? NONE;
  }

  /** Saves a change to a table's `property`. */
  saveTable(
    table: TableMetadata,
    property: string,
    change: TableChange,
    what: string,
    options: { value?: { shown: unknown } | null; note?: string | undefined } = {},
  ): void {
    this.#add({
      thing: `table:${table.id}`,
      property,
      tableId: table.id,
      target: { kind: "table", id: table.id, expected: tableStateSchema.parse(table) },
      change,
      value: options.value === undefined ? null : options.value,
      what,
      note: options.note,
      undoing: false,
    });
  }

  /** Saves a change to a field's `property`. */
  saveField(
    field: Field,
    tableId: string,
    property: string,
    change: FieldChange,
    what: string,
    options: { value?: { shown: unknown } | null; note?: string | undefined } = {},
  ): void {
    this.#add({
      thing: `field:${field.id}`,
      property,
      tableId,
      target: { kind: "field", id: field.id, expected: fieldStateSchema.parse(field) },
      change,
      value: options.value === undefined ? null : options.value,
      what,
      note: options.note,
      undoing: false,
    });
  }

  /** Sends a failed change again. */
  retry(save: PendingSave): void {
    if (save.status !== "failed") return;
    const { order: _order, status: _status, error: _error, ...again } = save;
    this.#add({ ...again, target: again.current ?? again.target, current: undefined });
  }

  /** Gives up a failed change: the saved value shows again. */
  discard(save: PendingSave): void {
    if (save.status === "failed") this.#set(this.#saves.filter((each) => each !== save));
  }

  #set(next: readonly PendingSave[]): void {
    this.#saves = next;
    const byThing = new Map<string, PendingSave[]>();
    for (const save of next) {
      const own = byThing.get(save.thing);
      if (own) own.push(save);
      else byThing.set(save.thing, [save]);
    }
    this.#byThing = byThing;
    for (const listener of [...this.#listeners]) listener();
  }

  #add(save: Omit<PendingSave, "order" | "status" | "error">): void {
    // A newer change of a property takes the place of one that waits or failed.
    const kept = this.#saves.filter(
      (each) =>
        !(each.thing === save.thing && each.property === save.property && each.status !== "saving"),
    );
    this.#set([...kept, { ...save, order: ++this.#order, status: "waiting", error: null }]);
    void this.#next(save.thing);
  }

  /** The prefixes of what the page holds of the source's tables: their entries, and their lists. */
  #keys(): (readonly unknown[])[] {
    return [
      tablesKey(this.#datasourceId),
      [...apiKey(metadataRoutes.tableList), { id: this.#datasourceId }],
    ];
  }

  /** The source's tables the page holds, each from its entry. */
  #held(): TableMetadata[] {
    return this.#queryClient
      .getQueriesData<TableMetadata | null>({ queryKey: tablesKey(this.#datasourceId) })
      .flatMap(([, table]) => (table ? [table] : []));
  }

  #table(id: string): TableMetadata | undefined {
    return this.#held().find((table) => table.id === id);
  }

  /** Merge only what this save changed, preserving edits to other fields. */
  #apply(save: PendingSave, answer: TableMetadata | Field): void {
    const table = this.#table(save.tableId);
    if (!table) return;
    const keys = keysOf(save.change);
    const target = save.target;
    if (target.kind === "table") {
      savedTable(this.#queryClient, merge(table, answer, keys, TABLE_EDITS), keys);
    } else {
      const fields = table.fields.map((field) =>
        field.id === target.id ? merge(field, answer, keys, FIELD_EDITS) : field,
      );
      savedTable(this.#queryClient, { ...table, fields }, []);
      if (keys.includes("foreignKey")) this.#refreshLinks(table.id);
    }
  }

  /** Shows a table or field as someone else saved it, where the page holds it. */
  #show(tableId: string, current: SaveTarget): void {
    const table = this.#table(tableId);
    if (current.kind === "table") {
      if (table) savedTable(this.#queryClient, { ...table, ...current.expected }, TABLE_EDITS);
      return;
    }
    if (table) {
      const fields = table.fields.map((field) =>
        field.id === current.id ? { ...field, ...current.expected } : field,
      );
      savedTable(this.#queryClient, { ...table, fields }, []);
    }
    this.#refreshLinks(tableId);
  }

  #refreshLinks(id: string): void {
    void this.#queryClient.invalidateQueries({ queryKey: apiKey(metadataRoutes.anyToAsk) });
    void this.#queryClient.invalidateQueries({
      queryKey: apiKey(metadataRoutes.table, { params: { id } }),
    });
    void this.#queryClient.invalidateQueries({
      queryKey: [...apiKey(metadataRoutes.tableList), { id: this.#datasourceId }],
    });
  }

  /** Sends the oldest waiting change of `thing`, unless one of its changes is on its way. */
  async #next(thing: string): Promise<void> {
    if (this.#saves.some((save) => save.thing === thing && save.status === "saving")) return;
    const waiting = this.#saves.find((save) => save.thing === thing && save.status === "waiting");
    if (!waiting) return;
    const sending: PendingSave = { ...waiting, status: "saving" };
    this.#set(this.#saves.map((save) => (save === waiting ? sending : save)));

    const { target } = sending;
    const { signal } = this.#leaving;
    try {
      const answer =
        target.kind === "table"
          ? await call(
              metadataRoutes.updateTable,
              {
                params: { id: target.id },
                body: { ...(sending.change as TableChange), expected: target.expected },
              },
              { signal },
            )
          : await call(
              metadataRoutes.updateField,
              {
                params: { id: target.id },
                body: { ...(sending.change as FieldChange), expected: target.expected },
              },
              { signal },
            );
      // The screen went away while it was on its way: its answer is no one's, and nothing follows it.
      if (signal.aborted) return;
      this.#apply(sending, answer);
      const saved = targetAt(target, answer) ?? target;
      // Gone in the same flush as the cache's news, so the old value never shows between;
      // the next change of the thing goes after.
      notifyManager.schedule(() => {
        // Only a successful save from the same snapshot advances queued
        // edits. Background reads must never advance an unsaved draft.
        this.#set(
          this.#saves
            .filter((save) => save !== sending)
            .map((save) =>
              save.thing === thing && sameStart(save.target, target)
                ? { ...save, target: saved }
                : save,
            ),
        );
        void this.#next(thing);
      });
      if (sending.undoing) this.#notices.undone(sending.what);
      else {
        const undo =
          target.kind === "table"
            ? undoTableChange(target.expected, sending.change as TableChange)
            : undoFieldChange(target.expected, sending.change as FieldChange);
        this.#notices.saved(
          sending.what,
          () => this.#add({ ...sending, target: saved, change: undo, value: null, undoing: true }),
          signal,
          sending.note,
        );
      }
    } catch (error) {
      if (signal.aborted) return;
      const current =
        isNoviError(error) && error.code === "conflict"
          ? targetAt(target, error.details?.current)
          : undefined;
      if (current) this.#show(sending.tableId, current);
      const newer = this.#saves.some(
        (save) =>
          save !== sending && save.thing === sending.thing && save.property === sending.property,
      );
      // A newer change of the property stands in its place; a stopped one was not wanted.
      if (newer || isAbort(error)) this.#set(this.#saves.filter((save) => save !== sending));
      else {
        this.#set(
          this.#saves.map((save) =>
            save === sending ? { ...sending, status: "failed" as const, error, current } : save,
          ),
        );
      }
      void this.#next(thing);
    }
  }
}

const SavesContext = createContext<ModelSaves | null>(null);

/** The saves of the data source shown. */
export function useModelSaves(): ModelSaves {
  const saves = useContext(SavesContext);
  if (!saves) throw new Error("useModelSaves needs a ModelSavesProvider around it.");
  return saves;
}

/** The change of a property not saved yet, kept current. */
export function usePendingSave(thing: string, property: string): PendingSave | undefined {
  const saves = useModelSaves();
  return useSyncExternalStore(saves.subscribe, () => saves.of(thing, property));
}

/** Every change of one table or field not saved yet, kept current. */
export function usePendingSavesOf(thing: string): readonly PendingSave[] {
  const saves = useModelSaves();
  return useSyncExternalStore(saves.subscribe, () => saves.ofThing(thing));
}

/** Every change of the source not saved yet, kept current. */
export function usePendingSaves(): readonly PendingSave[] {
  const saves = useModelSaves();
  return useSyncExternalStore(saves.subscribe, saves.saves);
}

/**
 * Holds one data source's saves for everything inside it, and asks before
 * someone leaves that source's data model with a change not saved.
 */
export function ModelSavesProvider({
  datasourceId,
  children,
}: {
  datasourceId: string;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const notices: SaveNotices = {
    saved: (what, undo, ended, note) =>
      toast({
        tone: "success",
        title: t("Saved"),
        description: note ?? what,
        action: { label: t("Undo"), onAction: undo, until: ended },
      }),
    undone: (what) => toast({ tone: "info", title: t("Undone"), description: what }),
  };
  const [saves] = useState(() => new ModelSaves(queryClient, datasourceId, notices));
  saves.setNotices(notices);
  // Leaving the source's data model ends its saves: nothing is sent or said from another screen.
  useEffect(() => {
    saves.begin();
    return () => saves.end();
  }, [saves]);
  const pending = useSyncExternalStore(saves.subscribe, saves.saves);
  const failed = pending.some((save) => save.status === "failed");
  const inside = useCallback(
    (pathname: string) =>
      pathname === `/admin/data-model/${datasourceId}` ||
      pathname.startsWith(`/admin/data-model/${datasourceId}/`),
    [datasourceId],
  );
  const blocker = useBlocker({
    shouldBlockFn: ({ next }) => saves.saves().length > 0 && !inside(next.pathname),
    enableBeforeUnload: () => saves.saves().length > 0,
    withResolver: true,
  });
  return (
    <SavesContext.Provider value={saves}>
      {children}
      <LeaveDialog
        blocker={blocker}
        sent={!failed && pending.length > 0}
        unsaved={failed}
        lost={t("Changes that could not be saved will be lost.")}
      />
    </SavesContext.Provider>
  );
}
