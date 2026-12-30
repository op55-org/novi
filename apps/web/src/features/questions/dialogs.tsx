import {
  type ChangedQuestion,
  isNoviError,
  ownedQuestionInputSchema,
  type QueryColumn,
  type Question,
  questionRoutes,
  runRoutes,
  type SqlStatement,
  type StructuredQuery,
} from "@novi/core";
import { describe as describeQuery } from "@novi/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { call, useMe } from "../../api/index.ts";
import { lateLine, type Save, useSaveMutation, useSayEnded, useSubmit } from "../../app/saving.tsx";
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
import {
  CollectionPicker,
  type PickedCollection,
  useShownCollection,
} from "../collections/CollectionPicker.tsx";
import { invalidateContent, withWhoCanChange } from "../collections/dialogs.tsx";
import type { QuestionDraft } from "./draft.ts";
import type { QuestionMetadata } from "./metadata.ts";
import { keptStarts, type Start, StartsWith, withStarts } from "./sql/starts.tsx";

/**
 * The columns a draft returns, as `describe()` gives them for a built
 * question: what a dashboard's draft of its own question is wired by until
 * it is saved. A question written in SQL has none until it runs. A save
 * sends none: the server stores the columns itself.
 */
export function draftColumns(
  draft: QuestionDraft,
  metadata: QuestionMetadata | undefined,
): QueryColumn[] {
  return draft.query.type === "structured" && metadata
    ? describeQuery(draft.query, metadata.provider, { functions: metadata.functions })
    : [];
}

export interface SaveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: QuestionDraft;
  /**
   * The name it is offered under: the sentence. One that arrives while the
   * dialog is open replaces the one before it, until the person types.
   */
  suggestedName: string;
  /**
   * Where it goes unless the person picks another collection: null for
   * their own, undefined while the page still reads it, when the dialog
   * waits to say. Taken once for each opening: whatever is read later does
   * not move a question between who can see it.
   */
  collectionId: string | null | undefined;
  /** "Save" for a new question, "Save as new" for a copy of a saved one. */
  title: string;
  /** For a copy: the saved question, and the revision of it that the draft was started from. */
  copyOf?: { id: string; revision: number } | undefined;
  /**
   * The saved question the draft is, when nothing of it was changed: its
   * description comes along, and the button says that a copy is made.
   */
  unchanged?: Pick<Question, "description"> | undefined;
  /** The variables of SQL that will start with the value they have, unless the person leaves one out. */
  starts?: readonly Start[] | undefined;
  /**
   * Saved, while the page that asked is still there: the question, the
   * draft it was made from, and the starts that were sent with it.
   */
  onSaved: (question: Question, sent: QuestionDraft, starts: readonly Start[]) => void;
}

/**
 * Saves the question as a new one: a name (the sentence by default), a
 * description, and a collection, filled once for each opening. It saves
 * only to a collection it shows, by its name and who can open it. A save
 * that was sent cannot be taken back, so the dialog does not pretend it
 * can: while it is on its way, and through the reads that follow its
 * answer, the dialog stays, and Cancel, Escape, and its close button do
 * nothing. Its answer acts on the draft that was sent; when the page is
 * left before the page has taken it, nothing moves, and a line says what
 * was saved.
 */
