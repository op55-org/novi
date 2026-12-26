import { type Dashboard, dashboardRoutes } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { call } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogError,
  DialogFooter,
  Field,
  TextArea,
  TextField,
  useToast,
} from "../../ui/index.ts";
import { CollectionPicker } from "../collections/CollectionPicker.tsx";
import { invalidateContent, MayBeMade, withWhoCanChange } from "../collections/dialogs.tsx";

export interface NewDashboardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collectionId: string | null;
  /** The name and description it starts with; none when absent. */
  initial?: { name: string; description: string | null };
  onCreated?: (dashboard: Dashboard) => void;
}

/** Makes an empty dashboard in a collection. */
export function NewDashboardDialog({
  open,
  onOpenChange,
  collectionId,
  initial,
  onCreated,
}: NewDashboardDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const create = useSubmit();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [collection, setCollection] = useState<string | null>(collectionId);
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (open) {
      setName(initial?.name ?? "");
      setDescription(initial?.description ?? "");
      setCollection(collectionId);
      setTried(false);
    }
  }, [open, collectionId, initial?.name, initial?.description]);

  // Closing ends this opening: an answer that comes later does not close or move anything.
  const close = () => {
    create.end();
    onOpenChange(false);
  };

  const nameError = tried && name.trim() === "" ? t("A name is needed.") : undefined;
  const collectionError =
    tried && collection === null ? t("Choose where the dashboard goes.") : undefined;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || collection === null) return;
    const body = {
      name: name.trim(),
      description: description.trim() || null,
      collectionId: collection,
    };
    // Sent again once its answer was late: whatever the first one made is told when it answers.
    if (create.late) create.end();
    void create.run(() => call(dashboardRoutes.create, { body }), {
      settle: () => invalidateContent(queryClient),
      done: (dashboard) => {
        close();
        onCreated?.(dashboard);
      },
      doneAfterLeaving: (dashboard) => {
        void invalidateContent(queryClient);
        toast({
          tone: "success",
          title: t("Created “{name}”", { name: dashboard.name }),
          action: {
            label: t("Open"),
            onAction: () => void navigate({ to: "/dashboard/$id", params: { id: dashboard.id } }),
          },
        });
      },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={t("New dashboard")}
      held={create.busy}
      late={create.late ? <MayBeMade name={name} in={collection} /> : null}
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
        <DialogError error={create.error ? withWhoCanChange(create.error) : null} />
        <DialogFooter>
          <Button data-while-held="" onClick={close}>
            {t("Cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={create.busy && !create.late}
            data-while-held={create.late ? "" : undefined}
          >
            {t("Create dashboard")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
