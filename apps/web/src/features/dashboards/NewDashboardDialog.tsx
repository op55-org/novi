import { type Dashboard, dashboardRoutes } from "@novi/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { call } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogError,
  DialogFooter,
  Field,
  TextArea,
  TextField,
} from "../../ui/index.ts";
import { CollectionPicker } from "../collections/CollectionPicker.tsx";
import { invalidateContent } from "../collections/dialogs.tsx";

export interface NewDashboardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collectionId: string | null;
  onCreated?: (dashboard: Dashboard) => void;
}

/** Makes an empty dashboard in a collection. */
export function NewDashboardDialog({
  open,
  onOpenChange,
  collectionId,
  onCreated,
}: NewDashboardDialogProps) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [collection, setCollection] = useState<string | null>(collectionId);
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (open) {
      setName("");
      setDescription("");
      setCollection(collectionId);
      setTried(false);
    }
  }, [open, collectionId]);

  const create = useMutation({
    mutationFn: (input: { name: string; description: string; collectionId: string }) =>
      call(dashboardRoutes.create, {
        body: {
          name: input.name,
          description: input.description || null,
          collectionId: input.collectionId,
        },
      }),
    onSuccess: async (dashboard) => {
      await invalidateContent(queryClient);
      onOpenChange(false);
      onCreated?.(dashboard);
    },
  });

  const nameError = tried && name.trim() === "" ? t("A name is needed.") : undefined;
  const collectionError =
    tried && collection === null ? t("Choose where the dashboard goes.") : undefined;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || collection === null) return;
    create.mutate({ name: name.trim(), description: description.trim(), collectionId: collection });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) create.reset();
        onOpenChange(next);
      }}
      title={t("New dashboard")}
      description={t(
        "A dashboard brings questions together on one page, with filters for all of them.",
      )}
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
        <Field label={t("Where it goes")} error={collectionError} required>
          <CollectionPicker value={collection} onValueChange={setCollection} />
        </Field>
        <DialogError error={create.isError ? create.error : null} />
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
            {t("Create dashboard")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
