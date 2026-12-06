import {
  type ChangedQuestion,
  type Collection,
  collectionRoutes,
  type DownloadFormat,
  newId,
  type OwnedQuestion,
  type Question,
  questionRoutes,
  routeUrl,
  runRoutes,
  type Visualization as StoredVisualization,
  type StructuredQuery,
} from "@novi/core";
import {
  describe as describeQuery,
  type EditResult,
  hasErrors,
  requiredMetadata,
  resolve,
  sameExpr,
  sentence,
} from "@novi/query";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowLeft, Code, Ellipsis, FolderInput, Redo2, Trash2, Undo2, X } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { apiKey, apiQuery, call, useMe } from "../../api/index.ts";
import { useKeptWork, useUnkeptWork } from "../../app/keep.ts";
import { useInTurn, useLeaveSignal } from "../../app/saving.tsx";
import { useKeepOnEnd } from "../../app/session.ts";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import {
  Button,
  ConfirmDialog,
  ErrorState,
  errorMessage,
  IconButton,
  isMac,
  Link,
  Loading,
  Menu,
  type MenuEntry,
  Notice,
  Skeleton,
  useToast,
} from "../../ui/index.ts";
import { invalidateContent, MoveDialog } from "../collections/dialogs.tsx";
import { CollectionCrumbLink, collectionName, collectionParam } from "../collections/items.tsx";
import { keepStashedEditForSignIn, returnQuestion, stashedEditKey } from "../dashboards/stash.ts";
import { useReportZone } from "../filters/index.ts";
import { downloadRun } from "../runs/index.ts";
import { preloadDrawing } from "../visualization/index.ts";
import { takeChangedQuestion } from "./changes.ts";
import {
  DashboardQuestionDialog,
  SaveDialog,
  SqlDialog,
  saveFailure,
  useSaveChanges,
} from "./dialogs.tsx";
import {
  draftAddress,
  draftOf,
  keptKeyOf,
  type QuestionDraft,
  readDraftAddress,
  sameContent,
  sameDraft,
  savedDraft,
} from "./draft.ts";
import { carry, type EditNotice, editorReducer, initialEditor } from "./history.ts";
import { type QuestionMetadata, useQuestionMetadata } from "./metadata.ts";
import { sentenceText } from "./naming.ts";
import { ResultArea } from "./result/ResultArea.tsx";
import { type RunRequest, useQuestionRun } from "./runs.ts";
import { QuestionSentence } from "./sentence/QuestionSentence.tsx";
import { TitleField } from "./TitleField.tsx";

export interface QuestionEditorProps {
  /**
   * The draft to start from: the address's, the saved question's, or a new
   * one on a table. A saved question's carries the revision it was started
   * from, which saving sends.
   */
  initial: QuestionDraft;
  /** The saved question being looked at or changed, as last read; null for a new one. */
  question: Question | null;
  /**
   * The dashboard a new question is built for: it belongs to that
   * dashboard, and the page goes back to it with the question placed, to be
   * saved with the dashboard.
   */
  forDashboard?: string | undefined;
  /** The question of the dashboard's own being changed, as the dashboard's draft has it. */
  owned?: OwnedQuestion | undefined;
}

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/**
 * A question being asked: its sentence, edited part by part with undo and
 * redo; its answer, run again as the sentence changes; and saving. The
 * unsaved draft is kept in the tab and named in the address (`?q=`), so
 * reload, back, and forward bring it back; leaving a saved question with
 * unsaved changes asks first. What the person may do comes from the API.
 */
