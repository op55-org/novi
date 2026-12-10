import {
  type ChangedQuestion,
  isNoviError,
  type QueryColumn,
  type Question,
  questionRoutes,
  runRoutes,
  type SqlStatement,
  type StructuredQuery,
} from "@novi/core";
import { describe as describeQuery } from "@novi/query";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { call, useMe } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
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
  useToast,
} from "../../ui/index.ts";
import { CollectionPicker } from "../collections/CollectionPicker.tsx";
import { invalidateContent, withWhoCanChange } from "../collections/dialogs.tsx";
import type { QuestionDraft } from "./draft.ts";
import type { QuestionMetadata } from "./metadata.ts";

/**
 * The columns a save stores with a built question, as `describe()` gives
 * them. A question written in SQL sends none: its columns are known only
 * from running it, and the server stores them then.
 */
export function savedColumns(
  draft: QuestionDraft,
  metadata: QuestionMetadata | undefined,
): { resultColumns?: QueryColumn[] } {
  return draft.query.type === "structured" && metadata
    ? { resultColumns: describeQuery(draft.query, metadata.provider) }
    : {};
}

export interface SaveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: QuestionDraft;
  /** What the query library knows of a built question's data; none for SQL. */
  metadata: QuestionMetadata | undefined;
  /** The name it is offered under: the sentence. */
  suggestedName: string;
  /** Where it goes unless the person picks another collection. */
  collectionId: string | null;
  /** "Save" for a new question, "Save as new" for a copy of a saved one. */
  title: string;
  /** Saved, while the page that asked is still there: the question, and the draft that was sent. */
  onSaved: (question: Question, sent: QuestionDraft) => void;
}

/**
 * Saves the question as a new one: a name (the sentence by default), a
 * description, and a collection. A save that was sent cannot be taken
 * back, so the dialog does not pretend it can: while it is on its way,
 * and through the reads that follow its answer, the dialog stays, and
 * Cancel, Escape, and its close button do nothing. Its answer acts on the
 * draft that was sent; when the page is left before the page has taken
 * it, nothing moves, and a line says what was saved.
 */
