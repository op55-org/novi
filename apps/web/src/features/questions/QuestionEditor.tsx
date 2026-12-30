import {
  type ChangedQuestion,
  collectionRoutes,
  type DownloadFormat,
  isNoviError,
  type NativeQuery,
  NoviError,
  newId,
  type OwnedQuestion,
  type ParameterValues,
  type Question,
  questionRoutes,
  type ResultSet,
  routeUrl,
  runRoutes,
  type Visualization as StoredVisualization,
  type StructuredQuery,
  tagParameter,
  type WeekStart,
} from "@novi/core";
import {
  hasErrors,
  neededVariables,
  requiredMetadata,
  resolve,
  sameExpr,
  sentence,
  templateFromStatement,
  templateTags,
  unmetNeed,
} from "@novi/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import {
  ArrowLeft,
  Code,
  Copy,
  Ellipsis,
  FolderInput,
  History as HistoryIcon,
  LayoutDashboard,
  Redo2,
  Share2,
  Text,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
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
import { allUnread, apiKey, apiQuery, call, type ReadAgain } from "../../api/index.ts";
import { type KeptWork, useKeptWork, useShownKept, useUnkeptWork } from "../../app/keep.ts";
import { CRAMPED, useMediaQuery } from "../../app/media.ts";
import {
  type Conflict,
  type ConflictChange,
  ConflictDialog,
  LeaveDialog,
  otherPage,
  useInTurn,
  useLeaveSignal,
  useLeaving,
  useSaveMutation,
} from "../../app/saving.tsx";
import { useKeepOnEnd } from "../../app/session.ts";
import { ofSameThing } from "../../app/shell/keyboard.ts";
import { Page } from "../../app/shell/Page.tsx";
import { locale, t } from "../../i18n/index.ts";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  IconButton,
  isMac,
  Loading,
  Menu,
  type MenuEntry,
  Notice,
  Skeleton,
  useToast,
} from "../../ui/index.ts";
import { invalidateContent, MoveDialog } from "../collections/dialogs.tsx";
import { collectionParam } from "../collections/items.tsx";
import { ShareDialog } from "../collections/ShareDialog.tsx";
import { useTrail } from "../collections/trail.tsx";
import { AddToDashboardDialog } from "../dashboards/AddToDashboard.tsx";
import { TAKES_VALUES } from "../dashboards/filterbar/FilterBar.tsx";
import { PAGE_KEYS, readValues } from "../dashboards/filters.ts";
import { onScreen } from "../dashboards/on-screen.ts";
import {
  keepStashedEditForSignIn,
  keptUnmade,
  peekStashedEdit,
  returnQuestion,
  stashedEditKey,
} from "../dashboards/stash.ts";
import { filtersLost } from "../dashboards/wiring.ts";
import { useInstanceZone, useWeekStart } from "../filters/index.ts";
import { History } from "../history/History.tsx";
import { type DownloadSort, useDownloads } from "../runs/index.ts";
import { Subscribe, useSubscriptionEntries } from "../subscriptions/Subscribe.tsx";
import { preloadDrawing } from "../visualization/index.ts";
import { takeChangedQuestion } from "./changes.ts";
import { changedRows, draftParts, partWords, type QuestionPart } from "./conflict.ts";
import {
  DashboardQuestionDialog,
  draftColumns,
  SaveDialog,
  SqlDialog,
  SqlTextDialog,
  saveFailure,
  useSaveChanges,
} from "./dialogs.tsx";
import {
  type DraftRead,
  draftAddress,
  draftOf,
  keepAsking,
  keepSavedVersion,
  keepText,
  keptAsking,
  keptAskingKey,
  keptKeyOf,
  keptSavedVersion,
  keptText,
  keptTextKey,
  type QuestionDraft,
  type QuestionText,
  type SavedVersion,
  sameContent,
  sameDraft,
  savedDraft,
  savedVersion,
  savedVersionKey,
  versionDraft,
} from "./draft.ts";
import {
  carry,
  type EditNotice,
  editorReducer,
  initialEditor,
  type QuestionEdit,
} from "./history.ts";
import { type QuestionMetadata, useQuestionMetadata } from "./metadata.ts";
import { sentenceText } from "./naming.ts";
import { PastQuestion } from "./PastQuestion.tsx";
import { ResultArea } from "./result/ResultArea.tsx";
import {
  answersRequest,
  leaveFor,
  type RunRequest,
  useLeftBehind,
  useQuestionRun,
} from "./runs.ts";
import { QuestionSentence } from "./sentence/QuestionSentence.tsx";
import { SqlWorkspace, type ValuesHeld } from "./sql/SqlWorkspace.tsx";
import { useSqlSources } from "./sql/source.ts";
import { type Start, startsOf, withStarts } from "./sql/starts.tsx";
import { inLanguage, languageOf, languagesOf, sqlOf } from "./sql/syntax.ts";
import { valuesFor, waitingTags } from "./sql/tags.ts";
import { DescriptionField, type TextSaved, TitleField, textOf } from "./TitleField.tsx";
import { addressVariables, namesValues, withVariables } from "./variables.ts";

/**
 * Puts the starts a save added to `sent` into a draft: it has them once the
 * server has, on top of whatever was changed while the save was on its way.
 */
const startedBy =
  (sent: QuestionDraft, starts: readonly Start[]) =>
  (draft: QuestionDraft, since: readonly QuestionDraft[] = [draft]): QuestionDraft => ({
    ...draft,
    query: withStarts(
      draft.query,
      starts,
      sent.query,
      since.map((each) => each.query),
    ),
  });

export interface QuestionEditorProps {
  /**
   * The draft to start from: the address's, the saved question's, or a new
   * one on a table. A saved question's carries the revision it was started
   * from, which saving sends.
   */
  initial: QuestionDraft;
  /** The saved question being looked at or changed, as last read; null for a new one. */
  question: Question | null;
  /** The latest reading of the saved question failed: the page says so. */
  unread?: ReadAgain | undefined;
  /**
   * The dashboard a new question is built for: it belongs to that
   * dashboard, and the page goes back to it with the question placed, to be
   * saved with the dashboard.
   */
  forDashboard?: string | undefined;
  /**
   * The collection a new question was started in, as the address names it:
   * saving offers it, if the person may add to it.
   */
  startedIn?: string | undefined;
  /** The question of the dashboard's own being changed, as the dashboard's draft has it. */
  owned?: OwnedQuestion | undefined;
  /**
   * What names the address the page is at (`usePlace`): its `q`, and for a
   * new question on a table its entry of the history too. Undefined at an
   * address that names no draft.
   */
  place: string | undefined;
  /**
   * What a place names, as the page that holds the editor reads it: a new
   * question on a table reads as the question it opened as.
   */
  readAddress: (place: string) => DraftRead;
}

/**
 * Someone else saved the question first, and the page asks whose changes
 * stay: what they changed, what the person changed, and the two ways on.
 */