export function SaveDialog({
  open,
  onOpenChange,
  draft,
  suggestedName,
  collectionId,
  title,
  copyOf,
  unchanged,
  starts = [],
  onSaved,
}: SaveDialogProps) {
  const me = useMe();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const say = useSayEnded();
  const save = useSubmit();
  // What the person typed; until then, the name suggested, which may be told better later.
  const [typed, setTyped] = useState<string | null>(null);
  const name = typed ?? suggestedName.slice(0, 255);
  const [description, setDescription] = useState("");
  // Where it goes, as offered once for this opening or as the person chose; null until known.
  const [collection, setCollection] = useState<string | null>(null);
  const [picked, setPicked] = useState<PickedCollection | null>(null);
  const place = useShownCollection(open ? collection : null, picked);
  const waiting = collection === null || place.reading;
  const [tried, setTried] = useState(false);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const described = unchanged?.description ?? "";

  useEffect(() => {
    if (!open) return;
    setTyped(null);
    setDescription(described);
    setCollection(null);
    setPicked(null);
    setTried(false);
    setLeft(new Set());
  }, [open]);
  useEffect(() => {
    if (!open || collectionId === undefined) return;
    setCollection((held) => held ?? collectionId ?? me.user.personalCollectionId);
  }, [open, collectionId]);

  const close = () => {
    save.end();
    onOpenChange(false);
  };

  const nameError = tried && name.trim() === "" ? t("A name is needed.") : undefined;
  const placeError =
    tried && !waiting && place.shown === null ? t("Choose where the question goes.") : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || collection === null || place.shown === null) return;
    const sent = draft;
    const added = keptStarts(starts, left);
    const body = {
      name: name.trim(),
      description: description.trim() || null,
      collectionId: collection,
      query: withStarts(sent.query, added),
      visualization: sent.visualization,
      ...(sent.fromDraft === undefined ? {} : { draftId: sent.fromDraft }),
      ...(copyOf === undefined ? {} : { copyOf }),
    };
    // Held until the page has taken the answer: the reads that follow it are part of
    // the save, so the dialog cannot be closed between the answer and the page acting on it.
    void save.run(() => call(questionRoutes.create, { body }), {
      settle: () => invalidateContent(queryClient),
      done: (question) => {
        close();
        onSaved(question, sent, added);
      },
      left: (end) => {
        void invalidateContent(queryClient);
        say(
          {
            saved: ({ name }) => t("Saved “{name}”", { name }),
            open: ({ id }) =>
              void navigate({ to: "/question/$id", params: { id }, search: { q: undefined } }),
            failed: t("Novi could not save “{name}”", { name: body.name }),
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
      title={title}
      held={save.busy}
      late={lateLine(save)}
    >
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <Field label={t("Name")} error={nameError} required>
          <TextField
            value={name}
            onChange={(event) => setTyped(event.target.value)}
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
        <Field label={t("Where it goes")} error={placeError} required>
          <CollectionPicker
            value={collection}
            onValueChange={(id, chosen) => {
              setCollection(id);
              setPicked(chosen);
            }}
          />
        </Field>
        <StartsWith starts={starts} left={left} onLeave={setLeft} />
        <DialogError error={save.error ? withWhoCanChange(save.error) : null} />
        <DialogFooter>
          <Button disabled={save.busy} onClick={close}>
            {t("Cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={save.busy || waiting}>
            {unchanged ? t("Make a copy") : t("Save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** What the dialog below asks, held to what the dashboard's save takes. */
const namedQuestionSchema = ownedQuestionInputSchema.pick({ name: true, description: true });

/**
 * Names a question that belongs to a dashboard, for the dashboard's draft:
 * nothing is saved here, so the dialog closes at once and the dashboard's
 * Save saves it. What that save would refuse is said here, at its field.
 * `confirm` is what the button says. It is filled with `initial` once for
 * each opening; a name that arrives later replaces only one nobody typed
 * over.
 */
export function DashboardQuestionDialog({
  open,
  onOpenChange,
  title,
  note,
  confirm,
  initial,
  starts = [],
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** What confirming does that the person would not expect, under the title. */
  note?: string | undefined;
  confirm: string;
  initial: { name: string; description: string | null };
  /** The variables of SQL that will start with the value they have, unless the person leaves one out. */
  starts?: readonly Start[] | undefined;
  onConfirm: (
    named: { name: string; description: string | null },
    starts: readonly Start[],
  ) => void;
}) {
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [typed, setTyped] = useState<string | null>(null);
  const name = typed ?? initial.name.slice(0, 255);
  const [description, setDescription] = useState(initial.description ?? "");
  const [tried, setTried] = useState(false);
  useEffect(() => {
    if (!open) return;
    setTyped(null);
    setDescription(initial.description ?? "");
    setTried(false);
    setLeft(new Set());
  }, [open]);
  const named = namedQuestionSchema.safeParse({ name, description });
  const errorAt = (field: "name" | "description") =>
    tried && !named.success
      ? named.error.issues.find((issue) => issue.path[0] === field)?.message
      : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (named.success) onConfirm(named.data, keptStarts(starts, left));
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={title} description={note}>
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <Field label={t("Name")} error={errorAt("name")} required>
          <TextField value={name} onChange={(event) => setTyped(event.target.value)} autoFocus />
        </Field>
        <Field label={t("Description")} error={errorAt("description")} optional>
          <TextArea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            rows={2}
          />
        </Field>
        <StartsWith starts={starts} left={left} onLeave={setLeft} />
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
 * Changes sent to be saved: the draft as it was, and the values its
 * variables start with from now on, which are sent with it and come into
 * the draft only once they are saved.
 */
interface SentChanges {
  draft: QuestionDraft;
  revision: number;
  starts: readonly Start[];
}

/**
 * Saves changes to a saved question, sending the revision the draft was
 * started from (or the one the page's own saves made of it since): refused
 * when someone else saved it since. `send` sends it in turn with the
 * page's other saves of the question, and takes its answer; the save is
 * sent (`isSent`) once its turn has come.
 */
export function useSaveChanges(
  question: Question | null,
  send: (
    from: number,
    change: (revision: number) => Promise<ChangedQuestion>,
    sent: QuestionDraft,
    starts: readonly Start[],
  ) => Promise<unknown>,
  {
    onSaved,
    onRefused,
  }: {
    onSaved: (sent: SentChanges) => void;
    onRefused: (error: Error, sent: QuestionDraft) => void;
  },
): Save<unknown, SentChanges> {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const say = useSayEnded();
  const [sending, setSending] = useState(false);
  const save = useSaveMutation({
    target: question?.id ?? null,
    mutationFn: (input: SentChanges) => {
      if (!question) throw new Error("There is no saved question to change.");
      const body = {
        query: withStarts(input.draft.query, input.starts),
        visualization: input.draft.visualization,
        ...(input.draft.fromDraft === undefined ? {} : { draftId: input.draft.fromDraft }),
      };
      return send(
        input.revision,
        (revision) => {
          setSending(true);
          return call(questionRoutes.update, {
            params: { id: question.id },
            body: { revision, ...body },
          });
        },
        input.draft,
        input.starts,
        // Sent until the page has taken the answer: until then it cannot tell what is unsaved.
      ).finally(() => setSending(false));
    },
    onSuccess: async (_answer, sent) => {
      await invalidateContent(queryClient);
      onSaved(sent);
    },
    onError: (error, { draft }) => onRefused(error, draft),
    onLeft: (end) => {
      if (!question) return;
      const { id, name } = question;
      const open = () =>
        void navigate({ to: "/question/$id", params: { id }, search: { q: undefined } });
      say(
        {
          saved: () => t("Saved “{name}”", { name }),
          open,
          failed: t("Novi could not save “{name}”", { name }),
          back: open,
        },
        end,
      );
    },
  });
  return { ...save, isSent: save.isSent && sending };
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
  // A question over several data sources is no one source's SQL: it is not copied as one.
  const editable =
    onEditAsSql !== undefined &&
    statement.data !== undefined &&
    statement.data.inputs === undefined;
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
          {/* Over several data sources: each input as its source receives it, then what combines them. */}
          {statement.data.inputs?.map((input, index) => (
            <section key={index} className="question-sql__part">
              <h3 className="question-sql__heading">
                {t("{name} from {source}", { name: input.name, source: input.source })}
              </h3>
              <StatementText text={input.text} params={input.params} under />
            </section>
          ))}
          {statement.data.inputs ? (
            <h3 className="question-sql__heading">{t("Combined")}</h3>
          ) : null}
          <StatementText
            text={statement.data.text}
            params={statement.data.params}
            under={statement.data.inputs !== undefined}
          />
        </div>
      )}
      <DialogFooter>
        {editable ? (
          <p className="question-sql__copy">
            {t("A copy in SQL no longer follows this question.")}
          </p>
        ) : null}
        <Button onClick={() => onOpenChange(false)}>{t("Close")}</Button>
        {editable ? (
          <Button
            variant="primary"
            onClick={() => {
              if (statement.data) onEditAsSql?.(statement.data);
            }}
          >
            {t("Edit as SQL")}
          </Button>
        ) : null}
      </DialogFooter>
    </Dialog>
  );
}

/** A statement's text, and the values bound to its placeholders; `under` a heading of its own. */
function StatementText({
  text,
  params,
  under = false,
}: {
  text: string;
  params: SqlStatement["params"];
  under?: boolean;
}) {
  const Heading = under ? "h4" : "h3";
  return (
    <>
      <pre className="question-sql__text">{text}</pre>
      {params.length > 0 ? (
        <>
          <Heading className="question-sql__heading">{t("Parameters")}</Heading>
          <ol className="question-sql__params">
            {params.map((param, index) => (
              <li key={index}>
                <code>{param === null ? "NULL" : JSON.stringify(param)}</code>
              </li>
            ))}
          </ol>
        </>
      ) : null}
    </>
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
