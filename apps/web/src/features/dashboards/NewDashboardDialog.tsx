import { type Dashboard, dashboardRoutes, dashboardStartSchema } from "@novi/core";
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
import { invalidateContent, withWhoCanChange } from "../collections/dialogs.tsx";

export interface NewDashboardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collectionId: string | null;
  /** The name and description it starts with; none when absent. */
  initial?: { name: string; description: string | null };
  onCreated?: (dashboard: Dashboard) => void;
  /** For an agent's draft, choose the name and place locally and open the editor. */
  onStart?: (choice: { name: string; description: string | null; collectionId: string }) => void;
}

/** Chooses where a dashboard goes. Only a blank one is created here. */
export function NewDashboardDialog({
  open,
  onOpenChange,
  collectionId,
  initial,
  onCreated,
  onStart,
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

  const choice = dashboardStartSchema.safeParse({ name, description, collectionId: collection });
  const fieldError = (field: "name" | "description" | "collectionId") =>
    tried && !choice.success
      ? choice.error.issues.find((issue) => issue.path[0] === field)?.message
      : undefined;
  const collectionError =
    tried && collection === null
      ? t("Choose where the dashboard goes.")
      : fieldError("collectionId");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (!choice.success) return;
    const body = choice.data;
    if (onStart) {
      onStart({ ...body, description: body.description ?? null });
      return;
    }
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
    >
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <Field label={t("Name")} error={fieldError("name")} required>
          <TextField value={name} onChange={(event) => setName(event.target.value)} autoFocus />
        </Field>
        <Field label={t("Description")} error={fieldError("description")} optional>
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
          <Button onClick={close}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary" loading={create.busy}>
            {onStart ? t("Open editor") : t("Create dashboard")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