export function QuestionEditor({ initial, question, forDashboard, owned }: QuestionEditorProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const search = useSearch({ strict: false }) as { q?: string | undefined };
  const keep = useKeptWork();
  const [state, dispatch] = useReducer(editorReducer, initial, initialEditor);
  const present = state.present;
  const query = present.query;
  const latestPresent = useRef(present);
  latestPresent.current = present;

  // The saved question at each revision this page has read: a draft is compared with the one it
  // was started from. A draft started from a revision the page never read has unsaved changes.
  const known = useRef(new Map<number, QuestionDraft>());
  const latest = useMemo(() => (question ? savedDraft(question) : null), [question]);
  if (question && latest) known.current.set(question.revision, latest);
  const saved =
    question === null || present.revision === undefined
      ? undefined
      : known.current.get(present.revision);
  const dirty = saved === undefined || !sameContent(present, saved);
  const changed = question !== null && dirty;

  // A newer version read in the background is taken only when nothing is unsaved, or when it says
  // what the draft says (a save whose answer the page never had, such as one on its way when the
  // session ended); otherwise the draft keeps its revision, and saving meets the server's conflict.
  useEffect(() => {
    if (!question || !latest || present.revision === undefined) return;
    if (question.revision <= present.revision) return;
    const unchanged = saved !== undefined && sameContent(present, saved);
    if (unchanged || sameContent(present, latest)) dispatch({ type: "reset", draft: latest });
  }, [question, latest, present, saved]);

  // Herceg arrives while the first run goes.
  useEffect(() => {
    void preloadDrawing();
  }, []);

  const { metadata, error: metadataError, retry: retryMetadata } = useQuestionMetadata(query);
  const canQuery = metadata?.canQuery(query) ?? false;
  // Someone who may build on this data source keeps the sentence's controls even on a draft
  // they may not run (a question opened with less access, or access that changed): they repair
  // it by removing parts, choosing other data, or Undo. What is offered is what they may run.
  const mayBuild = metadata?.datasource?.access.canQuery ?? canQuery;
  const canChangeChart = canQuery || question?.actions.edit === true;

  // -- The address follows the draft, and the draft follows the address (back, forward) --
  // A draft and its revision travel together: each entry of the history names both.
  const seen = useRef(search.q);
  const replaceNext = useRef(false);
  useEffect(() => {
    const q = search.q;
    let holds: boolean;
    if (!changed && question !== null) holds = q === undefined;
    else if (q === undefined) holds = false;
    else {
      const read = readDraftAddress(keep, q);
      holds = read.kind === "draft" && sameDraft(read.draft, present);
    }
    if (holds || q !== seen.current) return;
    const next = question !== null && !changed ? undefined : draftAddress(keep, present);
    seen.current = next;
    void navigate({
      to: ".",
      search: (previous: Record<string, unknown>) => ({ ...previous, q: next }),
      replace: replaceNext.current,
    });
    replaceNext.current = false;
  }, [present, changed]);
  useEffect(() => {
    if (search.q === seen.current) return;
    seen.current = search.q;
    if (search.q === undefined && latest === null) return;
    const read = search.q === undefined ? undefined : readDraftAddress(keep, search.q);
    const next = read === undefined ? latest : read.kind === "draft" ? read.draft : null;
    if (next === null) {
      // An address naming nothing this page may open never takes the draft away: it is made to
      // name the draft on screen instead.
      const own = question !== null && !changed ? undefined : draftAddress(keep, present);
      seen.current = own;
      void navigate({
        to: ".",
        search: (previous: Record<string, unknown>) => ({ ...previous, q: own }),
        replace: true,
      });
      return;
    }
    if (next && !sameDraft(next, present)) dispatch({ type: "replace", draft: next });
  }, [search.q]);

  // -- Leaving a saved question with unsaved changes asks first --
  // Work this browser keeps in memory alone (its storage refused it) is lost by a reload or by
  // closing the tab: the page asks before either, and says so where the save buttons are.
  const unkept = useUnkeptWork([
    keptKeyOf(keep, search.q),
    forDashboard ? stashedEditKey(forDashboard) : null,
  ]);
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) => current.pathname !== next.pathname,
    disabled: !changed,
    enableBeforeUnload: changed,
    withResolver: true,
  });
  // The draft is in the tab's store already. When the session ends unasked, so is the dashboard's
  // draft it is built for, for as long as the person takes to sign in again.
  useKeepOnEnd(() => {
    if (forDashboard) keepStashedEditForSignIn(keep, forDashboard);
  });

  // -- Editing --
  const onEdit = useCallback((edit: (query: StructuredQuery) => EditResult) => {
    replaceNext.current = false;
    dispatch({ type: "edit", edit });
  }, []);
  const onVisualizationChange = useCallback(
    (visualization: StoredVisualization, merge?: string) => {
      replaceNext.current = merge !== undefined;
      dispatch({ type: "visualization", visualization, merge });
    },
    [],
  );
  const undo = useCallback(() => dispatch({ type: "undo" }), []);
  const redo = useCallback(() => dispatch({ type: "redo" }), []);
  // While a dialog is open (one whose save is on its way included), the page beneath takes no edits.
  const covered = useRef(false);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (covered.current) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || isTyping(event.target)) return;
      const key = event.key.toLowerCase();
      if (key === "z" && !event.shiftKey) {
        event.preventDefault();
        undo();
      } else if ((key === "z" && event.shiftKey) || key === "y") {
        event.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [undo, redo]);
  const onDrill = useCallback(
    (next: StructuredQuery) => {
      void navigate({
        to: "/question/new",
        search: { q: draftAddress(keep, draftOf(next)), dashboard: forDashboard },
      });
    },
    [navigate, forDashboard, keep],
  );

  // -- Running --
  const problems = useMemo(
    () =>
      metadata
        ? resolve(query, metadata.provider, { supports: metadata.supports }).diagnostics
        : [],
    [query, metadata],
  );
  const broken = hasErrors(problems);
  const problemId = useId();
  // The saved question runs by its route only as the page last read it: the route runs what the
  // server has now, which a draft of an older revision does not ask.
  const asSaved =
    question !== null &&
    saved !== undefined &&
    present.revision === question.revision &&
    sameExpr(query, saved.query);
  const request = useMemo<RunRequest | null>(() => {
    if (question !== null && saved !== undefined && asSaved) {
      return {
        kind: "question",
        questionId: question.id,
        revision: question.revision,
        query: saved.query,
      };
    }
    if (!metadata || broken || !canQuery) return null;
    return { kind: "query", query };
  }, [question, saved, asSaved, metadata, broken, canQuery, query]);
  // An answer for another revision than the page shows: the question is read again.
  const { runner, snapshot } = useQuestionRun(request, () => {
    if (question) {
      void queryClient.invalidateQueries({
        queryKey: apiKey(questionRoutes.get, { params: { id: question.id } }),
      });
    }
  });
  // Dates and times in filters are the report's, the zone its answers are in.
  const timeZone = useReportZone(
    snapshot.result?.timeZone,
    query?.type === "structured" ? query.options?.timeZone : undefined,
  );

  // -- Names and saving --
  const parts = useMemo(
    () => (metadata ? sentence(query, metadata.provider, { supports: metadata.supports }) : []),
    [query, metadata],
  );
  const suggestedName = sentenceText(parts);
  const name = question?.name ?? (suggestedName || t("New question"));
  // Every row of what the page runs: the saved question by its route, a draft as a query.
  const onDownload = useCallback(
    (format: DownloadFormat) => {
      if (!request) return;
      const download =
        request.kind === "question"
          ? downloadRun(
              routeUrl(runRoutes.downloadQuestion.path, { id: request.questionId }),
              { format },
              name,
            )
          : downloadRun(
              routeUrl(runRoutes.downloadAdHoc.path),
              { format, query: request.query },
              name,
            );
      download.catch((error: unknown) =>
        toast({
          title: t("Novi could not download this question"),
          description: errorMessage(error),
          tone: "error",
        }),
      );
    },
    [request, name, toast],
  );
  const [dialog, setDialog] = useState<
    "save" | "save-as" | "dashboard" | "sql" | "move" | "trash" | null
  >(null);
  covered.current = dialog !== null || blocker.status === "blocked";
  const leaving = useLeaveSignal();
  // Every save of the question goes in turn (a rename, Save changes, a move, the trash), each on
  // top of the page's own saves before it. Its answer acts on what was sent: every draft started
  // from the revision it was sent at moves onto the revision it made, and what changed since it
  // was sent stays a change.
  const inTurn = useInTurn();
  const sendChange = useCallback(
    (from: number, change: (revision: number) => Promise<ChangedQuestion>, sent?: QuestionDraft) =>
      inTurn.run(from, async (revision) => {
        const answer = await change(revision);
        const next = takeChangedQuestion(queryClient, answer);
        const draft = next ? savedDraft(next) : null;
        if (next && draft) {
          const before = known.current.get(revision) ?? draft;
          known.current.set(next.revision, draft);
          replaceNext.current = true;
          dispatch({ type: "carried", from: revision, sent: sent ?? before, saved: draft });
        }
        return answer;
      }),
    [inTurn, queryClient],
  );
  const saveChanges = useSaveChanges(question, sendChange, () =>
    toast({ title: t("Saved"), tone: "success" }),
  );
  const rename = useCallback(
    (name: string) => {
      if (!question) return Promise.reject(new Error("There is no saved question."));
      const id = question.id;
      return sendChange(question.revision, (revision) =>
        call(questionRoutes.update, { params: { id }, body: { revision, name } }),
      );
    },
    [question, sendChange],
  );
  const trash = useMutation({
    mutationFn: () => {
      if (!question) throw new Error("There is no saved question.");
      const id = question.id;
      return sendChange(question.revision, (revision) =>
        call(questionRoutes.trash, { params: { id }, body: { revision } }),
      );
    },
    onSuccess: async () => {
      await invalidateContent(queryClient);
      await queryClient.invalidateQueries({ queryKey: apiKey(questionRoutes.get) });
    },
  });

  const collection = useQuery({
    ...apiQuery(collectionRoutes.get, { params: { id: question?.collectionId ?? "" } }),
    enabled: question?.collectionId != null,
  });

  const queryChanged = question !== null && !asSaved;
  const mayEditSaved = question?.actions.edit === true && (!queryChanged || question.canEditQuery);
  const canWriteNative = metadata?.datasource?.access.canWriteNative === true;

  const moreEntries: MenuEntry[] = [];
  if (canWriteNative && metadata && !broken) {
    moreEntries.push({
      label: t("View the SQL"),
      icon: <Code aria-hidden />,
      onSelect: () => setDialog("sql"),
    });
  }
  if (question?.actions.move || question?.actions.trash) {
    if (moreEntries.length > 0) moreEntries.push({ kind: "separator" });
    if (question.actions.move) {
      moreEntries.push({
        label: t("Move"),
        icon: <FolderInput aria-hidden />,
        onSelect: () => setDialog("move"),
      });
    }
    if (question.actions.trash) {
      moreEntries.push({
        label: t("Move to trash"),
        icon: <Trash2 aria-hidden />,
        danger: true,
        onSelect: () => setDialog("trash"),
      });
    }
  }

  const undoLabel = isMac() ? "⌘Z" : "Ctrl Z";
  const actions = (
    <>
      {forDashboard ? (
        <IconButton
          label={t("Back to the dashboard")}
          icon={<ArrowLeft />}
          variant="quiet"
          onClick={() =>
            void navigate({ to: "/dashboard/$id", params: { id: forDashboard }, search: {} })
          }
        />
      ) : null}
      {mayBuild || canChangeChart ? (
        <>
          <IconButton
            label={t("Undo")}
            shortcut={undoLabel}
            icon={<Undo2 />}
            variant="quiet"
            disabled={state.past.length === 0}
            onClick={undo}
          />
          <IconButton
            label={t("Redo")}
            shortcut={isMac() ? "⇧⌘Z" : "Ctrl Y"}
            icon={<Redo2 />}
            variant="quiet"
            disabled={state.future.length === 0}
            onClick={redo}
          />
        </>
      ) : null}
      {moreEntries.length > 0 ? (
        <Menu
          align="end"
          trigger={<IconButton label={t("More")} icon={<Ellipsis />} variant="quiet" />}
          entries={moreEntries}
        />
      ) : null}
      {question === null ? (
        canQuery && metadata ? (
          <Button
            variant="primary"
            disabled={broken}
            onClick={() => setDialog(forDashboard ? "dashboard" : "save")}
          >
            {forDashboard ? (owned ? t("Apply to dashboard") : t("Add to dashboard")) : t("Save")}
          </Button>
        ) : null
      ) : changed ? (
        <>
          {canQuery && metadata ? (
            <Button
              variant={mayEditSaved ? "secondary" : "primary"}
              disabled={broken}
              onClick={() => setDialog("save-as")}
            >
              {t("Save as new")}
            </Button>
          ) : null}
          {mayEditSaved && metadata ? (
            <Button
              variant="primary"
              disabled={broken}
              loading={saveChanges.isPending}
              onClick={() =>
                saveChanges.mutate(
                  { draft: present, metadata, revision: present.revision ?? question.revision },
                  {
                    onError: (error) =>
                      toast({
                        title: t("Novi could not save your changes"),
                        description: saveFailure(error),
                        tone: "error",
                      }),
                  },
                )
              }
            >
              {t("Save changes")}
            </Button>
          ) : null}
        </>
      ) : null}
      {unkept ? <UnkeptLine /> : null}
    </>
  );

  const crumbs = useCrumbs(question, collection.data, name);

  if (metadataError && !metadata) {
    return (
      <Page title={name} crumbs={crumbs} width="full">
        <ErrorState
          title={t("Novi could not load this question's data")}
          error={metadataError}
          onRetry={retryMetadata}
          headingLevel={1}
        />
      </Page>
    );
  }

  const sentenceView = metadata ? (
    <QuestionSentence
      query={query}
      metadata={metadata}
      timeZone={timeZone}
      problemId={broken ? problemId : undefined}
      onEdit={mayBuild ? onEdit : undefined}
      className="question-page__sentence"
    />
  ) : (
    <Loading label={t("Loading the question")}>
      <Skeleton width="60%" height={34} />
    </Loading>
  );

  // A draft that cannot run says why in one line where its answer would be: a part the data
  // source cannot run (marked in the sentence, which takes this line as its description), or a
  // table the person may not build on, and who can change that.
  const blocked =
    metadata && !broken && !canQuery && !asSaved ? blockedTable(query, metadata) : undefined;
  let stageNotice: ReactNode;
  if (blocked !== undefined) {
    stageNotice = (
      <p className="question-problem">
        {t(
          "You don't have access to build questions on {table}. An administrator can give you access.",
          {
            table: blocked,
          },
        )}
      </p>
    );
  } else if (metadata && broken) {
    stageNotice = (
      <p className="question-problem" id={problemId}>
        {problems.find((problem) => problem.severity === "error")?.message ?? ""}
      </p>
    );
  }

  return (
    <Page title={name} crumbs={crumbs} width="full">
      <div className="question-page">
        {question === null ? (
          <header className="question-page__header">
            <h1 className="visually-hidden">{t("New question")}</h1>
            {sentenceView}
            <div className="question-page__actions">{actions}</div>
          </header>
        ) : (
          <>
            <header className="question-page__header">
              <div className="question-page__titles">
                {question.actions.rename ? (
                  <TitleField question={question} rename={rename} />
                ) : (
                  <h1 className="question-title">{question.name}</h1>
                )}
                {question.description ? (
                  <p className="question-page__description">{question.description}</p>
                ) : null}
              </div>
              <div className="question-page__actions">{actions}</div>
            </header>
            {question.archived ? (
              <Notice role="note">{t("This question is in the trash.")}</Notice>
            ) : null}
            {sentenceView}
          </>
        )}
        <EditNoticeLine
          notice={state.notice}
          onUndo={undo}
          onDismiss={() => dispatch({ type: "dismiss" })}
        />
        {metadata ? (
          <ResultArea
            snapshot={snapshot}
            runner={runner}
            request={request}
            query={query}
            metadata={metadata}
            visualization={present.visualization}
            onVisualizationChange={canChangeChart ? onVisualizationChange : undefined}
            label={name}
            onEdit={canQuery ? onEdit : undefined}
            onDrill={canQuery ? onDrill : undefined}
            onDownload={request && !stageNotice ? onDownload : undefined}
            notice={stageNotice}
          />
        ) : null}
      </div>

      {metadata ? (
        <SaveDialog
          open={dialog === "save" || dialog === "save-as"}
          onOpenChange={(open) => setDialog(open ? dialog : null)}
          draft={present}
          metadata={metadata}
          suggestedName={
            dialog === "save-as" && question
              ? t("{name} (copy)", { name: question.name })
              : suggestedName
          }
          collectionId={question?.collectionId ?? null}
          title={dialog === "save-as" ? t("Save as a new question") : t("Save question")}
          onSaved={(created, sent) => {
            toast({ title: t("Saved"), tone: "success" });
            // The answer acts on what was sent: what changed since, by any path, stays a change of
            // the new question.
            const savedAs = savedDraft(created);
            const kept = savedAs ? carry(sent, latestPresent.current, savedAs) : null;
            void navigate({
              to: "/question/$id",
              params: { id: created.id },
              search: {
                q:
                  kept && savedAs && !sameContent(kept, savedAs)
                    ? draftAddress(keep, kept)
                    : undefined,
              },
              replace: question === null,
              ignoreBlocker: true,
            });
          }}
        />
      ) : null}
      {forDashboard && metadata ? (
        <DashboardQuestionDialog
          open={dialog === "dashboard"}
          onOpenChange={(open) => setDialog(open ? "dashboard" : null)}
          title={owned ? t("Apply to dashboard") : t("Add to dashboard")}
          confirm={owned ? t("Apply") : t("Add")}
          initial={owned ?? { name: suggestedName, description: null }}
          onConfirm={(named) => {
            const sent = latestPresent.current;
            const id = owned?.id ?? newId();
            const kept = returnQuestion(keep, forDashboard, {
              question: {
                id,
                ...named,
                query: sent.query,
                visualization: sent.visualization,
              },
              resultColumns: describeQuery(sent.query, metadata.provider),
            });
            if (kept === null) {
              toast({
                title: t("This browser could not keep the question for the dashboard."),
                tone: "error",
              });
              return;
            }
            setDialog(null);
            void navigate({
              to: "/dashboard/$id",
              params: { id: forDashboard },
              search: { add: id },
              ignoreBlocker: true,
            });
          }}
        />
      ) : null}
      {dialog === "sql" ? (
        <SqlDialog open onOpenChange={(open) => setDialog(open ? "sql" : null)} query={query} />
      ) : null}
      {question ? (
        <MoveDialog
          open={dialog === "move"}
          onOpenChange={(open) => setDialog(open ? "move" : null)}
          item={{
            type: "question",
            id: question.id,
            name: question.name,
            collectionId: question.collectionId,
            revision: question.revision,
          }}
          move={(to) =>
            sendChange(question.revision, (revision) =>
              call(questionRoutes.move, {
                params: { id: question.id },
                body: { revision, collectionId: to },
              }),
            )
          }
          onMoved={() => {
            void queryClient.invalidateQueries({ queryKey: apiKey(questionRoutes.get) });
            toast({ title: t("Moved"), tone: "success" });
          }}
        />
      ) : null}
      {question ? (
        <ConfirmDialog
          open={dialog === "trash"}
          onOpenChange={(open) => setDialog(open ? "trash" : null)}
          title={t("Move “{name}” to the trash?", { name: question.name })}
          description={t(
            "It leaves its collection and any dashboard showing it. You can restore it from the trash.",
          )}
          confirmLabel={t("Move to trash")}
          tone="danger"
          onConfirm={async () => {
            const left = leaving();
            await trash.mutateAsync();
            toast({ title: t("Moved to the trash"), tone: "success" });
            // Left while it was on its way: nothing moves the person now.
            if (left.aborted) return;
            if (question.collectionId) {
              void navigate({
                to: "/collection/$id",
                params: { id: collectionParam(question.collectionId) },
                ignoreBlocker: true,
              });
            } else void navigate({ to: "/", ignoreBlocker: true });
          }}
        />
      ) : null}
      <ConfirmDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open && blocker.status === "blocked") blocker.reset();
        }}
        title={t("Leave without saving?")}
        description={t("Your changes to “{name}” will be lost.", {
          name: question?.name ?? name,
        })}
        confirmLabel={t("Leave")}
        tone="danger"
        onConfirm={async () => {
          if (blocker.status === "blocked") blocker.proceed();
        }}
      />
    </Page>
  );
}