export function SaveDialog({
  open,
  onOpenChange,
  draft,
  metadata,
  suggestedName,
  collectionId,
  title,
  onSaved,
}: SaveDialogProps) {
  const me = useMe();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const save = useSubmit();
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

  const close = () => {
    save.end();
    onOpenChange(false);
  };

  const nameError = tried && name.trim() === "" ? t("A name is needed.") : undefined;
  const collectionError =
    tried && collection === null ? t("Choose where the question goes.") : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || collection === null) return;
    const sent = draft;
    const body = {
      name: name.trim(),
      description: description.trim() || null,
      collectionId: collection,
      query: sent.query,
      visualization: sent.visualization,
      ...savedColumns(sent, metadata),
    };
    // Held until the page has taken the answer: the reads that follow it are part of
    // the save, so the dialog cannot be closed between the answer and the page acting on it.
    void save.run(() => call(questionRoutes.create, { body }), {
      settle: () => invalidateContent(queryClient),
      done: (question) => {
        close();
        onSaved(question, sent);
      },
      doneAfterLeaving: (question) => {
        void invalidateContent(queryClient);
        toast({
          tone: "success",
          title: t("Saved “{name}”", { name: question.name }),
          action: {
            label: t("Open"),
            onAction: () =>
              void navigate({
                to: "/question/$id",
                params: { id: question.id },
                search: { q: undefined },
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
      title={title}
      held={save.busy}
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
        <DialogError error={save.error ? withWhoCanChange(save.error) : null} />
        <DialogFooter>
          <Button disabled={save.busy} onClick={close}>
            {t("Cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={save.busy}>
            {t("Save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/**
 * Names a question that belongs to a dashboard, for the dashboard's draft:
 * nothing is saved here, so the dialog closes at once and the dashboard's
 * Save saves it. `confirm` is what the button says.
 */
export function DashboardQuestionDialog({
  open,
  onOpenChange,
  title,
  confirm,
  initial,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  confirm: string;
  initial: { name: string; description: string | null };
  onConfirm: (named: { name: string; description: string | null }) => void;
}) {
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description ?? "");
  const [tried, setTried] = useState(false);
  useEffect(() => {
    if (!open) return;
    setName(initial.name.slice(0, 255));
    setDescription(initial.description ?? "");
    setTried(false);
  }, [open, initial.name, initial.description]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "") return;
    onConfirm({ name: name.trim(), description: description.trim() || null });
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={title}>
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <Field
          label={t("Name")}
          error={tried && name.trim() === "" ? t("A name is needed.") : undefined}
          required
        >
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
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary">
            {confirm}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/**
 * Saves changes to a saved question, sending the revision the draft was
 * started from (or the one the page's own saves made of it since): refused
 * when someone else saved it since. `send` sends it in turn with the
 * page's other saves of the question, and takes its answer.
 */
export function useSaveChanges(
  question: Question | null,
  send: (
    from: number,
    change: (revision: number) => Promise<ChangedQuestion>,
    sent: QuestionDraft,
  ) => Promise<unknown>,
  onSaved: () => void,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      draft: QuestionDraft;
      metadata: QuestionMetadata | undefined;
      revision: number;
    }) => {
      if (!question) throw new Error("There is no saved question to change.");
      const body = {
        query: input.draft.query,
        visualization: input.draft.visualization,
        ...savedColumns(input.draft, input.metadata),
      };
      return send(
        input.revision,
        (revision) =>
          call(questionRoutes.update, {
            params: { id: question.id },
            body: { revision, ...body },
          }),
        input.draft,
      );
    },
    onSuccess: async () => {
      await invalidateContent(queryClient);
      onSaved();
    },
  });
}

/** Why saving changes failed, in words: someone else saved first, or the server's message. */
export function saveFailure(error: unknown): string {
  if (isNoviError(error) && error.code === "conflict") {
    return t(
      "Someone saved this question after you opened it. Save yours as a new question, or undo your changes to see theirs.",
    );
  }
  return error instanceof Error ? error.message : t("Something went wrong. Try again.");
}

/**
 * "View the SQL": the statement the question compiles to, read-only, from
 * the server. "Edit as SQL" opens a new SQL query of it, which no longer
 * follows the built question; the dialog says so beside the button.
 */
export function SqlDialog({
  open,
  onOpenChange,
  query,
  onEditAsSql,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  query: StructuredQuery;
  /** Opens a new SQL query of the statement; absent where it cannot be written there. */
  onEditAsSql?: ((statement: SqlStatement) => void) | undefined;
}) {
  const statement = useQuery({
    queryKey: ["question-sql", query],
    queryFn: ({ signal }) => call(runRoutes.sql, { body: { query } }, { signal }),
    enabled: open,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange} size="large" title={t("SQL")}>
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
        {onEditAsSql && statement.data ? (
          <p className="question-sql__copy">
            {t("A copy in SQL no longer follows this question.")}
          </p>
        ) : null}
        <Button onClick={() => onOpenChange(false)}>{t("Close")}</Button>
        {onEditAsSql && statement.data ? (
          <Button
            variant="primary"
            onClick={() => {
              if (statement.data) onEditAsSql(statement.data);
            }}
          >
            {t("Edit as SQL")}
          </Button>
        ) : null}
      </DialogFooter>
    </Dialog>
  );
}

/** A SQL question's text, read-only, for someone who sees its answer and may not change its SQL. */
export function SqlTextDialog({
  open,
  onOpenChange,
  text,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  text: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} size="large" title={t("SQL")}>
      <div className="question-sql">
        <pre className="question-sql__text">{text}</pre>
      </div>
      <DialogFooter>
        <Button onClick={() => onOpenChange(false)}>{t("Close")}</Button>
      </DialogFooter>
    </Dialog>
  );
}