interface PageConflict {
  /** Which refusal it answers, for drawing each choice afresh. */
  id: number;
  /** Over the page, or in the place of the move dialog the save came from. */
  at: "page" | "move";
  /** The question as they saved it. */
  theirs: SavedVersion;
  /** What they changed, by the page's labels; undefined when the page cannot tell. */
  changed: ConflictChange[] | undefined;
  /** What the person changed, in words. */
  mine: string[];
  keepMine: (theirs: SavedVersion) => unknown;
  takeTheirs: (theirs: SavedVersion) => unknown;
  /** The choice was put aside unmade; called after a choice as well, when it does nothing. */
  putAside?: () => void;
}

/** A question's texts that are changed in place, each saved on its own. */
const QUESTION_TEXTS: readonly QuestionText[] = ["name", "description"];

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
export function QuestionEditor({
  initial,
  question,
  unread,
  forDashboard,
  startedIn,
  owned,
  place,
  readAddress,
}: QuestionEditorProps) {
  const router = useRouter();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const keep = useKeptWork();
  const [state, dispatch] = useReducer(editorReducer, initial, initialEditor);
  const present = state.present;
  const query = present.query;
  const latestPresent = useRef(present);
  latestPresent.current = present;

  // The saved question at each revision this page has read: a draft is compared with the one it
  // was started from, and someone else's save with it. The one a draft with changes was started
  // from is kept in the tab beside it, so a reload still knows. A draft started from a revision
  // neither holds has unsaved changes.
  const known = useRef(new Map<number, SavedVersion>());
  const latestVersion = useMemo(() => (question ? savedVersion(question) : null), [question]);
  if (question && latestVersion) known.current.set(question.revision, latestVersion);
  const versionAt = useCallback(
    (revision: number): SavedVersion | undefined => {
      const held = known.current.get(revision);
      if (held || !question) return held;
      const kept = keptSavedVersion(keep, question.id, revision);
      if (kept) known.current.set(revision, kept);
      return kept;
    },
    [keep, question],
  );
  const latest = useMemo(
    () => (latestVersion ? versionDraft(latestVersion) : null),
    [latestVersion],
  );
  const savedVersionNow =
    question === null || present.revision === undefined ? undefined : versionAt(present.revision);
  const saved = useMemo(
    () => (savedVersionNow ? versionDraft(savedVersionNow) : undefined),
    [savedVersionNow],
  );
  const dirty = saved === undefined || !sameContent(present, saved);
  const changed = question !== null && dirty;
  const baseKey =
    question !== null && changed && savedVersionNow
      ? savedVersionKey(question.id, savedVersionNow.revision)
      : null;
  // A new name or description submitted and not saved, and a save waiting for the person's
  // choice, are kept in the tab with the revision each was made on, so a reload brings them back
  // as they were.
  useShownKept([
    baseKey,
    ...QUESTION_TEXTS.map((part) => (question ? keptTextKey(question.id, part) : null)),
    question ? keptAskingKey(question.id) : null,
  ]);
  const [resumed] = useState(() => {
    const kept = (part: QuestionText) => {
      if (!question) return null;
      const found = keptText(keep, question.id, part);
      // Saved by the time the page was loaded again, or not this question's history: nothing to send.
      return found && found.from <= question.revision && found.text !== textOf(question, part)
        ? found
        : null;
    };
    return { name: kept("name"), description: kept("description") };
  });
  useEffect(() => {
    if (!question) return;
    for (const part of QUESTION_TEXTS) {
      if (!resumed[part]) keep.remove(keptTextKey(question.id, part));
    }
  }, []);
  // The description's field shows where there is one; without one, once the person asks to write
  // it, and for as long as they are editing one that someone else took away meanwhile.
  const [describing, setDescribing] = useState<"asked" | "open" | null>(
    resumed.description ? "open" : null,
  );
  useEffect(() => {
    if (question && savedVersionNow && baseKey && keep.where(baseKey) === undefined) {
      keepSavedVersion(keep, question.id, savedVersionNow);
    }
  }, [baseKey]);

  // Herceg arrives while the first run goes.
  useEffect(() => {
    void preloadDrawing();
  }, []);

  // A built question reads what the query library needs of its data; a question written in SQL,
  // its data source alone, whose tables the editor reads a part at a time as they are asked for.
  const structured = query.type === "structured" ? query : null;
  const native = query.type === "native" ? query : null;
  const {
    answerKey,
    metadata,
    error: metadataError,
    retry: retryMetadata,
    unread: metadataUnread,
  } = useQuestionMetadata(query);
  const sql = useSqlSources(native?.datasourceId ?? null);
  const ready = native ? sql.loaded : metadata !== undefined;
  // The language a question written by hand is in, as its source declares it.
  const language = native && sql.source ? languageOf(sql.source, native) : undefined;
  // One in a language its source does not take runs nothing; its workspace offers those it takes.
  const strayLanguage =
    native !== null &&
    sql.source !== undefined &&
    languagesOf(sql.source).length > 0 &&
    language === undefined;
  // Writing one needs the native grant on its source, and a language whose rules the app reads.
  const canQuery = native
    ? sql.source?.access.canWriteNative === true && language !== undefined
    : structured !== null && (metadata?.canQuery(structured) ?? false);
  // Someone who may build on this data source keeps the sentence's controls even on a draft
  // they may not run (a question opened with less access, or access that changed): they repair
  // it by removing parts, choosing other data, or Undo. What is offered is what they may run.
  const mayBuild = native ? canQuery : (metadata?.datasource?.access.canQuery ?? canQuery);
  const canChangeChart = canQuery || question?.actions.edit === true;

  // -- The address follows the draft, and the draft follows the address (back, forward) --
  // A draft and its revision travel together: each entry of the history names both.
  const seen = useRef(place);
  const replaceNext = useRef(false);
  useEffect(() => {
    let holds: boolean;
    if (!changed && question !== null) holds = place === undefined;
    else if (place === undefined) holds = false;
    else {
      const read = readAddress(place);
      holds = read.kind === "draft" && sameDraft(read.draft, present);
    }
    if (holds || place !== seen.current) return;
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
    if (place === seen.current) return;
    const read = place === undefined ? undefined : readAddress(place);
    // A table still opening: the page shows that, and gives its question to an editor of its own.
    if (read?.kind === "start") return;
    seen.current = place;
    if (place === undefined && latest === null) return;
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
  }, [place]);

  // Work this browser keeps in memory alone (its storage refused it) is lost by a reload or by
  // closing the tab: the page asks before either, and says so where the save buttons are.
  const unkept = useUnkeptWork([
    keptKeyOf(keep, place),
    forDashboard ? stashedEditKey(forDashboard) : null,
  ]);
  // The draft, and a name or description sent and not saved, are in the tab's store already. When the session
  // ends unasked, so is the dashboard's draft it is built for, for as long as the person takes to
  // sign in again.
  useKeepOnEnd(() => {
    const forIt = forDashboard ? keepStashedEditForSignIn(keep, forDashboard) : false;
    return (
      forIt ||
      changed ||
      (question === null && keptKeyOf(keep, place) !== null) ||
      (question !== null &&
        QUESTION_TEXTS.some((part) => keptText(keep, question.id, part) !== undefined))
    );
  });

  // -- Editing --
  const onEdit = useCallback((edit: QuestionEdit) => {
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
  const onSql = useCallback((next: NativeQuery, merge?: string) => {
    replaceNext.current = merge !== undefined;
    dispatch({ type: "sql", query: next, merge });
  }, []);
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
        search: {
          q: draftAddress(keep, draftOf(next)),
          dashboard: forDashboard,
          owned: owned?.id,
          collection: startedIn,
        },
      });
    },
    [navigate, forDashboard, owned?.id, startedIn, keep],
  );

  // -- Running --
  const problems = useMemo(
    () =>
      structured && metadata
        ? resolve(structured, metadata.provider, metadata.calls).diagnostics
        : native && language
          ? templateTags(native.text, language.syntax).diagnostics
          : [],
    [structured, native, metadata, language],
  );
  // SQL without text has nothing to save; a template the server would not read is marked in it.
  const broken = hasErrors(problems) || (native !== null && native.text.trim() === "");
  const problemId = useId();
  // The saved question runs by its route only as the page last read it: the route runs what the
  // server has now, which a draft of an older revision does not ask.
  const asSaved =
    question !== null &&
    saved !== undefined &&
    present.revision === question.revision &&
    sameExpr(query, saved.query);
  // The values of a SQL question's tags: absent takes a tag's default, `null` clears it.
  // The page opens on those its address names; a question just saved, on those it was saved on.
  const left = useLeftBehind(question?.id);
  const [values, setValues] = useState<ParameterValues>(
    () => left?.values ?? readValues(addressVariables(initial.query), search),
  );
  // Opened on values its address names, the page keeps the address saying what is on screen, so a
  // reload gives that. Otherwise the address stays the question's own.
  const [addressed] = useState(() => namesValues(addressVariables(initial.query), search));
  const changeValues = (next: ParameterValues) => {
    setValues(next);
    if (!addressed) return;
    void navigate({
      to: ".",
      search: (previous: Record<string, unknown>) =>
        withVariables(previous, addressVariables(latestPresent.current.query), next),
      // The values are the page's own and not read from the address again: Back leaves the page.
      replace: true,
    });
  };
  const acting = useRef<ValuesHeld | null>(null);
  /**
   * Every action that uses the variables' values, but Run, which is the
   * workspace's own: goes on with what the person has in front of them, or
   * not at all while a control holds no value yet (`ValuesHeld.take`).
   */
  const withValues = (act: (held: ParameterValues) => void) => {
    const held = acting.current ? acting.current.take() : values;
    if (held !== null) act(held);
  };
  // The same for an entry of the menu: once the menu has closed, which keeps the keyboard until
  // then, so that a control it goes back to can have it.
  const [menuOpen, setMenuOpen] = useState(false);
  const [chosen, setChosen] = useState<{ act: () => void } | null>(null);
  const fromMenu = (act: () => void) => () => setChosen({ act });
  useEffect(() => {
    if (!chosen || menuOpen) return;
    setChosen(null);
    withValues(chosen.act);
  }, [chosen, menuOpen]);
  const request = useMemo<RunRequest | null>(() => {
    if (strayLanguage) return null;
    if (question !== null && saved !== undefined && asSaved) {
      return {
        kind: "question",
        answerKey,
        questionId: question.id,
        revision: question.revision,
        query: saved.query,
        ...(saved.query.type === "native" ? { parameters: valuesFor(saved.query, values) } : {}),
      };
    }
    // SQL runs when the person asks, from its editor.
    if (!metadata || broken || !canQuery || native) return null;
    return { kind: "query", query, answerKey };
  }, [
    answerKey,
    question,
    saved,
    asSaved,
    metadata,
    broken,
    canQuery,
    native,
    query,
    values,
    strayLanguage,
  ]);
  // An answer for another revision than the page shows: the question is read again.
  // One whose variables lack a value they need is not asked: the page says what it waits for.
  // Until its source has said how its language is read, a saved one goes by the needs it came with.
  const waits =
    native !== null &&
    (language !== undefined
      ? waitingTags(native.tags, templateTags(native.text, language.syntax).uses, values).length > 0
      : asSaved &&
        unmetNeed(
          (question.needs ?? []).map((need) => ({
            ...need,
            filters: [{ id: need.name, name: need.label }],
          })),
          values,
        ) !== null);
  const onOtherRevision = () => {
    if (question) {
      void queryClient.invalidateQueries({
        queryKey: apiKey(questionRoutes.get, { params: { id: question.id } }),
      });
    }
  };
  const { runner, snapshot } = useQuestionRun(
    waits ? null : request,
    onOtherRevision,
    left?.answer,
  );
  // An answer says what it says for the question it answers and no other: one on screen from
  // before a change lends this one neither its zone nor its columns.
  const answered = answersRequest(snapshot, request) ? snapshot.result : undefined;
  const answer = answered?.columns;
  // Dates and times in filters are the report's, the zone its answers are in: the one the
  // question names, else its data source's, else the instance's. Undefined until the page knows
  // it: no time is said before.
  const instanceZone = useInstanceZone();
  const settledZone =
    structured?.options?.timeZone ??
    (native ? sql.source : metadata?.datasource)?.timeZone ??
    instanceZone;
  const timeZone = settledZone && (answered?.timeZone ?? settledZone);
  const weekStart = useWeekStart(structured?.options?.weekStart as WeekStart | undefined);

  // -- Names and saving --
  const parts = useMemo(
    () =>
      structured && metadata && timeZone
        ? sentence(structured, metadata.provider, { ...metadata.calls, timeZone })
        : [],
    [structured, metadata, timeZone],
  );
  const suggestedName = present.proposed?.name ?? sentenceText(parts);
  const newName = native
    ? language
      ? t("New {language} query", { language: language.displayName })
      : t("New query")
    : t("New question");
  const name = question?.name ?? owned?.name ?? (suggestedName || newName);
  const downloads = useDownloads();
  // Every row of what a request runs: the saved question by its route, a draft as a query, with
  // the values of a SQL question's tags, in the order its table on screen reads on in.
  const downloadRequest = useCallback(
    (
      ran: RunRequest,
      format: DownloadFormat,
      sort: DownloadSort | undefined,
      answer: ResultSet | null,
    ) => {
      const values = ran.parameters === undefined ? {} : { parameters: ran.parameters };
      if (ran.kind === "question") {
        downloads.start(
          answer,
          routeUrl(runRoutes.downloadQuestion.path, { id: ran.questionId }),
          { format, revision: ran.revision, ...values, ...sort },
          name,
        );
      } else {
        downloads.start(
          answer,
          routeUrl(runRoutes.downloadAdHoc.path),
          { format, query: ran.query, ...values, ...sort },
          name,
        );
      }
    },
    [name, downloads],
  );
  const onDownload = useCallback(
    (format: DownloadFormat, sort: DownloadSort | undefined, answer: ResultSet | null) => {
      if (request) downloadRequest(request, format, sort, answer);
    },
    [request, downloadRequest],
  );
  const [dialog, setDialog] = useState<
    | "save"
    | "save-as"
    | "history"
    | "dashboard"
    | "sql"
    | "move"
    | "trash"
    | "subscribe"
    | "share"
    | "add-to-dashboard"
    | null
  >(null);
  // The saved question a copy is being made of, as the page showed it when it was asked for.
  const [copying, setCopying] = useState<{ question: Question; draft: QuestionDraft } | null>(null);
  const leaving = useLeaveSignal();
  // Every save of the question goes in turn (its name or description, Save changes, a move, the
  // trash), each on
  // top of the page's own saves before it. Its answer acts on what was sent: every draft started
  // from the revision it was sent at moves onto the revision it made, and what changed since it
  // was sent stays a change.
  const inTurn = useInTurn();
  // The revision each refused save was sent at, which an earlier save of the page's in the same
  // turn may have moved on from the one it was asked from: a choice carries the draft from there.
  const refusedAt = useRef(new WeakMap<object, number>());
  const sendChange = useCallback(
    (
      from: number,
      change: (revision: number) => Promise<ChangedQuestion>,
      sent?: QuestionDraft,
      starts: readonly Start[] = [],
    ) =>
      inTurn.run(from, async (revision) => {
        let answer: ChangedQuestion;
        try {
          answer = await change(revision);
        } catch (error) {
          if (typeof error === "object" && error !== null) refusedAt.current.set(error, revision);
          throw error;
        }
        const next = takeChangedQuestion(queryClient, answer);
        const version = next ? savedVersion(next) : null;
        if (next && version) {
          const before = versionAt(revision) ?? version;
          known.current.set(next.revision, version);
          replaceNext.current = true;
          dispatch({
            type: "carried",
            from: revision,
            sent: sent ?? versionDraft(before),
            saved: versionDraft(version),
            added: sent && startedBy(sent, starts),
          });
        }
        return answer;
      }),
    [inTurn, queryClient, versionAt],
  );

  // -- Someone else saved first: the person chooses, and the page acts --
  // One choice at a time, in the order the refusals came: a save that waited behind a refused one
  // in turn may be refused too, and each keeps its own question until the person answers it.
  // A refusal takes its place in line when it comes, while their version is read (`reading`), so
  // the choices are asked in the order the refusals came, whichever read answers first.
  const [conflicts, setConflicts] = useState<
    readonly (PageConflict | { id: number; reading: true })[]
  >([]);
  const first = conflicts[0];
  const conflict = first && !("reading" in first) ? first : null;
  const asking = useRef(0);
  /**
   * Reads the question as someone else saved it and asks the person, over
   * the page or in the place of the dialog the save came from. `from` is
   * the version the refused save was sent on, `mine` what it changed,
   * `typed` the text it sent where it changed one. Their version, or null
   * when it could not be read and nobody was asked.
   */
  const askAboutTheirs = async (
    from: SavedVersion | undefined,
    mine: readonly QuestionPart[],
    choice: Omit<PageConflict, "id" | "theirs" | "changed" | "mine">,
    typed?: { part: QuestionText; text: string },
  ): Promise<SavedVersion | null> => {
    if (!question) return null;
    asking.current += 1;
    const id = asking.current;
    setConflicts((waiting) => [...waiting, { id, reading: true }]);
    const read = apiQuery(questionRoutes.get, { params: { id: question.id } });
    const theirs = await queryClient
      .invalidateQueries({ queryKey: read.queryKey })
      .then(() => queryClient.fetchQuery(read))
      .catch(() => null);
    const version = theirs ? savedVersion(theirs) : null;
    if (!version) {
      setConflicts((waiting) => waiting.filter((each) => each.id !== id));
      return null;
    }
    known.current.set(version.revision, version);
    const next: PageConflict = {
      ...choice,
      id,
      theirs: version,
      changed: from
        ? changedRows(from, version, {
            name: from.name,
            description: from.description,
            ...(typed ? { [typed.part]: typed.text } : {}),
          })
        : undefined,
      mine: mine.map(partWords),
    };
    setConflicts((waiting) => waiting.map((each) => (each.id === id ? next : each)));
    return version;
  };
  /** The choice as the conflict dialog and the dialogs that take it in their place ask it. */
  const choiceOf = (asked: PageConflict): Conflict => ({
    title: t("Someone else saved this question"),
    changed: asked.changed,
    mine: asked.mine,
    onClose: () => {
      setConflicts((waiting) => waiting.filter((each) => each !== asked));
      asked.putAside?.();
    },
    onKeepMine: async () => {
      await asked.keepMine(asked.theirs);
    },
    onTakeTheirs: async () => {
      await asked.takeTheirs(asked.theirs);
    },
  });
  /**
   * A save of the draft someone else got ahead of: keep mine on top of theirs, or take theirs.
   * `refusal` is the server's answer, which says the revision the save was sent at.
   */
  const askAboutSave = async (sent: QuestionDraft, refusal?: unknown) => {
    const sentAt =
      (typeof refusal === "object" && refusal !== null
        ? refusedAt.current.get(refusal)
        : undefined) ?? sent.revision;
    const from = sentAt === undefined ? undefined : versionAt(sentAt);
    const base = from ? versionDraft(from) : undefined;
    // Without the version it was sent on, all of the draft counts as the person's.
    const mine: QuestionPart[] = base
      ? draftParts(base, latestPresent.current)
      : ["query", "visualization"];
    const asked = await askAboutTheirs(from, mine, {
      at: "page",
      keepMine: (theirs) => {
        const onto = versionDraft(theirs);
        const sentFrom = base ?? onto;
        replaceNext.current = false;
        dispatch({
          type: "carried",
          from: sentAt ?? theirs.revision,
          sent: sentFrom,
          saved: onto,
        });
        const both = base
          ? draftParts(base, latestPresent.current).filter((part) =>
              draftParts(base, onto).includes(part),
            )
          : draftParts(onto, latestPresent.current);
        if (both.length > 0) {
          toast({
            title: t("Yours replaced their changes to {things}", {
              things: new Intl.ListFormat(locale(), { type: "conjunction" }).format(
                both.map(partWords),
              ),
            }),
          });
        }
      },
      takeTheirs: (theirs) => {
        replaceNext.current = false;
        dispatch({ type: "replace", draft: versionDraft(theirs) });
      },
      putAside: () => {
        if (question) keep.remove(keptAskingKey(question.id));
      },
    });
    // Waiting for the person's choice: a reload asks it again.
    if (asked && question && sentAt !== undefined) {
      keepAsking(keep, question.id, sentAt);
      if (from) keepSavedVersion(keep, question.id, from);
    }
    if (!asked) {
      toast({
        title: t("Novi could not save your changes"),
        description: saveFailure(new NoviError("conflict", "")),
        tone: "error",
      });
    }
  };
  const saveChanges = useSaveChanges(question, sendChange, {
    onSaved: ({ starts }) =>
      toast({
        title: t("Saved"),
        ...(starts.length === 0
          ? {}
          : { description: starts.map(({ words }) => words).join(". ") }),
        tone: "success",
      }),
    onRefused: (error, sent) => {
      if (isNoviError(error) && error.code === "conflict") {
        void askAboutSave(sent, error);
        return;
      }
      toast({
        title: t("Novi could not save your changes"),
        description: saveFailure(error),
        tone: "error",
      });
    },
  });
  // A newer version read in the background is taken only when nothing is unsaved, or when it says
  // what the draft says (a save whose answer the page never had, such as one on its way when the
  // session ended); otherwise the draft keeps its revision, and saving meets the server's conflict.
  // While changes are being saved, what the draft says of them is not known yet: one that took
  // them back since looks like nothing unsaved, and would take them again.
  useEffect(() => {
    if (!question || !latest || present.revision === undefined || saveChanges.isPending) return;
    if (question.revision <= present.revision) return;
    const unchanged = saved !== undefined && sameContent(present, saved);
    // A save whose answer never came wrote the starts of that moment too.
    const starts = saved ? startsOf(present.query, values, "UTC", saved.query) : [];
    if (unchanged || sameContent(startedBy(present, starts)(present), latest))
      dispatch({ type: "reset", draft: latest });
  }, [question, latest, present, saved, saveChanges.isPending]);

  // Leaving a saved question with unsaved changes, or while they are saved, asks first.
  const leave = useLeaving({
    unsaved: changed,
    sent: saveChanges.isSent,
    leaves: otherPage,
  });
  covered.current = dialog !== null || copying !== null || leave.blocker.status === "blocked";
  // A save that waited for the person's choice when the page was loaded again is asked again,
  // while the draft is still the one on the revision it was sent from and someone else's is newer.
  useEffect(() => {
    if (!question) return;
    const waiting = keptAsking(keep, question.id);
    if (waiting === undefined) return;
    if (present.revision === waiting && question.revision > waiting && dirty) {
      void askAboutSave(present);
    } else keep.remove(keptAskingKey(question.id));
  }, []);
  const textFrom = (from: number, part: QuestionText, text: string) => {
    if (!question) return Promise.reject(new Error("There is no saved question."));
    const id = question.id;
    return sendChange(from, (revision) =>
      call(questionRoutes.update, {
        params: { id },
        body: {
          revision,
          ...(part === "name" ? { name: text } : { description: text === "" ? null : text }),
        },
      }),
    );
  };
  /**
   * A new name or description, on top of the version it was typed on. When
   * someone else saved first, the person chooses: keeping their text sends
   * it again on top of theirs; taking theirs drops it; putting the choice
   * aside leaves the refusal on the field, with Retry.
   */
  const saveText = (part: QuestionText, text: string, base: number): Promise<TextSaved> => {
    if (!question) return Promise.reject(new Error("There is no saved question."));
    const id = question.id;
    const from = versionAt(base);
    // Kept until it is saved or given up, with the version it was typed on.
    keepText(keep, id, part, { text, from: base });
    if (from) keepSavedVersion(keep, id, from);
    const forget = () => keep.remove(keptTextKey(id, part));
    return textFrom(base, part, text).then(
      (): TextSaved => {
        forget();
        return "saved";
      },
      (error: unknown) => {
        if (!(isNoviError(error) && error.code === "conflict")) throw error;
        const refused = new NoviError(
          "conflict",
          t("Someone else saved this question just now. Try again."),
        );
        return new Promise<TextSaved>((resolve, reject) => {
          void askAboutTheirs(
            from,
            [part],
            {
              at: "page",
              keepMine: async (theirs) => {
                keepText(keep, id, part, { text, from: theirs.revision });
                await textFrom(theirs.revision, part, text);
                forget();
                resolve("saved");
              },
              takeTheirs: (theirs) => {
                forget();
                resolve({ theirs: textOf(theirs, part) });
              },
              putAside: () => reject(refused),
            },
            { part, text },
          ).then((asked) => {
            if (!asked) reject(refused);
          });
        });
      },
    );
  };
  const trash = useSaveMutation({
    target: question?.id ?? null,
    mutationFn: (from: number) => {
      if (!question) throw new Error("There is no saved question.");
      const id = question.id;
      return sendChange(from, (revision) =>
        call(questionRoutes.trash, { params: { id }, body: { revision } }),
      );
    },
    onSuccess: async () => {
      await invalidateContent(queryClient);
      await queryClient.invalidateQueries({ queryKey: apiKey(questionRoutes.get) });
    },
  });
  /**
   * Takes the question out of the trash, as this page read it. Refused, it
   * is read again, so what the page says next (it may be out already) is
   * what the server has.
   */
  const restore = useSaveMutation({
    target: question?.id ?? null,
    mutationFn: ({ id, revision }: Pick<Question, "id" | "name" | "revision">) =>
      sendChange(revision, (at) =>
        call(questionRoutes.restore, { params: { id }, body: { revision: at } }),
      ),
    onSuccess: async (_answer, { name: restored }) => {
      await invalidateContent(queryClient);
      toast({ title: t("Restored “{name}”", { name: restored }), tone: "success" });
    },
    onError: (error, { id }) => {
      void queryClient.invalidateQueries({
        queryKey: apiKey(questionRoutes.get, { params: { id } }),
      });
      toast({ title: t("Novi could not restore it"), description: error.message, tone: "error" });
    },
  });
  /** Puts the question in the trash, on top of `from`, and leaves for where it was. */
  const trashFrom = async (from: number) => {
    if (!question) return;
    const left = leaving();
    const collectionId = question.collectionId;
    await trash.mutateAsync(from);
    toast({ title: t("Moved to the trash"), tone: "success" });
    // Left while it was on its way: nothing moves the person now.
    if (left.aborted) return;
    if (collectionId) {
      void navigate({
        to: "/collection/$id",
        params: { id: collectionParam(collectionId) },
        ignoreBlocker: true,
      });
    } else void navigate({ to: "/", ignoreBlocker: true });
  };
  /**
   * Moves the question to another collection, on top of the version last
   * read. When someone else saved first, the choice takes the move
   * dialog's place: keeping the move sends it again on top of theirs;
   * taking theirs closes the dialog; putting the choice aside brings the
   * dialog back as it was.
   */
  const moveTo = (to: string): Promise<unknown> => {
    if (!question) return Promise.reject(new Error("There is no saved question."));
    const id = question.id;
    const from = versionAt(question.revision);
    const send = (revision: number) =>
      sendChange(revision, (at) =>
        call(questionRoutes.move, { params: { id }, body: { revision: at, collectionId: to } }),
      );
    return send(question.revision).catch((error: unknown) => {
      if (!(isNoviError(error) && error.code === "conflict")) throw error;
      return new Promise((resolve, reject) => {
        const quietly = () => reject(new DOMException("The choice was put aside.", "AbortError"));
        void askAboutTheirs(from, ["collection"], {
          at: "move",
          keepMine: async (theirs) => resolve(await send(theirs.revision)),
          takeTheirs: () => {
            quietly();
            setDialog(null);
          },
          putAside: quietly,
        }).then((asked) => {
          if (!asked) reject(error);
        });
      });
    });
  };

  /**
   * Leaves the page of a question just made what is on screen: its values,
   * but those it starts with by itself, and the answer where it answers what
   * was saved. It opens as this page was, with a name.
   */
  const leaveTo = (created: Question) => {
    takeChangedQuestion(queryClient, created);
    const { query } = created;
    const kept = query.type === "native" ? valuesFor(query, values) : {};
    const answers = answersRequest(snapshot, {
      kind: "question",
      questionId: created.id,
      revision: created.revision,
      query,
      parameters: kept,
      answerKey,
    });
    leaveFor(queryClient, created.id, { values: kept, answer: answers ? snapshot : undefined });
  };

  // The address only names where a new question was started: the server says whether the person
  // may add to it, and anywhere else it is offered to their own.
  const started = useQuery({
    ...apiQuery(collectionRoutes.get, { params: { id: startedIn ?? "" } }),
    enabled: question === null && startedIn !== undefined,
  });
  const startedPlace = !started.isError && started.data?.actions.edit ? started.data.id : null;
  // How many questions are built on this one, asked when the person is about to trash it.
  const dependents = useQuery({
    ...apiQuery(questionRoutes.dependents, { params: { id: question?.id ?? "" } }),
    enabled: question !== null && dialog === "trash",
    retry: false,
  });
  const stopping = dependents.data?.count ?? 0;

  const queryChanged = question !== null && !asSaved;
  const mayEditSaved = question?.actions.edit === true && (!queryChanged || question.canEditQuery);
  const canWriteNative = metadata?.datasource?.access.canWriteNative === true;
  // The source's SQL, which a built question's copy is written in.
  const sqlLanguage = metadata?.datasource ? sqlOf(metadata.datasource) : undefined;

  // A saved question in a collection can be shared and put on a dashboard; one of a dashboard's
  // own is shared with its dashboard.
  const placed = question !== null && question.collectionId !== null && !forDashboard;
  const mayPlace = placed && !question.archived;
  const cramped = useMediaQuery(CRAMPED);
  const reports = useSubscriptionEntries(
    "question",
    question?.id,
    // It is sent with the values that are on screen.
    fromMenu(() => setDialog("subscribe")),
  );
  const reported = question !== null && !forDashboard && !question.archived;
  const addToDashboard = {
    label: t("Add to dashboard"),
    icon: <LayoutDashboard aria-hidden />,
    onSelect: () => setDialog("add-to-dashboard"),
  };
  const moreEntries: MenuEntry[] = [];
  if (mayPlace && cramped) {
    moreEntries.push({ ...addToDashboard, onSelect: fromMenu(addToDashboard.onSelect) });
  }
  // A report is of the question as saved: with unsaved changes it would not be what is on screen.
  if (reported && !dirty) moreEntries.push(...reports.subscribe);
  // A built question's SQL, for someone who may write SQL on its source; a SQL question's text,
  // as the server gives it, for someone who sees its answer and may not change its SQL.
  if (
    (structured && canWriteNative && metadata && !broken) ||
    (native && !canQuery && ready && !strayLanguage)
  ) {
    moreEntries.push({
      label:
        native && language
          ? t("View the {language}", { language: language.displayName })
          : t("View the SQL"),
      icon: <Code aria-hidden />,
      onSelect: () => setDialog("sql"),
    });
  }
  if (question && !forDashboard)
    moreEntries.push({
      label: t("History"),
      icon: <HistoryIcon aria-hidden />,
      onSelect: () => setDialog("history"),
    });
  if (question?.actions.rename && !question.description) {
    moreEntries.push({
      label: t("Add a description"),
      icon: <Text aria-hidden />,
      onSelect: () => setDescribing("asked"),
    });
  }
  // With changes, "Save as new" beside them saves the copy; it needs what making a question does.
  const copies = placed && !question.archived && !changed && canQuery && ready && !broken;
  if (copies || question?.actions.move || question?.actions.trash) {
    if (moreEntries.length > 0) moreEntries.push({ kind: "separator" });
    if (question?.actions.move) {
      moreEntries.push({
        label: t("Move"),
        icon: <FolderInput aria-hidden />,
        onSelect: () => setDialog("move"),
      });
    }
    if (question && saved && copies) {
      moreEntries.push({
        label: t("Make a copy"),
        icon: <Copy aria-hidden />,
        // The copy opens on the values that are on screen.
        onSelect: fromMenu(() => setCopying({ question, draft: saved })),
      });
    }
    if (question?.actions.trash) {
      moreEntries.push({
        label: t("Move to trash"),
        icon: <Trash2 aria-hidden />,
        danger: true,
        onSelect: () => setDialog("trash"),
      });
    }
  }
  if (reported) moreEntries.push(...reports.setUp);

  const dashboardPath = (id: string) => (keptUnmade(keep, id) ? "/drafts/$id" : "/dashboard/$id");
  const undoLabel = isMac() ? "⌘Z" : "Ctrl Z";
  const actions = (
    <>
      {forDashboard ? (
        <IconButton
          label={t("Back to the dashboard")}
          icon={<ArrowLeft />}
          variant="quiet"
          onClick={() =>
            void navigate({
              to: dashboardPath(forDashboard),
              params: { id: forDashboard },
              search: {},
            })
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
      {mayPlace ? (
        <>
          <Button
            variant="quiet"
            icon={<Share2 aria-hidden />}
            {...TAKES_VALUES}
            onClick={() => withValues(() => setDialog("share"))}
          >
            {t("Share")}
          </Button>
          {cramped ? null : (
            <Button
              variant="quiet"
              icon={addToDashboard.icon}
              {...TAKES_VALUES}
              onClick={() => withValues(addToDashboard.onSelect)}
            >
              {addToDashboard.label}
            </Button>
          )}
        </>
      ) : null}
      {moreEntries.length > 0 ? (
        <Menu
          align="end"
          open={menuOpen}
          onOpenChange={setMenuOpen}
          trigger={
            <IconButton {...TAKES_VALUES} label={t("More")} icon={<Ellipsis />} variant="quiet" />
          }
          entries={moreEntries}
        />
      ) : null}
      {question === null ? (
        canQuery && ready ? (
          <Button
            // On a SQL query, Run is the filled button: saving comes after.
            variant={native ? "secondary" : "primary"}
            disabled={broken}
            {...TAKES_VALUES}
            onClick={() => withValues(() => setDialog(forDashboard ? "dashboard" : "save"))}
          >
            {forDashboard ? (owned ? t("Apply to dashboard") : t("Add to dashboard")) : t("Save")}
          </Button>
        ) : null
      ) : changed ? (
        <>
          {canQuery && ready ? (
            <Button
              variant={mayEditSaved || native ? "secondary" : "primary"}
              disabled={broken}
              {...TAKES_VALUES}
              onClick={() => withValues(() => setDialog("save-as"))}
            >
              {t("Save as new")}
            </Button>
          ) : null}
          {mayEditSaved && ready ? (
            <Button
              variant={native ? "secondary" : "primary"}
              disabled={broken}
              loading={saveChanges.isPending}
              {...TAKES_VALUES}
              onClick={() =>
                withValues((held) =>
                  saveChanges.mutate({
                    draft: present,
                    revision: present.revision ?? question.revision,
                    // A variable new since the last save starts with the value it has now.
                    starts: saved
                      ? startsOf(present.query, held, timeZone ?? "UTC", saved.query)
                      : [],
                  }),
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

  const crumbs = useTrail(question?.collectionId, name);

  // The page's fields stand on both readings, so its line and Retry are about both.
  const behind = allUnread(unread, native ? sql.unread : metadataUnread);
  const loadError = native ? (sql.loaded ? null : sql.error) : metadataError;
  if (loadError && !ready) {
    return (
      <Page title={name} crumbs={crumbs} width="full" unread={behind}>
        <ErrorState
          title={t("Novi could not load this question's data")}
          error={loadError}
          onRetry={native ? sql.retry : retryMetadata}
          headingLevel={1}
        />
      </Page>
    );
  }

  // A question with a name has it as the page's title, and its sentence under it. One of a
  // dashboard's own keeps it through a drill or other data: it is the one Apply changes.
  const named = question !== null || owned !== undefined;
  const sentenceView = native ? null : metadata && structured && timeZone ? (
    <QuestionSentence
      query={structured}
      metadata={metadata}
      asOpened={present.asOpened}
      named={named}
      timeZone={timeZone}
      weekStart={weekStart}
      answer={answer}
      problemId={broken ? problemId : undefined}
      onEdit={mayBuild ? onEdit : undefined}
      className="question-page__sentence"
    />
  ) : (
    <Loading label={t("Loading the question")}>
      <Skeleton width="60%" height={named ? 26 : 34} />
    </Loading>
  );

  // A draft that cannot run says why in one line where its answer would be: a part the data
  // source cannot run (marked in the sentence, which takes this line as its description), or a
  // table the person may not build on, and who can change that.
  const blocked =
    structured && metadata && !broken && !canQuery && !asSaved
      ? blockedTable(structured, metadata)
      : undefined;
  // The columns of the SQL it is built on are not known: the page finds each missing, and the
  // answer says why.
  const failure = snapshot.run?.status === "failed" ? snapshot.run.error : undefined;
  const columnsUnknown =
    request !== null && isNoviError(failure) && failure.details?.columnsUnknown === true;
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
  } else if (
    structured &&
    metadata &&
    broken &&
    !columnsUnknown &&
    !(request && runner.refused(request))
  ) {
    // A refusal has its own explanation in the answer. The subsequent
    // metadata check can only say the table is missing.
    stageNotice = (
      <p className="question-problem" id={problemId}>
        {problems.find((problem) => problem.severity === "error")?.message ?? ""}
      </p>
    );
  }

  const sqlBody =
    native && sql.source && timeZone ? (
      <SqlWorkspace
        query={native}
        onQuery={onSql}
        editable={canQuery}
        source={sql.source}
        writable={sql.writable}
        runner={runner}
        snapshot={snapshot}
        answerKey={answerKey}
        savedRequest={request}
        savedQuery={saved?.query}
        draftOf={question?.id ?? owned?.id}
        values={values}
        onValues={changeValues}
        visualization={present.visualization}
        onVisualizationChange={canChangeChart ? onVisualizationChange : undefined}
        label={name}
        onDownload={downloadRequest}
        downloads={downloads}
        timeZone={timeZone}
        acting={acting}
      />
    ) : native && sql.loaded && !sql.source ? (
      <EmptyState
        size="compact"
        title={t("This data source is not available")}
        description={t("It does not exist, or you do not have access to it.")}
        headingLevel={2}
      />
    ) : native ? (
      <Loading label={t("Loading the question")}>
        <Skeleton height={200} />
      </Loading>
    ) : null;

  return (
    <Page title={name} crumbs={crumbs} width="full" unread={behind}>
      <div className="question-page">
        {question === null && (native || named) ? (
          <>
            <header className="question-page__header">
              <div className="question-page__titles">
                <h1 className="question-title">{owned?.name ?? newName}</h1>
              </div>
              <div className="question-page__actions">{actions}</div>
            </header>
            {sentenceView}
          </>
        ) : question === null ? (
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
                  <TitleField
                    question={question}
                    save={saveText}
                    resumed={resumed.name}
                    onDrop={() => keep.remove(keptTextKey(question.id, "name"))}
                  />
                ) : (
                  <h1 className="question-title">{question.name}</h1>
                )}
                {question.actions.rename && (question.description || describing) ? (
                  <DescriptionField
                    question={question}
                    save={saveText}
                    resumed={resumed.description}
                    onDrop={() => keep.remove(keptTextKey(question.id, "description"))}
                    adding={describing === "asked"}
                    onBegin={() => setDescribing((now) => now ?? "open")}
                    onEnd={() => setDescribing(null)}
                  />
                ) : question.description ? (
                  <p className="question-page__description">{question.description}</p>
                ) : null}
              </div>
              <div className="question-page__actions">{actions}</div>
            </header>
            {question.archived ? (
              <Notice
                role="note"
                action={
                  question.actions.restore ? (
                    <Button
                      size="compact"
                      loading={restore.isPending}
                      onClick={() => restore.mutate(question)}
                    >
                      {t("Restore")}
                    </Button>
                  ) : undefined
                }
              >
                {t("This question is in the trash.")}
              </Notice>
            ) : null}
            {sentenceView}
          </>
        )}
        <EditNoticeLine
          notice={state.notice}
          onUndo={undo}
          onDismiss={() => dispatch({ type: "dismiss" })}
        />
        {native ? (
          sqlBody
        ) : metadata ? (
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
            onDownload={request && !stageNotice && !columnsUnknown ? onDownload : undefined}
            downloads={downloads}
            notice={stageNotice}
          />
        ) : null}
      </div>

      {dialog === "subscribe" && question ? (
        <Subscribe
          item={{ kind: "question", id: question.id }}
          values={values}
          parameters={
            question.query.type === "native"
              ? question.query.tags.map((tag) => tagParameter(tag))
              : []
          }
          close={() => setDialog(null)}
        />
      ) : null}
      {dialog === "history" && question ? (
        <History
          target={{ kind: "question", id: question.id }}
          dirty={changed}
          close={() => setDialog(null)}
          preview={(version, check) =>
            version.kind === "question" ? (
              <PastQuestion id={question.id} version={version} check={check} />
            ) : null
          }
          save={async (body, signal) => {
            // Wait for any rename already sent, but never advance the revision confirmed in History.
            const answer = await inTurn.run(body.revision, () =>
              call(
                questionRoutes.restoreVersion,
                { params: { id: question.id }, body },
                { signal },
              ),
            );
            if (signal.aborted) return;
            const restored = takeChangedQuestion(queryClient, answer);
            if (restored) {
              known.current.set(restored.revision, savedVersion(restored));
              replaceNext.current = true;
              dispatch({ type: "reset", draft: savedDraft(restored) });
            }
            void invalidateContent(queryClient);
          }}
        />
      ) : null}
      {ready ? (
        <SaveDialog
          open={dialog === "save" || dialog === "save-as"}
          onOpenChange={(open) => setDialog(open ? dialog : null)}
          draft={present}
          suggestedName={
            dialog === "save-as" && question
              ? t("{name} (copy)", { name: question.name })
              : suggestedName
          }
          collectionId={
            question?.collectionId ??
            present.proposed?.collectionId ??
            // Where it was started is not known until the server has said the person may add there.
            (question === null && startedIn !== undefined && started.isPending
              ? undefined
              : startedPlace)
          }
          title={dialog === "save-as" ? t("Save as a new question") : t("Save question")}
          copyOf={
            dialog === "save-as" && question
              ? { id: question.id, revision: present.revision ?? question.revision }
              : undefined
          }
          starts={startsOf(present.query, values, timeZone ?? "UTC")}
          onSaved={(created, sent, starts) => {
            toast({ title: t("Saved"), tone: "success" });
            leaveTo(created);
            // The answer acts on what was sent: what changed since, by any path, stays a change of
            // the new question.
            const savedAs = savedDraft(created);
            const added = startedBy(sent, starts);
            const kept = savedAs ? carry(added(sent), added(latestPresent.current), savedAs) : null;
            void navigate({
              to: "/question/$id",
              params: { id: created.id },
              search: {
                q:
                  kept && savedAs && !sameContent(kept, savedAs)
                    ? draftAddress(keep, kept)
                    : undefined,
              },
              ...(question === null ? ofSameThing(router) : {}),
              ignoreBlocker: true,
            });
          }}
        />
      ) : null}
      {copying ? (
        <SaveDialog
          open
          onOpenChange={(open) => (open ? undefined : setCopying(null))}
          draft={copying.draft}
          suggestedName={t("{name} (copy)", { name: copying.question.name })}
          // Beside the one copied, or in the person's own items where they may not add to that.
          collectionId={copying.question.actions.edit ? copying.question.collectionId : null}
          title={t("Copy “{name}”", { name: copying.question.name })}
          copyOf={{ id: copying.question.id, revision: copying.question.revision }}
          unchanged={copying.question}
          onSaved={(created) => {
            toast({ tone: "success", title: t("Created “{name}”", { name: created.name }) });
            leaveTo(created);
            void navigate({
              to: "/question/$id",
              params: { id: created.id },
              search: { q: undefined },
            });
          }}
        />
      ) : null}
      {forDashboard && ready ? (
        <DashboardQuestionDialog
          open={dialog === "dashboard"}
          onOpenChange={(open) => setDialog(open ? "dashboard" : null)}
          title={owned ? t("Apply to dashboard") : t("Add to dashboard")}
          note={
            owned && dialog === "dashboard"
              ? lostWords(keep, forDashboard, { id: owned.id, query }, metadata)
              : undefined
          }
          confirm={owned ? t("Apply") : t("Add")}
          initial={owned ?? { name: suggestedName, description: null }}
          starts={startsOf(present.query, values, timeZone ?? "UTC", owned?.query)}
          onConfirm={(named, starts) => {
            const held = latestPresent.current;
            const sent = { ...held, query: withStarts(held.query, starts) };
            const id = owned?.id ?? newId();
            const kept = returnQuestion(keep, forDashboard, {
              question: {
                id,
                ...named,
                query: sent.query,
                visualization: sent.visualization,
              },
              resultColumns: draftColumns(sent, metadata),
              needs: neededVariables(sent.query, language?.syntax),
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
              to: dashboardPath(forDashboard),
              params: { id: forDashboard },
              search: { [PAGE_KEYS.built]: id },
              ignoreBlocker: true,
            });
          }}
        />
      ) : null}
      {dialog === "sql" && structured ? (
        <SqlDialog
          open
          onOpenChange={(open) => setDialog(open ? "sql" : null)}
          query={structured}
          onEditAsSql={
            sqlLanguage && metadata?.datasource
              ? (statement) => {
                  const source = metadata.datasource;
                  if (!source) return;
                  const copy = templateFromStatement(statement, sqlLanguage.syntax);
                  setDialog(null);
                  void navigate({
                    to: "/question/new",
                    search: {
                      mode: "sql",
                      q: draftAddress(keep, {
                        query: inLanguage(
                          {
                            type: "native",
                            version: structured.version,
                            datasourceId: structured.datasourceId,
                            text: copy.text,
                            tags: copy.tags,
                          },
                          sqlLanguage,
                        ),
                        visualization: present.visualization,
                      }),
                      dashboard: forDashboard,
                      owned: owned?.id,
                      collection: startedIn,
                    },
                  });
                }
              : undefined
          }
        />
      ) : null}
      {dialog === "sql" && native ? (
        <SqlTextDialog
          open
          onOpenChange={(open) => setDialog(open ? "sql" : null)}
          text={native.text}
        />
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
          move={moveTo}
          conflict={conflict?.at === "move" ? choiceOf(conflict) : null}
          onMoved={() => {
            void queryClient.invalidateQueries({ queryKey: apiKey(questionRoutes.get) });
            toast({ title: t("Moved"), tone: "success" });
          }}
        />
      ) : null}
      {question?.collectionId ? (
        <ShareDialog
          open={dialog === "share"}
          onOpenChange={(open) => setDialog(open ? "share" : null)}
          kind="question"
          id={question.id}
          name={question.name}
          collectionId={question.collectionId}
          shown={
            timeZone ? onScreen(addressVariables(question.query), values, timeZone) : undefined
          }
          canMove={question.actions.move}
          move={(to) => moveTo(to)}
          conflict={conflict?.at === "move" ? choiceOf(conflict) : null}
        />
      ) : null}
      {question ? (
        <AddToDashboardDialog
          open={dialog === "add-to-dashboard"}
          onOpenChange={(open) => setDialog(open ? "add-to-dashboard" : null)}
          questionId={question.id}
          collectionId={question.collectionId}
        />
      ) : null}
      {question ? (
        <ConfirmDialog
          open={dialog === "trash"}
          onOpenChange={(open) => setDialog(open ? "trash" : null)}
          title={t("Move “{name}” to the trash?", { name: question.name })}
          description={[
            t(
              "It leaves its collection and any dashboard showing it. You can restore it from the trash.",
            ),
            ...(stopping > 0
              ? [
                  t("{count} questions built on it will not run while it is in the trash.", {
                    count: stopping,
                  }),
                ]
              : []),
          ].join(" ")}
          confirmLabel={t("Move to trash")}
          tone="danger"
          onConfirm={async () => {
            const from = versionAt(question.revision);
            try {
              await trashFrom(question.revision);
            } catch (error) {
              if (!(isNoviError(error) && error.code === "conflict")) throw error;
              // Someone else saved first: the choice takes this dialog's place.
              const asked = await askAboutTheirs(from, ["trash"], {
                at: "page",
                keepMine: (theirs) => trashFrom(theirs.revision),
                takeTheirs: () => undefined,
              });
              if (!asked) throw error;
            }
          }}
        />
      ) : null}
      {conflict?.at === "page" ? (
        <ConflictDialog key={conflict.id} open {...choiceOf(conflict)} />
      ) : null}
      <LeaveDialog
        {...leave}
        lost={t("Your changes to “{name}” will be lost.", { name: question?.name ?? name })}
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
    <p className="question-page__line" role="status">
      {t("This browser is not keeping your changes. Save before you close or reload this tab.")}
    </p>
  );
}

/**
 * Applied to its dashboard, a question keeps the filters that still fit it
 * (`filtersLost`): the others are named, for whoever is about to apply it.
 */
function lostWords(
  keep: KeptWork,
  dashboardId: string,
  question: Pick<OwnedQuestion, "id" | "query">,
  metadata: QuestionMetadata | undefined,
): string | undefined {
  const kept = peekStashedEdit(keep, dashboardId);
  const lost = kept ? filtersLost(kept.draft, question, metadata) : [];
  if (lost.length === 0) return undefined;
  return t(
    "{filters} will stop filtering this question: the variable or column is gone, or is of another type.",
    {
      filters: new Intl.ListFormat(locale(), { type: "conjunction" }).format(
        lost.map(({ name }) => t("“{name}”", { name })),
      ),
    },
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
