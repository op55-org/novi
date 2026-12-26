import {
  type Collection,
  collectionRoutes,
  dashboardRoutes,
  type Item,
  isNoviError,
  NoviError,
  questionRoutes,
  ROOT_COLLECTION_ID,
  searchRoutes,
  trashRoutes,
} from "@novi/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { apiKey, call } from "../../api/index.ts";
import {
  type Conflict,
  lateLine,
  SavingDialog,
  shortValues,
  useSayEnded,
  useSubmit,
} from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogError,
  DialogFooter,
  Field,
  Link,
  serverFieldErrors,
  TextArea,
  TextField,
} from "../../ui/index.ts";
import {
  CollectionPicker,
  type PickedCollection,
  useShownCollection,
} from "./CollectionPicker.tsx";
import { collectionParam } from "./items.tsx";
import { ThereLines, useMovePreview } from "./preview.tsx";

/** Marks everything that lists content as stale, after something was made, moved, renamed, or trashed. */
export function invalidateContent(queryClient: QueryClient): Promise<void> {
  return Promise.all(
    [
      collectionRoutes.tree,
      collectionRoutes.children,
      collectionRoutes.get,
      collectionRoutes.items,
      trashRoutes.list,
      searchRoutes.recents,
      searchRoutes.search,
    ].map((contract) => queryClient.invalidateQueries({ queryKey: apiKey(contract) })),
  ).then(() => undefined);
}

/** What a change to a listed thing needs of it: its kind, id, and the revision read. */
type Changed = Pick<Item, "type" | "id" | "revision">;

/** Puts a collection, dashboard, or question in the trash; answers with its new revision. */
export async function trashItem(item: Changed): Promise<{ revision: number }> {
  const params = { id: item.id };
  const body = { revision: item.revision };
  if (item.type === "collection") return call(collectionRoutes.trash, { params, body });
  if (item.type === "dashboard") return call(dashboardRoutes.trash, { params, body });
  return call(questionRoutes.trash, { params, body });
}

/** Takes a collection, dashboard, or question out of the trash; answers with its new revision. */
export async function restoreItem(item: Changed): Promise<{ revision: number }> {
  const params = { id: item.id };
  const body = { revision: item.revision };
  if (item.type === "collection") return call(collectionRoutes.restore, { params, body });
  if (item.type === "dashboard") return call(dashboardRoutes.restore, { params, body });
  return call(questionRoutes.restore, { params, body });
}

/**
 * An error as a person should read it: a refusal the page could not
 * foresee also says who can change what they may do.
 */
export function withWhoCanChange(error: unknown): unknown {
  if (!isNoviError(error) || error.code !== "forbidden") return error;
  // The server's own words already name who, where they say it.
  if (/administrator/i.test(error.message)) return error;
  return new NoviError(
    "forbidden",
    `${error.message} ${t("An administrator can change what you may do here.")}`,
  );
}

/** A field's error from the server's answer, if it was about that field. */
function bodyError(error: unknown, key: string): string | undefined {
  if (!isNoviError(error) || error.code !== "invalid-request") return undefined;
  return serverFieldErrors(error.details, "body")[key];
}

export interface NewCollectionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where it goes unless the person picks another collection. */
  parentId: string | null;
  onCreated?: (collection: Collection) => void;
}

/**
 * Said when nothing answers what was sent to make something (`Dialog`'s
 * `late`): it may be there by now, and the way to look, in a tab of its
 * own, leaves what was typed where it is.
 */
export function MayBeMade({ name, in: collectionId }: { name: string; in: string | null }) {
  return (
    <>
      {t("There is no answer yet. “{name}” may have been created.", { name: name.trim() })}{" "}
      <Link
        to="/collection/$id"
        params={{ id: collectionParam(collectionId ?? ROOT_COLLECTION_ID) }}
        target="_blank"
      >
        {t("Look before you create it again")}
        <span className="visually-hidden"> {t("(opens in a new tab)")}</span>
      </Link>
    </>
  );
}