/**
 * Said once, where the save buttons are, while unsaved work is held in
 * memory alone: what is wrong and what to do.
 */
export function UnkeptLine() {
  return (
    <p className="question-page__unkept" role="status">
      {t("This browser is not keeping your changes. Save before you close or reload this tab.")}
    </p>
  );
}

/** The name of a table the query reads that the person may not build on; undefined when none. */
function blockedTable(query: StructuredQuery, metadata: QuestionMetadata): string | undefined {
  for (const ref of requiredMetadata(query, metadata.provider).tables) {
    const table = metadata.table(ref);
    if (table && table.access.level !== "query") return table.displayName;
  }
  return metadata.datasource?.access.canQuery === false ? metadata.datasource.name : undefined;
}

/** Where a saved question is: its collection's path, then its name; for a new question, its name. */
function useCrumbs(
  question: Question | null,
  collection: Collection | undefined,
  name: string,
): ReactNode[] {
  const me = useMe();
  if (question === null) return [t("New question")];
  if (!question.collectionId || !collection) return [name];
  const crumbs: ReactNode[] = collection.path.map((crumb) => (
    <CollectionCrumbLink key={crumb.id} step={crumb} personalOwnerId={collection.personalOwnerId} />
  ));
  crumbs.push(
    <Link
      key={collection.id}
      to="/collection/$id"
      params={{ id: collectionParam(collection.id) }}
      data-quiet=""
    >
      {collectionName(collection, me)}
    </Link>,
  );
  crumbs.push(name);
  return crumbs;
}

/** What the last change said: the parts it dropped, with Undo, or why it was not made. */
function EditNoticeLine({
  notice,
  onUndo,
  onDismiss,
}: {
  notice: EditNotice | null;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  if (notice === null) return <div className="question-notice" role="status" />;
  return (
    <div className="question-notice" role="status" data-kind={notice.kind}>
      <span>
        {notice.kind === "refused"
          ? t("That change was not made. {reason}", { reason: notice.reason })
          : notice.parts
              .map((part) =>
                t("Removed “{part}”: {reason}", { part: part.displayName, reason: part.reason }),
              )
              .join(" ")}
      </span>
      {notice.kind === "dropped" ? (
        <Button size="compact" variant="quiet" onClick={onUndo}>
          {t("Undo")}
        </Button>
      ) : null}
      <IconButton
        size="compact"
        variant="quiet"
        label={t("Dismiss")}
        icon={<X />}
        onClick={onDismiss}
      />
    </div>
  );
}
