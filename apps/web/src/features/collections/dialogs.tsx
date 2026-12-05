import {
  type Collection,
  collectionRoutes,
  dashboardRoutes,
  type Item,
  isNoviError,
  questionRoutes,
  searchRoutes,
  trashRoutes,
} from "@novi/core";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { apiKey, call } from "../../api/index.ts";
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
} from "../../ui/index.ts";
import { CollectionPicker } from "./CollectionPicker.tsx";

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
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [parent, setParent] = useState<string | null>(parentId);
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (open) {
      setName("");
      setDescription("");
      setParent(parentId);
      setTried(false);
    }
  }, [open, parentId]);

  const create = useMutation({
    mutationFn: (input: { name: string; description: string; parentId: string }) =>
      call(collectionRoutes.create, {
        body: {
          name: input.name,
          description: input.description || null,
          parentId: input.parentId,
        },
      }),
    onSuccess: async (collection) => {
      await invalidateContent(queryClient);
      onOpenChange(false);
      onCreated?.(collection);
    },
  });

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
    create.mutate({ name: name.trim(), description: description.trim(), parentId: parent });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) create.reset();
        onOpenChange(next);
      }}
      title={t("New collection")}
      description={t("A collection holds questions, dashboards, and other collections.")}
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
        <DialogError error={create.isError && !nameError && !parentError ? create.error : null} />
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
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
  const [name, setName] = useState(collection.name);
  const [description, setDescription] = useState(collection.description ?? "");
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (open) {
      setName(collection.name);
      setDescription(collection.description ?? "");
      setTried(false);
    }
  }, [open, collection]);

  const save = useMutation({
    mutationFn: () =>
      call(collectionRoutes.update, {
        params: { id: collection.id },
        body: { name: name.trim(), description: description.trim() || null },
      }),
    onSuccess: async (saved) => {
      await invalidateContent(queryClient);
      onOpenChange(false);
      onRenamed?.(saved);
    },
  });

  const nameError =
    tried && name.trim() === "" ? t("A name is needed.") : bodyError(save.error, "name");

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) save.reset();
        onOpenChange(next);
      }}
      title={t("Rename collection")}
    >
      <form
        className="app-dialog-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          setTried(true);
          if (name.trim() !== "") save.mutate();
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
        <DialogError error={save.isError && !nameError ? save.error : null} />
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary" loading={save.isPending}>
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

/** Moves a collection, question, or dashboard to another collection. */
export function MoveDialog({ open, onOpenChange, item, exclude, onMoved }: MoveDialogProps) {
  const queryClient = useQueryClient();
  const [target, setTarget] = useState<string | null>(null);

  useEffect(() => {
    if (open) setTarget(null);
  }, [open]);

  const move = useMutation({
    mutationFn: async (to: string) => {
      if (item.type === "collection") {
        await call(collectionRoutes.move, { params: { id: item.id }, body: { parentId: to } });
      } else if (item.type === "dashboard") {
        await call(dashboardRoutes.move, { params: { id: item.id }, body: { collectionId: to } });
      } else {
        await call(questionRoutes.move, { params: { id: item.id }, body: { collectionId: to } });
      }
      return to;
    },
    onSuccess: async (to) => {
      await invalidateContent(queryClient);
      onOpenChange(false);
      onMoved?.(to);
    },
  });

  const excluded = new Set(exclude ?? []);
  if (item.collectionId) excluded.add(item.collectionId);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) move.reset();
        onOpenChange(next);
      }}
      title={t("Move “{name}”", { name: item.name })}
      description={
        item.type === "collection"
          ? t(
              "Everything in it moves with it. People see it where it goes, with that collection's access.",
            )
          : t("People see it where it goes, with that collection's access.")
      }
    >
      <form
        className="app-dialog-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (target) move.mutate(target);
        }}
      >
        <Field label={t("Move to")}>
          <CollectionPicker value={target} onValueChange={setTarget} exclude={excluded} />
        </Field>
        <DialogError error={move.isError ? move.error : null} />
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t("Cancel")}</Button>
          <Button
            type="submit"
            variant="primary"
            loading={move.isPending}
            disabled={target === null}
          >
            {t("Move")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
