import {
  FIELD_EDITS,
  type Field,
  type FieldEdit,
  type FieldState,
  fieldStateSchema,
  isNoviError,
  metadataRoutes,
  sameFieldState,
  TABLE_EDITS,
  type TableEdit,
  type TableMetadata,
} from "@novi/core";
import { notifyManager, type QueryClient, useQueryClient } from "@tanstack/react-query";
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
import { LeaveGuard } from "../../../app/LeaveGuard.tsx";
import { isAbort } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import { useToast } from "../../../ui/index.ts";
import {
  type FieldChange,
  keysOf,
  type TableChange,
  undoFieldChange,
  undoTableChange,
} from "./edits.ts";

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
  target: { kind: "table"; id: string } | { kind: "field"; id: string; expected: FieldState };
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
  current?: FieldState | undefined;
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

/** Names a table or a field among the saves. */
const thingOf = ({ kind, id }: Pick<PendingSave["target"], "kind" | "id">) => `${kind}:${id}`;

/** What a save says when it is done. */
export interface SaveNotices {
  saved: (what: string, undo: () => void, note?: string) => void;
  undone: (what: string) => void;
}

class ModelSaves {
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

  /** Saves a change of one property. */
  save(change: Omit<PendingSave, "thing" | "undoing" | "order" | "status" | "error">): void {
    this.#add({ ...change, thing: thingOf(change.target), undoing: false });
  }

  /** Sends a failed change again. */
  retry(save: PendingSave): void {
    if (save.status !== "failed") return;
    const { order: _order, status: _status, error: _error, ...again } = save;
    if (again.target.kind === "field" && again.current)
      again.target = { ...again.target, expected: again.current };
    this.#add({ ...again, current: undefined });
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

  #refreshLinks(id: string): void {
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
              {
                params: { id: target.id },
                body: { ...(sending.change as FieldChange), expected: target.expected },
              },
              { signal },
            );
      // The screen went away while it was on its way: its answer is no one's, and nothing follows it.
      if (signal.aborted) return;
      this.#apply(sending, answer);
      // Gone in the same flush as the cache's news, so the old value never shows between;
      // the next change of the thing goes after.
      notifyManager.schedule(() => {
        // Only a successful save from the same snapshot advances queued
        // edits. Background reads must never advance an unsaved draft.
        this.#set(
          this.#saves
            .filter((save) => save !== sending)
            .map((save) => {
              if (
                target.kind !== "field" ||
                save.thing !== thing ||
                save.target.kind !== "field" ||
                !sameFieldState(save.target.expected, target.expected)
              )
                return save;
              return {
                ...save,
                target: { ...save.target, expected: fieldStateSchema.parse(answer) },
              };
            }),
        );
        void this.#next(thing);
      });
      if (sending.undoing) this.#notices.undone(sending.what);
      else if (before) {
        const undo =
          target.kind === "table"
            ? undoTableChange(before as TableMetadata, sending.change as TableChange)
            : undoFieldChange(target.expected, sending.change as FieldChange);
        this.#notices.saved(
          sending.what,
          () =>
            this.#add({
              ...sending,
              target:
                target.kind === "field"
                  ? { ...target, expected: fieldStateSchema.parse(answer) }
                  : target,
              change: undo,
              value: null,
              undoing: true,
            }),
          sending.note,
        );
      }
    } catch (error) {
      if (signal.aborted) return;
      const reported =
        isNoviError(error) && error.code === "conflict" && target.kind === "field"
          ? fieldStateSchema.safeParse(error.details?.current).data
          : undefined;
      const current = reported?.id === target.id ? reported : undefined;
      if (current) {
        const table = this.#table(sending.tableId);
        if (table)
          savedTable(
            this.#queryClient,
            {
              ...table,
              fields: table.fields.map((field) =>
                field.id === target.id ? { ...field, ...current } : field,
              ),
            },
            [],
          );
        this.#refreshLinks(sending.tableId);
      }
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

/** Every change of the source not saved yet, kept current. */
export function usePendingSaves(): readonly PendingSave[] {
  const saves = useModelSaves();
  return useSyncExternalStore(saves.subscribe, saves.saves);
}

/** The value a control shows: a change not saved yet, or what is saved. */
export function shownOf<T>(saved: T, pending: PendingSave | undefined): T {
  return pending?.value ? (pending.value.shown as T) : saved;
}

/** One property of a table or a field, as its controls show and save it. */
export interface Property<Change> {
  /** Names it in labels and messages: "Display name of Created at". */
  what: string;
  /** Whether an administrator changed it: sync leaves it alone until it is put back. */
  edited: boolean;
  /** Its change not saved yet. */
  pending: PendingSave | undefined;
  /** Whether that change is on its way, not failed. */
  busy: boolean;
  /** Saves a change, its control showing `shown` until then; a `note` is said in place of `what`. */
  save: (change: Change, shown: unknown, note?: string) => void;
  /** Puts it back to what sync found. */
  putBack: () => void;
}

/**
 * The properties of a table or a field, kept current. A change is made of
 * the thing as it was given here, so a draft that holds on to `save` is
 * refused when the field has changed since it was started.
 */
function useProperties<Key extends string, Change extends TableChange | FieldChange>(
  kind: PendingSave["target"]["kind"],
  { id, edited }: { id: string; edited?: readonly string[] | undefined },
  tableId: string,
  target: () => PendingSave["target"],
): (property: Key, what: string) => Property<Change> {
  const saves = useModelSaves();
  const pending = usePendingSaves();
  const thing = thingOf({ kind, id });
  return (property, what) => {
    const change = pending.findLast((each) => each.thing === thing && each.property === property);
    const save = (saved: Pick<PendingSave, "change" | "value" | "what" | "note">) =>
      saves.save({ ...saved, property, tableId, target: target() });
    return {
      what,
      edited: edited?.includes(property) === true,
      pending: change,
      busy: change !== undefined && change.status !== "failed",
      save: (change, shown, note) => save({ change, value: { shown }, what, note }),
      putBack: () =>
        save({
          change: { reset: [property] } as TableChange | FieldChange,
          value: null,
          what: t("{what} put back to what sync found", { what }),
          note: undefined,
        }),
    };
  };
}

/** The properties of `table`, each by its key and its name in messages. */
export const useTableProperties = (table: TableMetadata) =>
  useProperties<TableEdit, TableChange>("table", table, table.id, () => ({
    kind: "table",
    id: table.id,
  }));

/** The same for a field of the table `tableId`. */
export const useFieldProperties = (field: Field, tableId: string) =>
  useProperties<FieldEdit, FieldChange>("field", field, tableId, () => ({
    kind: "field",
    id: field.id,
    expected: fieldStateSchema.parse(field),
  }));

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
  return (
    <SavesContext.Provider value={saves}>
      {children}
      <LeaveGuard
        unsaved={() => saves.saves().length > 0}
        lets={({ next }) => inside(next.pathname)}
        description={
          pending.some((save) => save.status === "failed")
            ? t("Changes that could not be saved will be lost.")
            : t("Changes still being saved may not be.")
        }
      />
    </SavesContext.Provider>
  );
}
