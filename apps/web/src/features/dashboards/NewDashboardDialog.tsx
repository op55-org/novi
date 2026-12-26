import { type Dashboard, dashboardRoutes, dashboardStartSchema, isNoviError } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { call } from "../../api/index.ts";
import { useSayEnded, useSubmit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogError,
  DialogFooter,
  errorMessage,
  Field,
  TextArea,
  TextField,
} from "../../ui/index.ts";
import {
  CollectionPicker,
  type PickedCollection,
  useShownCollection,
} from "../collections/CollectionPicker.tsx";
import { invalidateContent, MayBeMade, withWhoCanChange } from "../collections/dialogs.tsx";

export interface NewDashboardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collectionId: string | null;
  /** The name and description it starts with; none when absent. */
  initial?: { name: string; description: string | null };
  /** Made, while the person is still there, with what to say of it besides (`MadeDashboard`). */
  onCreated?: (dashboard: Dashboard, note?: string) => void;
  /**
   * For an agent's draft: what was chosen goes to its editor, which makes
   * the dashboard with its first save. Nothing is made here.
   */
  onStart?: (choice: StartChoice) => void;
  /** Makes the dashboard from what was chosen, such as a copy of another; a blank one when absent. */
  make?: (choice: StartChoice) => Promise<MadeDashboard>;
  /** What the dialog and its button say; opening an editor on a new dashboard when absent. */
  words?: { title: string; confirm: string; description?: string | undefined };
  /** What a save refused of the choice given, said at its field until it is changed. */
  refused?: Partial<Record<keyof StartChoice, string>>;
}

/** A dashboard as it was made, and what to say of it besides that it was. */
export interface MadeDashboard {
  dashboard: Dashboard;
  note?: string | undefined;
}

/** What a dashboard starts with: its name, what it is about, and the collection it goes in. */
export interface StartChoice {
  name: string;
  description: string | null;
  collectionId: string;
}

/** Chooses what a dashboard starts with, and where it goes. */
export function NewDashboardDialog({
  open,
  onOpenChange,
  collectionId,
  initial,
  onCreated,
  onStart,
  make = async (body) => ({ dashboard: await call(dashboardRoutes.create, { body }) }),
  words,
  refused,
}: NewDashboardDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const say = useSayEnded();
  const create = useSubmit();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [collection, setCollection] = useState<string | null>(collectionId);
  const [picked, setPicked] = useState<PickedCollection | null>(null);
  const place = useShownCollection(open ? collection : null, picked);
  const [tried, setTried] = useState(false);

  // What each field was offered with. One offered with something else while the dialog is open (a
  // copy's, read again) takes that where it is as it was offered; what was typed stays.
  const offered = useRef<{ name: string; description: string; collection: string | null } | null>(
    null,
  );
  useEffect(() => {
    const before = offered.current;
    if (!open) {
      offered.current = null;
      return;
    }
    const next = {
      name: initial?.name ?? "",
      description: initial?.description ?? "",
      collection: collectionId,
    };
    offered.current = next;
    if (before === null) {
      setTried(false);
      setPicked(null);
    }
    setName((now) => (before === null || now === before.name ? next.name : now));
    setDescription((now) =>
      before === null || now === before.description ? next.description : now,
    );
    setCollection((now) => (before === null || now === before.collection ? next.collection : now));
  }, [open, collectionId, initial?.name, initial?.description]);

  // Closing ends this opening: an answer that comes later does not close or move anything.
  const close = () => {
    create.end();
    onOpenChange(false);
  };

  const choice = dashboardStartSchema.safeParse({ name, description, collectionId: collection });
  const fieldError = (field: keyof StartChoice) => {
    const wrong =
      tried && !choice.success
        ? choice.error.issues.find((issue) => issue.path[0] === field)?.message
        : undefined;
    if (wrong !== undefined) return wrong;
    const given = {
      name: initial?.name ?? "",
      description: initial?.description ?? "",
      collectionId,
    };
    const now = { name, description, collectionId: collection };
    return now[field] === given[field] ? refused?.[field] : undefined;
  };
  // A refusal that names the collection sent is said there and nowhere else, until another is chosen.
  const placeRefused = isNoviError(create.error) ? create.error.details?.collectionId : undefined;
  const refusedPlace =
    placeRefused !== undefined && placeRefused === collection
      ? errorMessage(withWhoCanChange(create.error))
      : undefined;
  const collectionError =
    tried && !place.reading && place.shown === null
      ? t("Choose where the dashboard goes.")
      : (fieldError("collectionId") ?? refusedPlace);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    // Whoever can open the place will see the dashboard: it goes only where the field says it does.
    if (!choice.success || place.shown === null) return;
    const chosen: StartChoice = {
      ...choice.data,
      description: choice.data.description ?? null,
    };
    if (onStart) {
      onStart(chosen);
      return;
    }
    // Sent again once its answer was late: whatever the first one made is told when it answers.
    if (create.late) create.end();
    void create.run(() => make(chosen), {
      settle: () => invalidateContent(queryClient),
      done: ({ dashboard, note }) => {
        close();
        onCreated?.(dashboard, note);
      },
      left: (end) => {
        void invalidateContent(queryClient);
        say(
          {
            saved: ({ dashboard }) => t("Created “{name}”", { name: dashboard.name }),
            note: ({ note }) => note,
            open: ({ dashboard }) =>
              void navigate({ to: "/dashboard/$id", params: { id: dashboard.id } }),
            failed: t("Novi could not create “{name}”", { name: chosen.name }),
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
      title={words?.title ?? t("New dashboard")}
      description={words?.description}
      held={create.busy}
      late={create.late ? <MayBeMade name={name} in={collection} /> : null}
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
          <CollectionPicker
            value={collection}
            onValueChange={(id, chosen) => {
              setCollection(id);
              setPicked(chosen);
            }}
          />
        </Field>
        <DialogError
          error={create.error && placeRefused === undefined ? withWhoCanChange(create.error) : null}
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
            {words?.confirm ?? (onStart ? t("Open editor") : t("Create dashboard"))}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
