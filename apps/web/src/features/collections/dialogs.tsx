import {
  type Collection,
  collectionRoutes,
  dashboardRoutes,
  type Item,
  isNoviError,
  NoviError,
  questionRoutes,
  searchRoutes,
  trashRoutes,
} from "@novi/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { apiKey, call } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogError,
  DialogFooter,
  Field,
  serverFieldErrors,
  TextArea,
  TextField,
  useToast,
} from "../../ui/index.ts";
import { CollectionPicker } from "./CollectionPicker.tsx";
import { collectionParam } from "./items.tsx";

/** Marks everything that lists content as stale, after something was made, moved, renamed, or trashed. */
export function invalidateContent(queryClient: QueryClient): Promise<void> {
  return Promise.all(
    [
      collectionRoutes.tree,
      collectionRoutes.get,
      collectionRoutes.items,
      trashRoutes.list,
      searchRoutes.recents,
      searchRoutes.search,
    ].map((contract) => queryClient.invalidateQueries({ queryKey: apiKey(contract) })),
  ).then(() => undefined);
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

/** Makes a collection: a name, a sentence about it, and where it goes. */
export function NewCollectionDialog({
  open,
  onOpenChange,
  parentId,
  onCreated,
}: NewCollectionDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const create = useSubmit();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [parent, setParent] = useState<string | null>(parentId);
  const [tried, setTried] = useState(false);

  // Each opening starts empty, in the place it was opened for.
  useEffect(() => {
    if (open) {
      setName("");
      setDescription("");
      setParent(parentId);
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
    tried && parent === null
      ? t("Choose where the collection goes.")
      : bodyError(create.error, "parentId");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || parent === null) return;
    const body = {
      name: name.trim(),
      description: description.trim() || null,
      parentId: parent,
    };
    void create.run(() => call(collectionRoutes.create, { body }), {
      settle: () => invalidateContent(queryClient),
      done: (collection) => {
        close();
        onCreated?.(collection);
      },
      doneAfterLeaving: (collection) => {
        void invalidateContent(queryClient);
        toast({
          tone: "success",
          title: t("Created “{name}”", { name: collection.name }),
          action: {
            label: t("Open"),
            onAction: () =>
              void navigate({
                to: "/collection/$id",
                params: { id: collectionParam(collection.id) },
              }),
          },
        });
      },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={t("New collection")}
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
          <CollectionPicker value={parent} onValueChange={setParent} />
        </Field>
        <DialogError
          error={create.error && !nameError && !parentError ? withWhoCanChange(create.error) : null}
        />
        <DialogFooter>
          <Button onClick={close}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary" loading={create.busy}>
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
  collection: { id: string; name: string; description: string | null };
  onRenamed?: (collection: Collection) => void;
}

/** Renames a collection and changes its description. */
export function RenameCollectionDialog({
  open,
  onOpenChange,
  collection,
  onRenamed,
}: RenameDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const save = useSubmit();
  const [name, setName] = useState(collection.name);
  const [description, setDescription] = useState(collection.description ?? "");
  const [tried, setTried] = useState(false);

  // The server's values are taken when the dialog opens or its collection
  // changes, never while it is open: a background read leaves what is typed.
  const opening = open ? collection.id : null;
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  if (opening !== openedFor) {
    setOpenedFor(opening);
    if (opening !== null) {
      setName(collection.name);
      setDescription(collection.description ?? "");
      setTried(false);
    }
  }

  const close = () => {
    save.end();
    onOpenChange(false);
  };

  const nameError =
    tried && name.trim() === "" ? t("A name is needed.") : bodyError(save.error, "name");

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={t("Rename collection")}
    >
      <form
        className="app-dialog-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          setTried(true);
          if (name.trim() === "") return;
          const id = collection.id;
          const body = { name: name.trim(), description: description.trim() || null };
          void save.run(() => call(collectionRoutes.update, { params: { id }, body }), {
            settle: () => invalidateContent(queryClient),
            done: (saved) => {
              close();
              onRenamed?.(saved);
            },
            doneAfterLeaving: (saved) => {
              void invalidateContent(queryClient);
              toast({
                tone: "success",
                title: t("Saved “{name}”", { name: saved.name }),
                action: {
                  label: t("Open"),
                  onAction: () =>
                    void navigate({
                      to: "/collection/$id",
                      params: { id: collectionParam(saved.id) },
                    }),
                },
              });
            },
          });
        }}
      >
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
        <DialogError error={save.error && !nameError ? withWhoCanChange(save.error) : null} />
        <DialogFooter>
          <Button onClick={close}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary" loading={save.busy}>
            {t("Save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export interface MoveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: Pick<Item, "type" | "id" | "name" | "collectionId">;
  /** For a collection: its own id and every collection inside it, which it cannot move into. */
  exclude?: ReadonlySet<string>;
  onMoved?: (to: string) => void;
}

/**
 * Moves a collection, question, or dashboard to another collection. A move
 * that was sent cannot be taken back, so while it is on its way the dialog
 * stays, and Cancel and Escape do nothing; when the screen goes away first,
 * a line says what was moved.
 */
export function MoveDialog({ open, onOpenChange, item, exclude, onMoved }: MoveDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const move = useSubmit();
  // A move that was sent cannot be taken back: while it is on its way, the dialog stays.
  const sending = useRef(false);
  const [target, setTarget] = useState<string | null>(null);

  useEffect(() => {
    if (open) setTarget(null);
  }, [open]);

  const close = () => {
    if (sending.current) return;
    move.end();
    onOpenChange(false);
  };

  const send = async (to: string) => {
    if (item.type === "collection") {
      await call(collectionRoutes.move, { params: { id: item.id }, body: { parentId: to } });
    } else if (item.type === "dashboard") {
      await call(dashboardRoutes.move, { params: { id: item.id }, body: { collectionId: to } });
    } else {
      await call(questionRoutes.move, { params: { id: item.id }, body: { collectionId: to } });
    }
    return to;
  };

  const excluded = new Set(exclude ?? []);
  if (item.collectionId) excluded.add(item.collectionId);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={t("Move “{name}”", { name: item.name })}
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
          if (!target || sending.current) return;
          const name = item.name;
          sending.current = true;
          void move.run(
            () =>
              send(target).finally(() => {
                sending.current = false;
              }),
            {
              settle: () => invalidateContent(queryClient),
              done: (to) => {
                close();
                onMoved?.(to);
              },
              doneAfterLeaving: (to) => {
                void invalidateContent(queryClient);
                toast({
                  tone: "success",
                  title: t("Moved “{name}”", { name }),
                  action: {
                    label: t("Open"),
                    onAction: () =>
                      void navigate({ to: "/collection/$id", params: { id: collectionParam(to) } }),
                  },
                });
              },
            },
          );
        }}
      >
        <Field label={t("Move to")}>
          <CollectionPicker
            value={target}
            onValueChange={setTarget}
            exclude={excluded}
            noneText={t("No other collection you can add to.")}
          />
        </Field>
        <DialogError error={move.error ? withWhoCanChange(move.error) : null} />
        <DialogFooter>
          <Button disabled={move.busy} onClick={close}>
            {t("Cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={move.busy} disabled={target === null}>
            {t("Move")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
