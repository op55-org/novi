import {
  FIELD_EDITS,
  type Field,
  metadataRoutes,
  TABLE_EDITS,
  type TableMetadata,
  type TableSummary,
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
import { apiKey, call, tablesKey } from "../../../api/index.ts";
import { isAbort } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import { ConfirmDialog, useToast } from "../../../ui/index.ts";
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
 * - A failed change keeps its value and error; Retry sends it again.
 * - Leaving the source's data model ends them (`end`): a change that waits
 *   is not sent, one on its way is stopped and its answer disowned, and
 *   nothing is said afterwards.
 */

/** A change of one property of a table or field, until it is saved. */
export interface PendingSave {
  /** `table:<id>` or `field:<id>`: saves of one thing go one at a time. */
  thing: string;
  /** The property, which names the control that shows it. */
  property: string;
  /** The table it is of, for marking the table in the list. */
  tableId: string;
  target: { kind: "table"; id: string } | { kind: "field"; id: string };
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Whether a value held under a list's key is one part of the list. */
const isPart = (value: unknown): value is { tables: TableSummary[] } =>
  isRecord(value) && Array.isArray(value.tables);

/** What a save says when it is done. */
export interface SaveNotices {
  saved: (what: string, undo: () => void, note?: string) => void;
  undone: (what: string) => void;
}

export class ModelSaves {
  #saves: readonly PendingSave[] = [];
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
    const pending = this.#saves.length > 0;
    this.#leaving.abort(new DOMException("The data model was left.", "AbortError"));
    this.#set([]);
    // Marked, not asked for: the screen that shows them next reads them.
    if (pending) {
      for (const queryKey of this.#keys()) {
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
      target: { kind: "table", id: table.id },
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
      target: { kind: "field", id: field.id },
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
    this.#add(again);
  }

  /** Gives up a failed change: the saved value shows again. */
  discard(save: PendingSave): void {
    if (save.status === "failed") this.#set(this.#saves.filter((each) => each !== save));
  }

  #set(next: readonly PendingSave[]): void {
    this.#saves = next;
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

  #field(id: string): Field | undefined {
    for (const table of this.#held()) {
      const found = table.fields.find((field) => field.id === id);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * Puts what an answer says about `keys` in the table's entry and in the
   * rows of its lists, and nothing else. A table's change of whether people
   * see it changes which lists hold it: those are read again when next shown.
   */
  #apply(save: PendingSave, answer: TableMetadata | Field): void {
    const keys = keysOf(save.change);
    const target = save.target;
    this.#queryClient.setQueriesData<TableMetadata | null>(
      { queryKey: tablesKey(this.#datasourceId) },
      (table) => {
        if (!table) return table;
        if (target.kind === "table") {
          return table.id === target.id ? merge(table, answer, keys, TABLE_EDITS) : table;
        }
        if (!table.fields.some((field) => field.id === target.id)) return table;
        return {
          ...table,
          fields: table.fields.map((field) =>
            field.id === target.id ? merge(field, answer, keys, FIELD_EDITS) : field,
          ),
        };
      },
    );
    if (target.kind !== "table") return;
    const lists = [...apiKey(metadataRoutes.tableList), { id: this.#datasourceId }];
    const row = (table: TableSummary) =>
      table.id === target.id ? merge(table, answer, keys, TABLE_EDITS) : table;
    // A list is held a part at a time (each part its own entry) or as the parts of one entry.
    this.#queryClient.setQueriesData<unknown>({ queryKey: lists }, (data: unknown) => {
      if (isPart(data)) return { ...data, tables: data.tables.map(row) };
      if (isRecord(data) && Array.isArray(data.pages)) {
        return {
          ...data,
          pages: data.pages.map((page) =>
            isPart(page) ? { ...page, tables: page.tables.map(row) } : page,
          ),
        };
      }
      return data;
    });
    if (keys.includes("visible")) {
      void this.#queryClient.invalidateQueries({ queryKey: lists, refetchType: "none" });
    }
  }

  /** Sends the oldest waiting change of `thing`, unless one of its changes is on its way. */
  async #next(thing: string): Promise<void> {
    if (this.#saves.some((save) => save.thing === thing && save.status === "saving")) return;
    const waiting = this.#saves.find((save) => save.thing === thing && save.status === "waiting");
    if (!waiting) return;
    const sending: PendingSave = { ...waiting, status: "saving" };
    this.#set(this.#saves.map((save) => (save === waiting ? sending : save)));

    const { target } = sending;
    const before = target.kind === "table" ? this.#table(target.id) : this.#field(target.id);
    const { signal } = this.#leaving;
    try {
      const answer =
        target.kind === "table"
          ? await call(
              metadataRoutes.updateTable,
              { params: { id: target.id }, body: sending.change as TableChange },
              { signal },
            )
          : await call(
              metadataRoutes.updateField,
              { params: { id: target.id }, body: sending.change as FieldChange },
              { signal },
            );
      // The screen went away while it was on its way: its answer is no one's, and nothing follows it.
      if (signal.aborted) return;
      this.#apply(sending, answer);
      // Gone in the same flush as the cache's news, so the old value never shows between;
      // the next change of the thing goes after.
      notifyManager.schedule(() => {
        this.#set(this.#saves.filter((save) => save !== sending));
        void this.#next(thing);
      });
      if (sending.undoing) this.#notices.undone(sending.what);
      else if (before) {
        const undo =
          target.kind === "table"
            ? undoTableChange(before as TableMetadata, sending.change as TableChange)
            : undoFieldChange(before as Field, sending.change as FieldChange);
        this.#notices.saved(
          sending.what,
          () =>
            this.#add({
              ...sending,
              change: undo,
              value: null,
              undoing: true,
            }),
          sending.note,
        );
      }
    } catch (error) {
      if (signal.aborted) return;
      const newer = this.#saves.some(
        (save) =>
          save !== sending && save.thing === sending.thing && save.property === sending.property,
      );
      // A newer change of the property stands in its place; a stopped one was not wanted.
      if (newer || isAbort(error)) this.#set(this.#saves.filter((save) => save !== sending));
      else {
        this.#set(
          this.#saves.map((save) =>
            save === sending ? { ...sending, status: "failed" as const, error } : save,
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
    saved: (what, undo, note) =>
      toast({
        tone: "success",
        title: t("Saved"),
        description: note ?? what,
        action: { label: t("Undo"), onAction: undo },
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
      <ConfirmDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open) blocker.reset?.();
        }}
        title={t("Leave without saving?")}
        description={
          pending.some((save) => save.status === "failed")
            ? t("Changes that could not be saved will be lost.")
            : t("Changes still being saved may not be.")
        }
        confirmLabel={t("Leave")}
        tone="danger"
        onConfirm={async () => blocker.proceed?.()}
      />
    </SavesContext.Provider>
  );
}
