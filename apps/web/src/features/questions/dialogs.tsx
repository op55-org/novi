import {
  isNoviError,
  type Question,
  questionRoutes,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { describe as describeQuery } from "@novi/query";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { apiKey, call, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogError,
  DialogFooter,
  ErrorState,
  Field,
  SkeletonText,
  TextArea,
  TextField,
} from "../../ui/index.ts";
import { CollectionPicker } from "../collections/CollectionPicker.tsx";
import { invalidateContent } from "../collections/dialogs.tsx";
import type { QuestionDraft } from "./draft.ts";
import type { QuestionMetadata } from "./metadata.ts";

export interface SaveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: QuestionDraft;
  metadata: QuestionMetadata;
  /** The name it is offered under: the sentence. */
  suggestedName: string;
  /** Where it goes unless the person picks another collection. */
  collectionId: string | null;
  /** The dashboard it goes on instead of a collection: it then belongs to that dashboard. */
  dashboardId?: string | undefined;
  /** "Save" for a new question, "Save as new" for a copy of a saved one. */
  title: string;
  onSaved: (question: Question) => void;
}

/** Saves the question as a new one: a name (the sentence by default), a description, and a collection. */
export function SaveDialog({
  open,
  onOpenChange,
  draft,
  metadata,
  suggestedName,
  collectionId,
  dashboardId,
  title,
  onSaved,
}: SaveDialogProps) {
  const me = useMe();
  const queryClient = useQueryClient();
  const [name, setName] = useState(suggestedName);
  const [description, setDescription] = useState("");
  const [collection, setCollection] = useState<string | null>(null);
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (open) {
      setName(suggestedName.slice(0, 255));
      setDescription("");
      setCollection(collectionId ?? me.user.personalCollectionId);
      setTried(false);
    }
  }, [open, suggestedName, collectionId, me.user.personalCollectionId]);

  const save = useMutation({
    mutationFn: (input: { name: string; description: string; collectionId: string }) =>
      call(questionRoutes.create, {
        body: {
          name: input.name,
          description: input.description || null,
          ...(dashboardId ? { dashboardId } : { collectionId: input.collectionId }),
          query: draft.query,
          visualization: draft.visualization,
          resultColumns: describeQuery(draft.query, metadata.provider),
        },
      }),
    onSuccess: async (question) => {
      await invalidateContent(queryClient);
      onOpenChange(false);
      onSaved(question);
    },
  });

  const nameError = tried && name.trim() === "" ? t("A name is needed.") : undefined;
  const collectionError =
    tried && collection === null && !dashboardId ? t("Choose where the question goes.") : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || (collection === null && !dashboardId)) return;
    save.mutate({
      name: name.trim(),
      description: description.trim(),
      collectionId: collection ?? "",
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) save.reset();
        onOpenChange(next);
      }}
      title={title}
      description={
        dashboardId
          ? undefined
          : t("Saved questions can be found, shared, and added to dashboards.")
      }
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
        {dashboardId ? null : (
          <Field label={t("Where it goes")} error={collectionError} required>
            <CollectionPicker value={collection} onValueChange={setCollection} />
          </Field>
        )}
        <DialogError error={save.isError ? save.error : null} />
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary" loading={save.isPending}>
            {dashboardId ? t("Add to dashboard") : t("Save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** Saves changes to a saved question, refused when someone saved it since it was read. */
export function useSaveChanges(question: Question | null, onSaved: (question: Question) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { draft: QuestionDraft; metadata: QuestionMetadata }) => {
      if (!question) throw new Error("There is no saved question to change.");
      return call(questionRoutes.update, {
        params: { id: question.id },
        body: {
          revision: question.revision,
          query: input.draft.query,
          visualization: input.draft.visualization,
          resultColumns: describeQuery(input.draft.query, input.metadata.provider),
        },
      });
    },
    onSuccess: async (saved) => {
      queryClient.setQueryData(apiKey(questionRoutes.get, { params: { id: saved.id } }), saved);
      await invalidateContent(queryClient);
      onSaved(saved);
    },
  });
}

/** Why saving changes failed, in words: someone else saved first, or the server's message. */
export function saveFailure(error: unknown): string {
  if (isNoviError(error) && error.code === "conflict") {
    return t(
      "Someone saved this question after you opened it. Save yours as a new question, or reload to see theirs.",
    );
  }
  return error instanceof Error ? error.message : t("Something went wrong. Try again.");
}

/** "View the SQL": the statement the question compiles to, read-only, from the server. */
export function SqlDialog({
  open,
  onOpenChange,
  query,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  query: StructuredQuery;
}) {
  const statement = useQuery({
    queryKey: ["question-sql", query],
    queryFn: ({ signal }) => call(runRoutes.sql, { body: { query } }, { signal }),
    enabled: open,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="large"
      title={t("The SQL")}
      description={t(
        "What this question sends to the data source. Values are sent apart from the text, as parameters.",
      )}
    >
      {statement.isPending ? (
        <SkeletonText lines={6} />
      ) : statement.isError ? (
        <ErrorState
          size="compact"
          title={t("Novi could not show the SQL")}
          error={statement.error}
          onRetry={() => void statement.refetch()}
        />
      ) : (
        <div className="question-sql">
          <pre className="question-sql__text">{statement.data.text}</pre>
          {statement.data.params.length > 0 ? (
            <>
              <h3 className="question-sql__heading">{t("Parameters")}</h3>
              <ol className="question-sql__params">
                {statement.data.params.map((param, index) => (
                  <li key={index}>
                    <code>{param === null ? "NULL" : JSON.stringify(param)}</code>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
        </div>
      )}
      <DialogFooter>
        <Button variant="primary" onClick={() => onOpenChange(false)}>
          {t("Close")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