/**
 * Makes a collection: a name, a sentence about it, and where it goes, which
 * is a collection the dialog shows by its name and who can open it.
 */
export function NewCollectionDialog({
  open,
  onOpenChange,
  parentId,
  onCreated,
}: NewCollectionDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const say = useSayEnded();
  const create = useSubmit();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [parent, setParent] = useState<string | null>(parentId);
  const [picked, setPicked] = useState<PickedCollection | null>(null);
  const place = useShownCollection(open ? parent : null, picked);
  const [tried, setTried] = useState(false);

  // Each opening starts empty, in the place it was opened for.
  useEffect(() => {
    if (open) {
      setName("");
      setDescription("");
      setParent(parentId);
      setPicked(null);
      setTried(false);
    }
  }, [open, parentId]);

  const close = () => {
    create.end();
    onOpenChange(false);
  };

  const nameError =
    tried && name.trim() === "" ? t("A name is needed.") : bodyError(create.error, "name");
  const parentError =
    tried && !place.reading && place.shown === null
      ? t("Choose where the collection goes.")
      : bodyError(create.error, "parentId");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || parent === null || place.shown === null) return;
    const body = {
      name: name.trim(),
      description: description.trim() || null,
      parentId: parent,
    };
    // Sent again once its answer was late: whatever the first one made is told when it answers.
    if (create.late) create.end();
    void create.run(() => call(collectionRoutes.create, { body }), {
      settle: () => invalidateContent(queryClient),
      done: (collection) => {
        close();
        onCreated?.(collection);
      },
      left: (end) => {
        void invalidateContent(queryClient);
        say(
          {
            saved: ({ name }) => t("Created “{name}”", { name }),
            open: ({ id }) =>
              void navigate({ to: "/collection/$id", params: { id: collectionParam(id) } }),
            failed: t("Novi could not create “{name}”", { name: body.name }),
          },
          end,
        );
      },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={t("New collection")}
      held={create.busy}
      late={create.late ? <MayBeMade name={name} in={parent} /> : null}
    >
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <Field label={t("Name")} error={nameError} required>
          <TextField
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoFocus
            maxLength={255}
          />
        </Field>
        <Field label={t("Description")} optional>
          <TextArea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            rows={2}
          />
        </Field>
        <Field label={t("Where it goes")} error={parentError} required>
          <CollectionPicker
            value={parent}
            onValueChange={(id, chosen) => {
              setParent(id);
              setPicked(chosen);
            }}
          />
        </Field>
        <DialogError
          error={create.error && !nameError && !parentError ? withWhoCanChange(create.error) : null}
        />
        <DialogFooter>
          <Button data-while-held="" onClick={close}>
            {t("Cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={(create.busy && !create.late) || place.reading}
            data-while-held={create.late ? "" : undefined}
          >
            {t("Create collection")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export interface RenameDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collection: { id: string; name: string; description: string | null; revision: number };
  onRenamed?: (collection: Collection) => void;
}

/** What the rename dialog changes of a collection, and the revision it read them at. */
interface RenameBase {
  name: string;
  description: string;
  revision: number;
}

const renameBase = (collection: RenameDialogProps["collection"]): RenameBase => ({
  name: collection.name,
  description: collection.description ?? "",
  revision: collection.revision,
});

/**
 * Renames a collection and changes its description. It keeps the revision
 * it was opened with and sends only what the person changed, so a change
 * someone else saved meanwhile is met as a conflict, never overwritten:
 * the choice takes the dialog's place, and the person keeps theirs on top,
 * or takes the other.
 */
export function RenameCollectionDialog({
  open,
  onOpenChange,
  collection,
  onRenamed,
}: RenameDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const say = useSayEnded();
  const save = useSubmit();
  const [base, setBase] = useState<RenameBase>(() => renameBase(collection));
  const [name, setName] = useState(collection.name);
  const [description, setDescription] = useState(collection.description ?? "");
  const [tried, setTried] = useState(false);
  const [theirs, setTheirs] = useState<Collection | null>(null);

  // The server's values are taken when the dialog opens or its collection
  // changes, never while it is open: a background read leaves what is typed
  // and the revision it was opened with.
  const opening = open ? collection.id : null;
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  if (opening !== openedFor) {
    setOpenedFor(opening);
    if (opening !== null) {
      setBase(renameBase(collection));
      setName(collection.name);
      setDescription(collection.description ?? "");
      setTried(false);
      setTheirs(null);
    }
  }

  const close = () => {
    save.end();
    setTheirs(null);
    onOpenChange(false);
  };

  const nameError =
    tried && name.trim() === "" ? t("A name is needed.") : bodyError(save.error, "name");
  const conflict = isNoviError(save.error) && save.error.code === "conflict";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "") return;
    const id = collection.id;
    const sent = { name: name.trim(), description: description.trim() };
    const changes = {
      ...(sent.name !== base.name ? { name: sent.name } : {}),
      ...(sent.description !== base.description.trim()
        ? { description: sent.description || null }
        : {}),
    };
    if (Object.keys(changes).length === 0) {
      close();
      return;
    }
    const body = { revision: base.revision, ...changes };
    void save.run(
      async (attempt) => {
        try {
          return await call(collectionRoutes.update, { params: { id }, body });
        } catch (error) {
          // Someone else saved first: their version is read, and the person chooses.
          if (isNoviError(error) && error.code === "conflict") {
            const now = await call(
              collectionRoutes.get,
              { params: { id } },
              { signal: attempt.signal },
            ).catch(() => null);
            if (now && attempt.current()) setTheirs(now);
          }
          throw error;
        }
      },
      {
        settle: () => invalidateContent(queryClient),
        done: (saved) => {
          close();
          onRenamed?.(saved);
        },
        left: (end) => {
          void invalidateContent(queryClient);
          say(
            {
              saved: ({ name }) => t("Saved “{name}”", { name }),
              open: ({ id }) =>
                void navigate({ to: "/collection/$id", params: { id: collectionParam(id) } }),
              failed: t("Novi could not save “{name}”", { name: base.name }),
            },
            end,
          );
        },
      },
    );
  };

  return (
    <SavingDialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={t("Rename collection")}
      held={save.busy}
      late={lateLine(save)}
      conflict={
        theirs
          ? {
              title: t("Someone else changed this collection"),
              changed: [
                ...(theirs.name !== base.name
                  ? [{ label: t("Name"), values: shortValues(name, theirs.name) }]
                  : []),
                ...((theirs.description ?? "") !== base.description
                  ? [
                      {
                        label: t("Description"),
                        values: shortValues(description, theirs.description),
                      },
                    ]
                  : []),
              ],
              onClose: () => setTheirs(null),
              onTakeTheirs: () => {
                void invalidateContent(queryClient);
                close();
              },
              onKeepMine: () => {
                // What the person changed stays theirs; the rest follows the other save.
                const next = renameBase(theirs);
                if (name.trim() === base.name) setName(next.name);
                if (description.trim() === base.description.trim())
                  setDescription(next.description);
                setBase(next);
                save.end();
                void invalidateContent(queryClient);
              },
            }
          : null
      }
    >
      <form className="app-dialog-form" noValidate onSubmit={submit}>
        <Field label={t("Name")} error={nameError} required>
          <TextField
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoFocus
            maxLength={255}
          />
        </Field>
        <Field label={t("Description")} optional>
          <TextArea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            rows={2}
          />
        </Field>
        <DialogError
          error={save.error && !nameError && !conflict ? withWhoCanChange(save.error) : null}
        />
        <DialogFooter>
          <Button data-while-held="" onClick={close}>
            {t("Cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={save.busy}>
            {t("Save")}
          </Button>
        </DialogFooter>
      </form>
    </SavingDialog>
  );
}

export interface MoveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: Pick<Item, "type" | "id" | "name" | "collectionId" | "revision">;
  /** For a collection: its own id and every collection inside it, which it cannot move into. */
  exclude?: ReadonlySet<string>;
  onMoved?: (to: string) => void;
  /**
   * Sends the move, where the page sends its saves of the item in turn
   * (`useInTurn`); by default it is sent at once over `item.revision`.
   */
  move?: (to: string) => Promise<unknown>;
  /**
   * Someone else saved the item first, and the page that sent the move
   * asks whose stays: the choice takes the dialog's place.
   */
  conflict?: Conflict | null;
}

/**
 * Moves a collection, question, or dashboard to another collection. A move
 * that was sent cannot be taken back, so while it is on its way the dialog
 * stays, and Cancel and Escape do nothing; when the screen goes away first,
 * a line says what was moved.
 */
export function MoveDialog({
  open,
  onOpenChange,
  item,
  exclude,
  onMoved,
  move: sendMove,
  conflict = null,
}: MoveDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const say = useSayEnded();
  const move = useSubmit();
  const [target, setTarget] = useState<string | null>(null);

  useEffect(() => {
    if (open) setTarget(null);
  }, [open]);

  const close = () => {
    move.end();
    onOpenChange(false);
  };

  // Sent over the revision the item was read at: a change since is refused, never undone.
  const send = async (to: string) => {
    if (sendMove) {
      await sendMove(to);
      return to;
    }
    const params = { id: item.id };
    const revision = item.revision;
    if (item.type === "collection") {
      await call(collectionRoutes.move, { params, body: { revision, parentId: to } });
    } else if (item.type === "dashboard") {
      await call(dashboardRoutes.move, { params, body: { revision, collectionId: to } });
    } else {
      await call(questionRoutes.move, { params, body: { revision, collectionId: to } });
    }
    return to;
  };

  // Where it is now is no choice, but it opens: what it holds may be.
  const here = item.collectionId;
  // The server's account of the move chosen: why it may not be made, and whose items it is taken from.
  const account = useMovePreview(item.type, item.id, target, open).data;
  const refused = account?.allowed === false;

  return (
    <SavingDialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={t("Move “{name}”", { name: item.name })}
      conflict={conflict}
      held={move.busy}
      late={lateLine(move)}
      description={
        item.type === "collection"
          ? t("Everything in it moves too, and takes the access of where it goes.")
          : t("It takes the access of where it goes.")
      }
    >
      <form
        className="app-dialog-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!target) return;
          const name = item.name;
          void move.run(() => send(target), {
            settle: () => invalidateContent(queryClient),
            done: (to) => {
              close();
              onMoved?.(to);
            },
            left: (end) => {
              void invalidateContent(queryClient);
              say(
                {
                  saved: () => t("Moved “{name}”", { name }),
                  open: (to) =>
                    void navigate({ to: "/collection/$id", params: { id: collectionParam(to) } }),
                  failed: t("Novi could not move “{name}”", { name }),
                },
                end,
              );
            },
          });
        }}
      >
        <Field label={t("Move to")}>
          <CollectionPicker
            value={target}
            onValueChange={setTarget}
            exclude={exclude}
            choosable={(node) => node.canEdit && node.id !== here}
            noneText={t("No other collection you can add to.")}
          />
        </Field>
        {account && target !== null ? <ThereLines kind={item.type} account={account} /> : null}
        <DialogError error={move.error ? withWhoCanChange(move.error) : null} />
        <DialogFooter>
          <Button disabled={move.busy} onClick={close}>
            {t("Cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={move.busy}
            disabled={target === null || refused}
          >
            {t("Move")}
          </Button>
        </DialogFooter>
      </form>
    </SavingDialog>
  );
}
