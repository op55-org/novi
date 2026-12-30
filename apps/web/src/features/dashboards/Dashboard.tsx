import {
  type CardWiring,
  type ClickedValue,
  type Dashboard,
  type DownloadFormat,
  dashboardRoutes,
  dashboardStartSchema,
  datasourceRoutes,
  isNoviError,
  newId,
  type OwnedQuestion,
  type Parameter,
  type ParameterValue,
  parameterIssue,
  type Question,
  questionRoutes,
  type ResultSet,
  routeUrl,
  runRoutes,
  type CardQuestion as ShownQuestion,
} from "@novi/core";
import {
  applyParameters,
  canDrill,
  type Drill,
  drills,
  outsideList,
  type ParameterWiring,
} from "@novi/query";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import {
  ChartColumnBig,
  Ellipsis,
  FolderInput,
  Heading,
  History as HistoryIcon,
  Link2,
  Maximize,
  Minimize,
  Pencil,
  Plus,
  Redo2,
  RotateCw,
  Rows3,
  Search,
  Share2,
  Text,
  TextInitial,
  Timer,
  Undo2,
} from "lucide-react";
import {
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  apiKey,
  apiQuery,
  call,
  failedTableRun,
  isRefusal,
  type ReadAgain,
} from "../../api/index.ts";
import { useOffersQuestion } from "../../app/building.ts";
import { useKeptWork, useShownKept } from "../../app/keep.ts";
import { PHONE, useMediaQuery } from "../../app/media.ts";
import {
  ConflictDialog,
  LeaveDialog,
  otherPage,
  useLeaveSignal,
  useLeaving,
  useSaveMutation,
  useSayEnded,
} from "../../app/saving.tsx";
import { useKeepOnEnd } from "../../app/session.ts";
import { ofSameThing } from "../../app/shell/keyboard.ts";
import { Page } from "../../app/shell/Page.tsx";
import { useFunctions } from "../../functions.tsx";
import { locale, t } from "../../i18n/index.ts";
import {
  Button,
  ButtonLink,
  EmptyState,
  errorMessage,
  FloatingContainer,
  IconButton,
  isMac,
  Menu,
  type MenuEntry,
  Notice,
  useToast,
} from "../../ui/index.ts";
import { isShared, reaches } from "../collections/audience.ts";
import { invalidateContent } from "../collections/dialogs.tsx";
import { type MovedAlong, ShareDialog } from "../collections/ShareDialog.tsx";
import { useTrail } from "../collections/trail.tsx";
import { DrillMenu, type MenuReturn, menuReturn } from "../drills/index.ts";
import { useReportZone } from "../filters/index.ts";
import { History } from "../history/History.tsx";
import { draftAddress, draftOf as questionDraft } from "../questions/draft.ts";
import { downloadSortOf, tableReads, useDownloads } from "../runs/index.ts";
import { Subscribe, useSubscriptionEntries } from "../subscriptions/Subscribe.tsx";
import {
  type KeptView,
  keptView,
  preloadDrawing,
  type TableReads,
  useVisualizationRegistry,
  type VisualizationClickEvent,
} from "../visualization/index.ts";
import { HeadingCard, LinkCard, LinkDialog, TextCard } from "./cards/ContentCards.tsx";
import { ExpandedCard } from "./cards/ExpandedCard.tsx";
import { QuestionCard } from "./cards/QuestionCard.tsx";
import {
  type CardActions,
  CardOrderContext,
  DashboardContext,
  type DashboardEnvironment,
  type EditedQuestion,
  type MayEdit,
  VisibilityTracker,
} from "./context.ts";
import { addTabTo, DashboardTabs } from "./DashboardTabs.tsx";
import { DescriptionField, descriptionProblem } from "./Description.tsx";
import {
  cardsOn,
  cardTitle,
  currentTab,
  type DashboardDraft,
  type DashboardRead,
  type DraftCard,
  documentOf,
  draftOf,
  newDocument,
  type QuestionCard as QuestionCardData,
  questionsRead,
  sameDraft,
  sameRead,
  unsavedQueries,
} from "./document.ts";
import {
  type EditorState,
  editorReducer,
  initialEditor,
  isDirty,
  packedDraft,
  restoredEditor,
} from "./editor.ts";
import { AddFilter } from "./filterbar/AddFilter.tsx";
import { FilterBar } from "./filterbar/FilterBar.tsx";
import { FilterSettings } from "./filterbar/FilterSettings.tsx";
import { MisfitNotices } from "./filterbar/MisfitNotices.tsx";
import { useAwaitedWires } from "./filterbar/useFilterCards.ts";
import { rangeWords, valueWords } from "./filterbar/words.ts";
import {
  currentValue,
  needsValue,
  pageValue,
  readValues,
  resetValues,
  valuesFor,
  withPageValue,
  writeValue,
} from "./filters.ts";
import type { EditGridItem } from "./grid/EditGrid.tsx";
import { ViewGrid, type ViewGridItem } from "./grid/ViewGrid.tsx";
import { type Box, DEFAULT_SIZES, keyboardPlace, MIN_SIZES, readingOrder } from "./layout.ts";
import type { ReplacedThing } from "./merge.ts";
import { NewDashboardDialog } from "./NewDashboardDialog.tsx";
import { onScreen } from "./on-screen.ts";
import { PastDashboard } from "./PastDashboard.tsx";
import { usePlaceActions } from "./placeActions.tsx";
import {
  arrives,
  type Choice,
  keptChoices,
  questionsIn,
  type Reading,
  usePlacing,
  type Waiting,
} from "./placing.ts";
import { QuestionPicker } from "./QuestionPicker.tsx";
import {
  type CardQuestion,
  canExplore,
  draftQuestion,
  fetchCardQuestion,
  stopsRunning,
  useCardQuestions,
  withMetadata,
} from "./questions.ts";
import { asRefused, type Refusal, refusalsOf } from "./refusals.ts";
import {
  type CardRoute,
  type CardRunState,
  cardKey,
  DashboardRunner,
  type PlannedCard,
} from "./runs.ts";
import { filterValuesSource } from "./saved-values.ts";
import { cardShape, phoneHeight } from "./shape.ts";
import {
  clearReturnedQuestion,
  clearStashedEdit,
  type Panel,
  peekReturnedQuestion,
  peekStashedEdit,
  type ReturnedQuestion,
  returnedQuestionKey,
  stashEdit,
  stashedEditKey,
} from "./stash.ts";
import { TrashNotice } from "./TrashNotice.tsx";
import { VisualizationDrawer } from "./VisualizationDrawer.tsx";
import { clickFilters, stillFits, targetsFor, wiringForQuestion } from "./wiring.ts";

/** The editor's grid, with its library: loaded when Edit is near (hovered or focused), not for viewing. */
const loadEditGrid = () => import("./grid/EditGrid.tsx");
const EditGrid = lazy(loadEditGrid);

/** The auto-refresh intervals offered, in minutes; 0 is off. */
const REFRESH_MINUTES = [0, 1, 5, 15, 60] as const;

type Picker = { mode: "add" } | { mode: "replace"; cardId: string } | null;

/**
 * A click on a card's answer, whose menu is open. What it offers is worked
 * out as the page draws, from the reading of the question the answer is
 * for, so it waits for that reading and follows it when it comes.
 */
interface MenuState {
  cardId: string;
  event: VisualizationClickEvent;
  /** The answer clicked: the menu closes when the card shows another. */
  run: CardRunState["run"];
  returnTo: MenuReturn | null;
}

/**
 * What a click on a card's answer offers: its drills and the dashboard's
 * filters it can set, built from the reading of the card's question the
 * answer is for; `waiting` while the page holds no reading of it.
 */
type Offers =
  | { waiting: true }
  | {
      waiting: false;
      drills: Drill[];
      filters: ReturnType<typeof clickFilters>;
      /** The reading the offers are built from could not be had: why. */
      failed?: unknown;
    };

/** The address of a dashboard: its filters by slug, and the page's own keys. */
type DashboardSearch = Record<string, unknown>;

/**
 * A dashboard: its name, its filters in a bar, its tabs, and its cards
 * where they were put. Viewing is the default; "Edit" turns the same page
 * into its editor, with nothing else changing place. The editor keeps one
 * draft of the document with undo and saves it whole.
 */
/** A save of the editor's changes as sent: the draft, the revision it was made on, and the agent's draft it finishes. */
interface SentDashboard {
  draft: DashboardDraft;
  revision: number;
  fromDraft: string | null;
}

/** Why the page saves no more: what it holds is only there to copy. */
type Finished =
  /** The draft was saved as another dashboard, whose id is given to those who may see it. */
  | { why: "saved-elsewhere"; id: string | null }
  /** Its own first save was made; what was changed since could not be taken along. */
  | { why: "left-behind"; id: string };

interface DashboardViewProps {
  dashboard: DashboardRead &
    Pick<Dashboard, "id" | "collectionId" | "audience" | "archived" | "copyLeavesOut"> & {
      actions: Pick<Dashboard["actions"], "edit" | "move" | "trash" | "restore">;
    };
  /** A draft without a saved dashboard. Only the first save makes the document. */
  creating?: DashboardDraft & { creatingIn: string };
  /** The latest reading of the dashboard failed: the page says so. */
  unread?: ReadAgain | undefined;
}

/** A dashboard and its editor, including the first save from a draft. */
export function DashboardView({ dashboard, creating, unread }: DashboardViewProps) {
  const leaving = useLeaveSignal();
  const router = useRouter();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const registry = useVisualizationRegistry();
  const functions = useFunctions();
  const phone = useMediaQuery(PHONE);
  const search = useSearch({ strict: false }) as DashboardSearch;

  // -- The draft, and changes kept while a new question was being built --
  const keep = useKeptWork();
  const [stash] = useState(() => {
    const kept = peekStashedEdit(keep, dashboard.id);
    // A save on its way when the page was loaded again, which the dashboard read now is: done.
    if (
      kept?.saving === "sent" &&
      dashboard.revision > kept.revision &&
      sameDraft(draftOf(dashboard), kept.draft)
    ) {
      return null;
    }
    return kept;
  });
  // A save that was refused, or on its way while someone else saved, waits for the person's choice
  // again; other kept changes come back through the merge a conflict uses, which says what it
  // replaced.
  const asking =
    stash?.saving === "asked" || (stash?.saving === "sent" && dashboard.revision > stash.revision);
  const [state, dispatch] = useReducer(editorReducer, dashboard, (read): EditorState => {
    if (creating) {
      const present = stash?.draft ?? creating;
      return {
        ...initialEditor(read),
        present,
        packed: packedDraft(present),
        fromDraft: dashboard.id,
      };
    }
    return stash ? restoredEditor(stash, read, !asking) : initialEditor(read);
  });
  const [history, setHistory] = useState(false);
  const draft = state.present;
  const { creatingIn } = draft;
  const trail = useTrail(creating ? null : dashboard.collectionId, draft.name);

  // -- Questions on their way to the dashboard (`placing.ts`) --
  const named = (key: "add" | "built"): string | null => {
    const value = pageValue(search, key, draft.parameters);
    return typeof value === "string" && value ? value : null;
  };
  const linkedId = named("add");
  const builtId = named("built");
  /**
   * What is brought here to be placed: the question built for the
   * dashboard, which this tab keeps until its card is drawn, whatever the
   * address says; and the saved question a link names, unless it is on the
   * dashboard already.
   */
  const arriving = (present: DashboardDraft): Choice[] => {
    const returned = peekReturnedQuestion(keep, dashboard.id);
    const known = (id: string) =>
      returned?.question.id === id ||
      present.questions.some((question) => question.id === id) ||
      present.cards.some((card) => card.kind === "question" && card.questionId === id);
    return [
      ...(returned ? [{ kind: "own" as const, returned, tabId: stash?.tabId ?? null }] : []),
      ...(linkedId && !known(linkedId)
        ? [
            {
              kind: "add" as const,
              questions: [{ id: linkedId, name: null }],
              tabId: null,
              linked: true as const,
            },
          ]
        : []),
    ];
  };
  const placing = usePlacing(
    () => [...arriving(draft), ...(stash?.confirmed ?? [])],
    (choice, signal) => readChoice(choice, signal),
  );
  // One for a card no longer on the dashboard has nowhere to go, unless Undo brings the card back.
  const waiting = placing.waiting.filter(
    ({ choice }) =>
      choice.kind !== "replace" || draft.cards.some((card) => card.id === choice.cardId),
  );
  const latestWaiting = useRef(waiting);
  latestWaiting.current = waiting;
  const arrivalWaits = waiting.some(({ choice }) => arrives(choice));
  const [editing, setEditing] = useState(!!creating || stash !== null || waiting.length > 0);
  // The kept changes stay in the tab until what came with them is placed, so a reload before that
  // brings both back; after that, only a save on its way or waiting for a choice is kept there.
  const released = useRef(false);
  const release = () => {
    if (released.current) return;
    released.current = true;
    if (stash ? !asking : peekStashedEdit(keep, dashboard.id)?.saving === "sent") {
      clearStashedEdit(keep, dashboard.id);
    }
  };
  useEffect(() => {
    if (waiting.length === 0) release();
  }, [waiting.length === 0]);
  const dirty = !!creating || waiting.length > 0 || isDirty(state);
  // How many questions are built on each of the saved dashboard's own questions, read while it
  // is edited, so removing a card can say what stops running when the dashboard is saved.
  const ownedSaved = editing ? dashboard.questions.map((question) => question.id) : [];
  const dependentCounts = useQueries({
    queries: ownedSaved.map((id) => ({
      ...apiQuery(questionRoutes.dependents, { params: { id } }),
      retry: false,
    })),
  });
  const dependents = new Map(
    ownedSaved.flatMap((id, index) => {
      const count = dependentCounts[index]?.data?.count;
      return count === undefined ? [] : [[id, count] as const];
    }),
  );
  const latestState = useRef(state);
  latestState.current = state;

  // A merge that kept the person's changes over someone else's says which, once.
  useEffect(() => {
    if (state.replaced.length === 0) return;
    toast({
      title: t("Yours replaced their changes to {things}", {
        things: replacedWords(state.replaced),
      }),
    });
  }, [state.replaced]);

  // What a card says of its question and the request that answers it come from one reading: the
  // editor's `saved`, which a new reading reaches as a whole. Viewing, it replaces the draft;
  // editing, a question read anew reaches the cards that show it, and the person's changes stay.
  useEffect(() => {
    const current = latestState.current;
    if (!editing) {
      if (current.revision !== dashboard.revision || !sameRead(current.saved, dashboard))
        dispatch({ type: "discard", dashboard });
      return;
    }
    for (const [questionId, question] of questionsRead(current.saved, dashboard))
      dispatch({ type: "question-read", questionId, question });
  }, [dashboard, editing]);
  const lastRead = state.saved;

  // -- Filters: the values the address sets --
  const values = useMemo(() => readValues(draft.parameters, search), [draft.parameters, search]);
  const savedIds = useMemo(
    () => new Set(lastRead.parameters.map((parameter) => parameter.id)),
    [lastRead.parameters],
  );
  const runValues = useMemo(() => valuesFor(values, savedIds), [values, savedIds]);
  const setValue = useCallback(
    (parameter: Parameter, value: ParameterValue | undefined) => {
      void navigate({
        to: ".",
        search: (previous: DashboardSearch) => writeValue(previous, parameter, value),
      });
    },
    [navigate],
  );
  const resetFilters = useCallback(() => {
    void navigate({
      to: ".",
      search: (previous: DashboardSearch) => resetValues(previous, draft.parameters),
    });
  }, [navigate, draft.parameters]);

  // -- Tabs --
  const shownTab = pageValue(search, "tab", draft.parameters);
  const tabId = currentTab(draft.tabs, typeof shownTab === "string" ? shownTab : stash?.tabId);
  const selectTab = useCallback(
    (id: string) =>
      void navigate({
        to: ".",
        search: (previous: DashboardSearch) => withPageValue(previous, "tab", id, draft.parameters),
      }),
    [navigate, draft.parameters],
  );

  // -- Running --
  // An answer for another revision of a card's question than it shows: the question is read again.
  const failedRun = useRef<(cardId: string, error: unknown) => boolean>(() => false);
  const otherRevision = useRef<(cardId: string) => void>(() => undefined);
  const [runner] = useState(
    () =>
      new DashboardRunner(creatingIn ? { collectionId: creatingIn } : dashboard.id, {
        onFailure: (id, error) => failedRun.current(id, error),
        onOtherRevision: (cardId) => otherRevision.current(cardId),
        // A card's question may have moved out of sight or into the trash: the dashboard is read
        // again, and its cards say what it says of them now.
        onGone: () =>
          void queryClient.invalidateQueries({
            queryKey: apiKey(dashboardRoutes.get, { params: { id: dashboard.id } }),
          }),
      }),
  );
  const [tracker] = useState(
    () => new VisibilityTracker((id, visibility) => runner.setVisibility(id, visibility)),
  );
  useEffect(
    () => () => {
      runner.dispose();
      tracker.disconnect();
    },
    [runner, tracker],
  );
  // A preview is read as the dashboard will be made: in the collection chosen for it now.
  useEffect(() => {
    if (creatingIn) runner.retarget({ collectionId: creatingIn });
  }, [runner, creatingIn]);
  useEffect(() => {
    void preloadDrawing();
  }, []);
  const savedCards = useMemo(
    () => new Map(lastRead.cards.map((card) => [card.id, card])),
    [lastRead.cards],
  );
  const parametersById = useMemo(
    () => new Map(lastRead.parameters.map((parameter) => [parameter.id, parameter])),
    [lastRead.parameters],
  );
  const shown = useMemo(() => readingOrder(cardsOn(draft, tabId)), [draft, tabId]);
  // The order a phone stacks them in, kept while it is the same so cards are not drawn again.
  const orderKey = shown.map((card) => card.id).join(",");
  const cardOrder = useMemo(() => (orderKey === "" ? [] : orderKey.split(",")), [orderKey]);
  // A card runs with the filters of the document it is run from: the saved dashboard's while
  // viewing, the draft's while editing, where every card runs as the draft holds it.
  const filtersNow = editing ? draft.parameters : lastRead.parameters;
  const valuesNow = editing ? values : runValues;
  const missingFor = useCallback(
    (card: QuestionCardData): { id: string; name: string } | null => {
      for (const wire of card.wiring) {
        const parameter = filtersNow.find((each) => each.id === wire.parameterId);
        if (parameter && needsValue(parameter, valuesNow))
          return { id: parameter.id, name: parameter.name };
      }
      return null;
    },
    [filtersNow, valuesNow],
  );
  // The dashboard's own questions this draft made or changed run their query until saved.
  const unsaved = useMemo(
    () => unsavedQueries(draft, lastRead.questions),
    [draft.questions, lastRead.questions],
  );
  const routeOf = useCallback(
    (card: QuestionCardData): CardRoute => {
      if (!editing) return { kind: "card" };
      const query = unsaved.get(card.questionId);
      return {
        kind: "draft",
        card: {
          id: card.id,
          questionId: card.questionId,
          ...(query ? { query } : {}),
          wiring: card.wiring,
        },
      };
    },
    [editing, unsaved],
  );
  // -- Refresh, auto-refresh, full screen --
  const refreshMinutes =
    REFRESH_MINUTES.find(
      (minutes) => minutes === Number(pageValue(search, "refresh", draft.parameters)),
    ) ?? 0;
  useAutoRefresh(runner, refreshMinutes);
  const root = useRef<HTMLDivElement>(null);
  const fullScreen = useFullScreen(root);
  // Full screen shows nothing outside the dashboard, so what the page says of its reading goes in it.
  const [saidIn, setSaidIn] = useState<HTMLElement | null>(null);
  const [header, setHeader] = useState<HTMLElement | null>(null);
  useBarHeight(editing ? header : null, root);

  // -- What each card's question offers (wiring, clicks, drills) --
  const questionIds = useMemo(
    () =>
      draft.cards.flatMap((card) =>
        card.kind === "question" && card.question.available ? [card.questionId] : [],
      ),
    [draft.cards],
  );
  // Read once the first answers are in, so these reads never queue ahead of the cards' run.
  const settled = useSettled(runner);
  const localQuestions = useMemo(() => {
    const local = new Map<string, Question>();
    for (const owned of draft.questions) {
      if (!unsaved.has(owned.id)) continue;
      const card = draft.cards.find(
        (each) => each.kind === "question" && each.questionId === owned.id,
      );
      const columns =
        card?.kind === "question" && card.question.available ? card.question.resultColumns : [];
      local.set(owned.id, draftQuestion(owned, dashboard, columns));
    }
    return local;
  }, [draft.questions, draft.cards, unsaved, dashboard]);
  // A click asks for them at once: what it offers waits for them.
  const [menu, setMenu] = useState<MenuState | null>(null);
  const cardQuestions = useCardQuestions(
    questionIds,
    editing || settled || menu !== null,
    localQuestions,
  );

  const plan = useMemo(() => {
    const planned: PlannedCard[] = [];
    for (const card of shown) {
      if (card.kind !== "question" || !card.question.available || missingFor(card)) continue;
      const route = routeOf(card);
      const base = cardKey({ route, card, parameters: filtersNow, values: valuesNow });
      const key = JSON.stringify([base, cardQuestions.answerKeys.get(card.questionId) ?? 0]);
      const runsQuery = route.kind === "draft" && route.card.query !== undefined;
      const revision = !runsQuery && card.question.available ? card.question.revision : undefined;
      planned.push({ id: card.id, route, key, revision });
    }
    return planned;
  }, [shown, missingFor, routeOf, filtersNow, valuesNow, cardQuestions.answerKeys]);
  const plannedKeys = useMemo(() => new Map(plan.map((card) => [card.id, card.key])), [plan]);
  const planKey = JSON.stringify(plan) + JSON.stringify(valuesNow) + JSON.stringify(filtersNow);
  // Every card's answer is kept for coming back to its tab; only the planned ones run.
  const cardIds = draft.cards.map((card) => card.id).join(",");
  useEffect(() => {
    runner.plan(plan, valuesNow, cardIds.split(","), filtersNow);
  }, [planKey, cardIds]);

  failedRun.current = (id, error) => {
    const card = draft.cards.find((each) => each.id === id);
    if (card?.kind !== "question") return false;
    const question =
      localQuestions.get(card.questionId) ??
      queryClient.getQueryData(
        apiQuery(questionRoutes.get, { params: { id: card.questionId } }).queryKey,
      );
    return failedTableRun(queryClient, question?.query, error);
  };

  // -- Editing --
  const nameAtFocus = useRef(draft.name);
  const nameErrorId = useId();
  const nameCheck = dashboardStartSchema.shape.name.safeParse(draft.name);
  const nameProblem =
    editing && !nameCheck.success ? nameCheck.error.issues[0]?.message : undefined;
  // What the last save was refused for, until the person changes that part of the dashboard.
  const [refused, setRefused] = useState<{ sent: SentDashboard; refusals: Refusal[] } | null>(null);
  const refusals =
    refused?.refusals.filter((each) =>
      asRefused(
        each,
        { draft: refused.sent.draft, collectionId: refused.sent.draft.creatingIn },
        { draft, collectionId: creatingIn },
      ),
    ) ?? [];
  const nameError = nameProblem ?? refusals.find((each) => each.part.kind === "name")?.message;
  const invalidDescription = editing ? descriptionProblem(draft.description) : undefined;
  const descriptionError =
    invalidDescription ?? refusals.find((each) => each.part.kind === "description")?.message;
  // Whether the description has its field with nothing in it yet.
  const [describing, setDescribing] = useState(false);
  // The dialog that asks what a new dashboard starts with, open again on the one being edited.
  const [starting, setStarting] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(stash?.panel ?? null);
  const latestPanel = useRef(panel);
  latestPanel.current = panel;
  const [writing] = useState(() => new Set(stash?.writing));
  const [picker, setPicker] = useState<Picker>(null);
  const [linking, setLinking] = useState(false);
  const [conflict, setConflict] = useState(asking);
  const [finished, setFinished] = useState<Finished | null>(null);
  const [saveErrors, setSaveErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [announcement, setAnnouncement] = useState("");
  const [opened, setOpened] = useState<{ id: string; nonce: number } | null>(null);
  const [focusCard, setFocusCard] = useState<string | null>(null);

  // A new card is scrolled to and focused once it is on the page, unless the person has gone on by
  // then: a list they opened meanwhile would lose the keyboard to it, and close.
  useEffect(() => {
    if (!focusCard) return;
    let frame = 0;
    const until = performance.now() + 3000;
    const attempt = () => {
      // The editor's grid puts a new card on the page a frame or two after it is added, and
      // the first card of an empty dashboard waits for the grid itself to load.
      const element = root.current?.querySelector<HTMLElement>(
        `${editing && !phone ? ".dash-edit-grid " : ""}[data-card-id="${focusCard}"] .dash-card`,
      );
      if (!element && performance.now() < until) {
        frame = requestAnimationFrame(attempt);
        return;
      }
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      element?.scrollIntoView({ block: "nearest", behavior: still ? "auto" : "smooth" });
      // A card with words to type (a new heading or text) gets its field focused instead.
      const field = element?.querySelector<HTMLElement>("[data-autofocus]");
      (field ?? element)?.focus({ preventScroll: true });
      setFocusCard(null);
    };
    frame = requestAnimationFrame(attempt);
    const wentOn = () => setFocusCard(null);
    document.addEventListener("pointerdown", wentOn, true);
    document.addEventListener("keydown", wentOn, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", wentOn, true);
      document.removeEventListener("keydown", wentOn, true);
    };
  }, [focusCard, editing, phone]);

  const questionCards = useMemo(
    () =>
      readingOrder(
        draft.cards.filter((card): card is QuestionCardData => card.kind === "question"),
      ),
    [draft.cards],
  );
  // Dates and times in the filters are the report's, the zone its answers are in.
  const timeZone = useReportZone(useAnswerZone(runner, questionCards));

  // A filter's column chosen while questions are read reaches them as they come; Save waits for it.
  const connecting = useAwaitedWires(draft, cardQuestions, dispatch);

  /** A saved question as a card shows it. The dashboard's own may be changed by its editors. */
  const shownOf = (question: Question): ShownQuestion => ({
    available: true,
    name: question.name,
    description: question.description,
    queryType: question.query.type,
    datasourceId: question.datasourceId,
    visualization: question.visualization,
    resultColumns: question.resultColumns,
    ownedByDashboard: question.dashboardId === dashboard.id,
    canEdit: question.dashboardId === dashboard.id ? dashboard.actions.edit : question.actions.edit,
    revision: question.revision,
    audience: question.audience,
  });

  // A card answered for another revision of its question: the dashboard and the question are read
  // again, so its cards show the question as it is and run for it.
  otherRevision.current = (cardId) => {
    const card = latestState.current.present.cards.find((each) => each.id === cardId);
    if (card?.kind !== "question") return;
    void queryClient.invalidateQueries({
      queryKey: apiKey(dashboardRoutes.get, { params: { id: dashboard.id } }),
    });
    const read = apiQuery(questionRoutes.get, { params: { id: card.questionId } });
    void queryClient
      .invalidateQueries({ queryKey: read.queryKey })
      .then(() => queryClient.fetchQuery(read))
      .then(
        (question) =>
          dispatch({ type: "question-read", questionId: question.id, question: shownOf(question) }),
        // Unread, the card keeps its answer marked out of date.
        () => undefined,
      );
  };

  const latestQuestions = useRef({ byId: cardQuestions.byId, local: localQuestions });
  latestQuestions.current = { byId: cardQuestions.byId, local: localQuestions };
  /**
   * What every card wired to a filter shows, which a question placed now is
   * wired like. The person goes on editing while it is read, so it reads
   * until no card wired by then is missing; one that cannot be read is
   * left out.
   */
  const readWired = async (signal: AbortSignal) => {
    const read = new Map<string, CardQuestion | null>();
    const entryOf = (id: string) => latestQuestions.current.byId.get(id) ?? read.get(id);
    const wiredCards = () =>
      latestState.current.present.cards.filter(
        (card): card is QuestionCardData => card.kind === "question" && card.wiring.length > 0,
      );
    for (;;) {
      const missing = new Set(
        wiredCards().flatMap((card) =>
          entryOf(card.questionId) === undefined ? [card.questionId] : [],
        ),
      );
      if (missing.size === 0) break;
      await Promise.all(
        [...missing].map(async (id) => {
          const local = latestQuestions.current.local.get(id);
          const entry = await (local
            ? withMetadata(queryClient, local, functions)
            : fetchCardQuestion(queryClient, id, functions)
          ).catch(() => null);
          read.set(id, entry);
        }),
      );
      signal.throwIfAborted();
    }
    return () =>
      wiredCards().flatMap((card) => {
        const entry = entryOf(card.questionId);
        return entry ? [{ entry, wiring: card.wiring }] : [];
      });
  };
  /** The tab a choice was made on, or the one shown when that tab is gone. */
  const tabFor = (chosen: string | null): string | null =>
    latestState.current.present.tabs.some((tab) => tab.id === chosen) ? chosen : latestTab.current;
  /** Moves to a card that arrived, unless the person is typing on the dashboard by now. */
  const showCard = (id: string | undefined) => {
    const at = document.activeElement;
    if (id === undefined || (isTyping(at) && root.current?.contains(at))) return;
    setFocusCard(id);
  };
  /** A question's wires to the filters as the dashboard has them now; says when it could not be read for them. */
  const wiresFor = (
    entry: CardQuestion & { failed?: unknown },
    wired: Parameters<typeof wiringForQuestion>[2],
  ): CardWiring[] => {
    const { parameters } = latestState.current.present;
    if (entry.failed !== undefined && parameters.length > 0) {
      toast({
        title: t("Novi could not wire this question to the filters"),
        description: messageOf(entry.failed),
        tone: "error",
      });
    }
    return wiringForQuestion(entry, parameters, wired);
  };
  /**
   * Puts questions on new cards of a tab, wired to the filters as the cards
   * already wired to them are, in one step of undo. `owned` is a question
   * the dashboard makes with its card.
   */
  const addCards = (
    entries: readonly (CardQuestion & { shown: ShownQuestion; owned?: OwnedQuestion })[],
    chosenTab: string | null,
    wired: Parameters<typeof wiringForQuestion>[2],
  ) => {
    const merge = `add-${newId()}`;
    const destination = tabFor(chosenTab);
    const ids = entries.map((entry) => {
      const id = newId();
      const probe: DraftCard = {
        id,
        tabId: destination,
        x: 0,
        y: 0,
        w: 1,
        h: 1,
        kind: "question",
        questionId: entry.question.id,
        question: entry.shown,
        overrides: {},
        wiring: [],
      };
      dispatch({
        type: "add-card",
        id,
        tabId: destination,
        card: {
          kind: "question",
          questionId: entry.question.id,
          question: entry.shown,
          wiring: wiresFor(entry, wired),
          ...(entry.owned ? { owned: entry.owned } : {}),
        },
        size: DEFAULT_SIZES[cardShape(registry, probe)],
        // A phone adds it last, where a phone shows what was added.
        ...(phone ? { at: "end" as const } : {}),
        merge,
      });
      return id;
    });
    // The first of them takes the focus: the rest follow it in reading order.
    showCard(ids[0]);
  };

  /**
   * Reads what a choice needs to be on a card: its questions with their
   * metadata, all at once, and what the cards wired to the filters show.
   * Then `place` puts it on the dashboard as the dashboard is by then: on
   * the tab it was chosen on, while that tab is there, and wired to the
   * filters there are. Of several questions the ones that can be read are
   * placed, in the order chosen, and the others go on waiting by name.
   */
  const readChoice = async (choice: Choice, signal: AbortSignal): Promise<Reading> => {
    if (choice.kind === "own") return readOwned(choice.returned, choice.tabId, signal);
    const questions = choice.kind === "add" ? choice.questions : [choice.question];
    const answers = await Promise.allSettled(
      questions.map((question) => fetchCardQuestion(queryClient, question.id, functions)),
    );
    signal.throwIfAborted();
    const read = answers.flatMap((answer) =>
      answer.status === "fulfilled"
        ? [{ ...answer.value, shown: shownOf(answer.value.question) }]
        : [],
    );
    const unread = questions.flatMap((question, index) => {
      const answer = answers[index];
      return answer?.status === "rejected" ? [{ question, why: answer.reason as unknown }] : [];
    });
    const wired = read.length > 0 ? await readWired(signal) : () => [];
    return {
      place: () => {
        if (choice.kind === "add") {
          addCards(read, choice.tabId, wired());
          return;
        }
        const [entry] = read;
        const cards = latestState.current.present.cards;
        if (!entry || !cards.some((card) => card.id === choice.cardId)) return;
        dispatch({
          type: "replace-question",
          id: choice.cardId,
          questionId: entry.question.id,
          question: entry.shown,
          wiring: wiresFor(entry, wired()),
        });
        showCard(choice.cardId);
      },
      ...(unread.length > 0
        ? {
            unread: {
              choice:
                choice.kind === "add"
                  ? { ...choice, questions: unread.map(({ question }) => question) }
                  : choice,
              failures: unread.map(({ question, why }) => ({
                name: question.name,
                message: messageOf(why),
              })),
            },
          }
        : {}),
    };
  };

  /**
   * A question of the dashboard's own, back from the question page: a new
   * one goes on a new card; a changed one changes on its cards, which keep
   * the wires that still fit it. Either is saved with the dashboard.
   */
  const readOwned = async (
    returned: ReturnedQuestion,
    chosenTab: string | null,
    signal: AbortSignal,
  ): Promise<Reading> => {
    /** The question at the revision the dashboard has it at, when it has it. */
    const asOwned = (): OwnedQuestion => {
      const before = latestState.current.present.questions.find(
        (question) => question.id === returned.question.id,
      );
      return {
        ...returned.question,
        ...(before?.revision === undefined ? {} : { revision: before.revision }),
      };
    };
    const entry = await withMetadata(
      queryClient,
      draftQuestion(asOwned(), dashboard, returned.resultColumns),
      functions,
    );
    signal.throwIfAborted();
    if (entry.failed !== undefined) throw entry.failed;
    const wired = await readWired(signal);
    return {
      place: () => {
        const owned = asOwned();
        const { cards, parameters, questions } = latestState.current.present;
        const shown: ShownQuestion = {
          available: true,
          name: owned.name,
          description: owned.description,
          queryType: owned.query.type,
          datasourceId: owned.query.datasourceId,
          visualization: owned.visualization,
          resultColumns: returned.resultColumns,
          ownedByDashboard: true,
          canEdit: true,
          // Not saved yet, it runs as its query, which no revision is asked of.
          revision: owned.revision ?? 1,
          audience: dashboard.audience,
        };
        const showing = cards.filter(
          (card): card is QuestionCardData =>
            card.kind === "question" && card.questionId === owned.id,
        );
        if (showing.length === 0 || !questions.some((question) => question.id === owned.id)) {
          addCards([{ ...entry, shown, owned }], chosenTab, wired());
          return;
        }
        const fits = (wire: CardWiring) => {
          const parameter = parameters.find((each) => each.id === wire.parameterId);
          return !parameter || stillFits(entry.question, entry.metadata, parameter, wire.target);
        };
        dispatch({
          type: "change-owned",
          question: returned.question,
          shown,
          wiring: new Map(showing.map((card) => [card.id, card.wiring.filter(fits)])),
        });
        showCard(showing[0]?.id);
      },
    };
  };

  const addContent = (kind: "text" | "heading") => {
    const id = newId();
    dispatch({
      type: "add-card",
      id,
      tabId,
      card: { kind, text: "" },
      size: DEFAULT_SIZES[kind],
      ...(phone ? { at: "end" as const } : {}),
    });
    setFocusCard(id);
  };

  // A session that ends without the person's asking keeps their changes for their next sign-in,
  // which comes back here and restores them as coming back from building a question does.
  // A save on its way or waiting for the person's choice keeps its mark and the revision it was
  // made on, so the choice is asked again after the sign-in, as after a reload.
  useKeepOnEnd(() => {
    const current = latestState.current;
    const waits = latestWaiting.current;
    if (!latest.current.editing || (!creating && waits.length === 0 && !isDirty(current)))
      return false;
    const kept = peekStashedEdit(keep, dashboard.id);
    const saving = kept?.saving;
    return (
      stashEdit(keep, dashboard.id, {
        revision: kept && saving ? kept.revision : current.revision,
        base: current.saved,
        draft: current.present,
        tabId: latestTab.current,
        forSignIn: true,
        confirmed: keptChoices(waits),
        ...(saving ? { saving } : {}),
        ...(current.fromDraft === null ? {} : { fromDraft: current.fromDraft }),
      }) !== null
    );
  });

  // The page is left only once the draft is kept somewhere to come back to.
  const keepForQuestion = (): boolean => {
    if (save.isPending || arrivalWaits || finished) return false;
    const kept = stashEdit(keep, dashboard.id, {
      revision: state.revision,
      base: state.saved,
      draft: state.present,
      tabId,
      confirmed: keptChoices(waiting),
      ...(state.fromDraft === null ? {} : { fromDraft: state.fromDraft }),
    });
    if (!kept || !peekStashedEdit(keep, dashboard.id)) {
      toast({
        title: t(
          "This browser could not keep your changes while you build a question. Save them first.",
        ),
        tone: "error",
      });
      return false;
    }
    return true;
  };
  const newQuestion = () => {
    if (!keepForQuestion()) return;
    void navigate({
      to: "/question/new",
      search: { dashboard: dashboard.id },
      ignoreBlocker: true,
    });
  };
  /** Opens one of the dashboard's own questions on the question page, as this draft has it. */
  const editOwned = (cardId: string) => {
    const present = latestState.current.present;
    const card = present.cards.find((each) => each.id === cardId);
    const owned =
      card?.kind === "question"
        ? present.questions.find((question) => question.id === card.questionId)
        : undefined;
    if (!owned || !mayEditOwned(owned) || !keepForQuestion()) return;
    void navigate({
      to: "/question/new",
      search: {
        ...(owned.query.type === "native" ? { mode: "sql" as const } : {}),
        q: draftAddress(keep, { query: owned.query, visualization: owned.visualization }),
        dashboard: dashboard.id,
        owned: owned.id,
      },
      ignoreBlocker: true,
    });
  };

  // What came with the page leaves the address and the tab's store only after a render has its
  // card, or once the person takes it back: a reload before that brings it back.
  const dropArrival = () => {
    clearReturnedQuestion(keep, dashboard.id);
    if (linkedId === null && builtId === null) return;
    void navigate({
      to: ".",
      search: (previous: DashboardSearch) => {
        const { parameters } = latestState.current.present;
        const without = withPageValue(
          withPageValue(previous, "add", undefined, parameters),
          "built",
          undefined,
          parameters,
        );
        // Keep the tab in the address when a first save takes the draft to its permanent page.
        const tab = latestTab.current;
        return tab ? withPageValue(without, "tab", tab, parameters) : without;
      },
      replace: true,
    });
  };
  const arrivalWaited = useRef(false);
  useEffect(() => {
    if (!arrivalWaits && arrivalWaited.current) dropArrival();
    arrivalWaited.current = arrivalWaits;
  }, [arrivalWaits]);
  // An address that comes to name a question while the page is open is taken as one it opens with
  // is; one that stops naming it ends nothing.
  const marker = builtId ?? linkedId;
  const takenMarker = useRef(arrivalWaits ? marker : null);
  useEffect(() => {
    if (marker === takenMarker.current) return;
    takenMarker.current = marker;
    if (marker === null || arrivalWaits) return;
    const { present } = latestState.current;
    const choices = arriving(present);
    if (choices.length > 0) {
      setEditing(true);
      for (const choice of choices) placing.confirm(choice);
      return;
    }
    dropArrival();
    // Never read as a saved question: it was built here and saved nowhere.
    if (builtId && !present.questions.some((question) => question.id === builtId)) {
      toast({
        title: t("This browser no longer has the question you built. Build it again."),
        tone: "error",
      });
    }
  }, [marker]);
  /** Lets go of everything that waits for its card: it was discarded, or the page is left. */
  const endPlacing = (left = false) => {
    // Leaving, the address is on its way elsewhere.
    if (left) clearReturnedQuestion(keep, dashboard.id);
    else if (arrivalWaits) dropArrival();
    arrivalWaited.current = false;
    placing.end();
  };

  // A save on its way, and one waiting for the person's choice, keeps what was sent in the tab, with
  // the revision it was made on, so a reload brings it back as it was (`stash.ts`).
  const keepSaving = (saving: "sent" | "asked", sent: SentDashboard) =>
    stashEdit(keep, dashboard.id, {
      revision: sent.revision,
      base: latestState.current.saved,
      draft: saving === "sent" ? sent.draft : latestState.current.present,
      tabId: latestTab.current,
      ...(saving === "asked" ? { confirmed: keptChoices(latestWaiting.current) } : {}),
      saving,
      ...(sent.fromDraft === null ? {} : { fromDraft: sent.fromDraft }),
    });
  useShownKept([
    editing ? stashedEditKey(dashboard.id) : null,
    arrivalWaits ? returnedQuestionKey(dashboard.id) : null,
  ]);

  // The first save's answer takes the person to the dashboard's own address. This page stays on
  // screen, and takes edits, until that one shows: whatever is changed here after it was sent is
  // kept for that one, on top of the first revision, through every change until then.
  const handedOver = useRef<{ type: "saved"; dashboard: Dashboard; sent: DashboardDraft } | null>(
    null,
  );
  /** Keeps what is not saved for the dashboard's own page. False when it cannot be read back there. */
  const handOver = (action: NonNullable<typeof handedOver.current>): boolean => {
    const { id } = action.dashboard;
    const waits = latestWaiting.current;
    if (waits.length === 0 && sameDraft(latestState.current.present, action.sent)) {
      clearStashedEdit(keep, id);
      return true;
    }
    const next = editorReducer(latestState.current, action);
    const kept = stashEdit(keep, id, {
      revision: next.revision,
      base: next.saved,
      draft: next.present,
      tabId: latestTab.current,
      confirmed: keptChoices(waits),
      ...(latestPanel.current ? { panel: latestPanel.current } : {}),
      writing: [...writing],
    });
    if (kept && peekStashedEdit(keep, id)) return true;
    clearStashedEdit(keep, id);
    return false;
  };
  useEffect(() => {
    if (handedOver.current) handOver(handedOver.current);
  }, [state.present, placing.waiting, panel]);

  const say = useSayEnded();
  // What was sent is remembered: changes made while the save is on its way are kept, unsaved.
  const save = useSaveMutation({
    target: dashboard.id,
    mutationFn: (sent: SentDashboard) => {
      keepSaving("sent", sent);
      const { creatingIn } = sent.draft;
      if (creatingIn) {
        return call(dashboardRoutes.create, {
          body: {
            ...newDocument(sent.draft),
            collectionId: creatingIn,
            draftId: dashboard.id,
          },
        });
      }
      return call(dashboardRoutes.save, {
        params: { id: dashboard.id },
        body: {
          ...documentOf(sent.draft, sent.revision),
          ...(sent.fromDraft === null ? {} : { draftId: sent.fromDraft }),
        },
      });
    },
    onSuccess: (saved, sent) => {
      clearStashedEdit(keep, dashboard.id);
      queryClient.setQueryData(apiKey(dashboardRoutes.get, { params: { id: saved.id } }), saved);
      // Changes made since, and questions confirmed since that are not on it yet, are not saved.
      const left =
        latestWaiting.current.length > 0 || !sameDraft(latestState.current.present, sent.draft);
      const action = { type: "saved" as const, dashboard: saved, sent: sent.draft };
      if (creating) {
        void invalidateContent(queryClient);
        handedOver.current = action;
        // What cannot be read back there stays on screen, to copy.
        if (!handOver(action)) {
          handedOver.current = null;
          setFinished({ why: "left-behind", id: saved.id });
          return;
        }
        if (!left) toast({ title: t("Saved"), tone: "success" });
        const tab = latestTab.current;
        const { tabs, parameters } = latestState.current.present;
        return navigate({
          to: "/dashboard/$id",
          params: { id: saved.id },
          search: (previous: DashboardSearch) =>
            tab && tab !== tabs[0]?.id ? withPageValue(previous, "tab", tab, parameters) : previous,
          ...ofSameThing(router),
          ignoreBlocker: true,
        });
      }
      dispatch(action);
      setSaveErrors(new Map());
      if (left) return;
      setEditing(false);
      setPanel(null);
      toast({ title: t("Saved"), tone: "success" });
    },
    onLeft: (end, sent) => {
      const { name, creatingIn } = sent.draft;
      const open = (id: string) =>
        void navigate({ to: "/dashboard/$id", params: { id }, search: {} });
      say(
        {
          saved: () =>
            creatingIn ? t("Created “{name}”", { name }) : t("Saved “{name}”", { name }),
          open: (saved) => open(saved.id),
          failed: t("Novi could not save “{name}”", { name }),
          ...(creatingIn ? {} : { back: () => open(dashboard.id) }),
        },
        end,
      );
    },
    onError: (error, sent) => {
      // The agent's draft this save names was saved already, as another dashboard: nothing was
      // saved, and there is nothing of someone else's to merge with.
      if (isNoviError(error) && error.code === "conflict" && error.details?.draftSaved === true) {
        clearStashedEdit(keep, dashboard.id);
        const savedAs = error.details.savedAs;
        const id =
          typeof savedAs === "object" && savedAs !== null && !Array.isArray(savedAs)
            ? savedAs.id
            : undefined;
        setFinished({ why: "saved-elsewhere", id: typeof id === "string" ? id : null });
        toast({
          title: t("Novi could not save the dashboard"),
          description: messageOf(error),
          tone: "error",
          ...(typeof id === "string"
            ? {
                action: {
                  label: t("Open it"),
                  onAction: () =>
                    void navigate({ to: "/dashboard/$id", params: { id }, search: {} }),
                },
              }
            : {}),
        });
        return;
      }
      if (!creating && isNoviError(error) && error.code === "conflict") {
        keepSaving("asked", sent);
        setConflict(true);
        return;
      }
      // Refused for certain, it is on its way no more: a reload has nothing to wait for. One that
      // may have been made is still marked, and a session that ended keeps it for the sign-in.
      if (isRefusal(error) && !(isNoviError(error) && error.code === "unauthenticated")) {
        clearStashedEdit(keep, dashboard.id);
      }
      const now = latestState.current.present;
      const said = refusalsOf(error, sent.draft).filter(({ part }) => {
        // A filter the draft no longer has (one taken off) has no settings to say it in.
        if (part.kind === "filter") return now.parameters.some((each) => each.id === part.id);
        // Only a dashboard being made is asked where it goes.
        return part.kind !== "place" || sent.draft.creatingIn !== undefined;
      });
      const filters = said.flatMap(({ part, message }) =>
        part.kind === "filter" ? [[part.id, message] as const] : [],
      );
      setSaveErrors(new Map(filters));
      if (filters[0]) setPanel({ kind: "filter", id: filters[0][0] });
      setRefused({ sent, refusals: said });
      // Its place may have changed for everyone: the collections offered are read again.
      if (said.some(({ part }) => part.kind === "place")) void invalidateContent(queryClient);
      if (said.length > 0) return;
      toast({
        title: t("Novi could not save the dashboard"),
        description: messageOf(error),
        tone: "error",
      });
    },
  });

  const leave = useLeaving({
    unsaved: editing && dirty,
    sent: save.isSent,
    leaves: otherPage,
  });

  // While the first save makes the dashboard, a step to another place waits: only the name and
  // description would follow it.
  const mayStep = (to: DashboardDraft | undefined) =>
    to !== undefined && (to.creatingIn === creatingIn || !save.isPending);
  const undoes = mayStep(state.past.at(-1));
  const redoes = mayStep(state.future.at(-1));
  const undo = useCallback(() => {
    if (undoes) dispatch({ type: "undo" });
  }, [undoes]);
  const redo = useCallback(() => {
    if (redoes) dispatch({ type: "redo" });
  }, [redoes]);
  useEffect(() => {
    if (!editing || history) return;
    const onKeyDown = (event: KeyboardEvent) => {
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
  }, [editing, history, undo, redo]);

  const latestDashboard = async (): Promise<Dashboard> => {
    const key = apiKey(dashboardRoutes.get, { params: { id: dashboard.id } });
    await queryClient.invalidateQueries({ queryKey: key });
    return queryClient.fetchQuery(apiQuery(dashboardRoutes.get, { params: { id: dashboard.id } }));
  };

  const startEditing = () => {
    void loadEditGrid();
    dispatch({ type: "discard", dashboard });
    setEditing(true);
  };
  const discard = () => {
    endPlacing();
    clearStashedEdit(keep, dashboard.id);
    if (creating) {
      void navigate({ to: "/account", replace: true, ignoreBlocker: true });
      return;
    }
    setFinished(null);
    setRefused(null);
    dispatch({ type: "discard" });
    setEditing(false);
    setPanel(null);
    setSaveErrors(new Map());
  };

  // -- Clicks: a filter wired to the column clicked, and the drills --
  /**
   * The reading of a card's question that the answer shown on it is for:
   * the page's reading of the same revision, or, for a question the draft
   * made or changed, the draft's own. Undefined while the page holds none.
   */
  const readingFor = (card: QuestionCardData, state: CardRunState): CardQuestion | undefined => {
    const entry = cardQuestions.byId.get(card.questionId);
    if (!entry || state.answered !== plannedKeys.get(card.id)) return undefined;
    if (state.revision === null) {
      const route = routeOf(card);
      return route.kind === "draft" && route.card.query !== undefined ? entry : undefined;
    }
    return entry.question.revision === state.revision ? entry : undefined;
  };
  const answerOf = (state: CardRunState): ResultSet | undefined => {
    const snapshot = state.run;
    return snapshot && snapshot.status !== "failed" ? snapshot.result : undefined;
  };
  /** The filters wired to a card, as the dashboard saved them. */
  const wiringOf = (cardId: string) => {
    const saved = savedCards.get(cardId);
    return saved?.kind === "question" ? saved.wiring : [];
  };
  /** Each wired filter with the field its target on the card's question reads, where known. */
  const wiredOf = (wiring: ReturnType<typeof wiringOf>, entry: CardQuestion) =>
    wiring.flatMap((wire) => {
      const parameter = parametersById.get(wire.parameterId);
      if (!parameter) return [];
      const choice = targetsFor(entry.question, entry.metadata, parameter).find(
        (each) => JSON.stringify(each.target) === JSON.stringify(wire.target),
      );
      return [{ parameter, field: choice?.field }];
    });
  /**
   * Whether a click standing for these values on a card does anything: a
   * drill its question offers for the kind of target, asked first as it
   * is cheap, or a filter wired to the card that takes one of the values.
   */
  const takesFor = (cardId: string, values: readonly ClickedValue[]): boolean => {
    const card = draft.cards.find(
      (each): each is QuestionCardData => each.id === cardId && each.kind === "question",
    );
    if (!card) return false;
    const state = runner.snapshot(cardId);
    const entry = readingFor(card, state);
    // Until the reading comes, the menu a click opens waits for it.
    if (!entry) return true;
    const query = entry.question.query;
    const answered = answerOf(state);
    const columns = answered?.columns ?? [];
    if (
      canExplore(entry) &&
      query.type === "structured" &&
      canDrill(query, {
        clicked: values,
        metadata: entry.metadata.provider,
        options: {
          functions: entry.metadata.functions,
          timeZone: answered?.timeZone,
          answer: columns,
        },
      })
    )
      return true;
    const wiring = wiringOf(cardId);
    if (wiring.length === 0) return false;
    return (
      clickFilters(
        values,
        columns,
        wiredOf(wiring, entry),
        () => "",
        () => "",
        answered?.timeZone ?? timeZone,
      ).length > 0
    );
  };
  /** What a click on a card's answer offers, from the answer and the reading it is for. */
  const offersFor = (cardId: string, event: VisualizationClickEvent): Offers => {
    const card = draft.cards.find(
      (each): each is QuestionCardData => each.id === cardId && each.kind === "question",
    );
    const state = runner.snapshot(cardId);
    const entry = card ? readingFor(card, state) : undefined;
    if (!card) return { waiting: true };
    if (!entry) {
      const failed = cardQuestions.failures.get(card.questionId);
      return failed === undefined
        ? { waiting: true }
        : { waiting: false, drills: [], filters: [], failed };
    }
    const answered = answerOf(state);
    const wiring = wiringOf(card.id);
    const filters = clickFilters(
      event.values,
      answered?.columns ?? [],
      wiredOf(wiring, entry),
      (value) => (typeof value === "boolean" ? (value ? t("Yes") : t("No")) : String(value)),
      // A range is written in the zone of the answer it was brushed on.
      (from, to) => rangeWords(from, to, answered?.timeZone ?? timeZone),
      answered?.timeZone ?? timeZone,
    );
    let found: Drill[] = [];
    if (canExplore(entry)) {
      const applied = applyParameters(
        entry.question.query,
        wiring.flatMap((wire): ParameterWiring[] => {
          const parameter = parametersById.get(wire.parameterId);
          return parameter ? [{ parameter, target: wire.target }] : [];
        }),
        runValues,
      );
      if (applied.query.type === "structured" && applied.diagnostics.length === 0) {
        found = drills(applied.query, event.values, entry.metadata.provider, {
          functions: entry.metadata.functions,
          timeZone: answered?.timeZone,
          answer: answered?.columns,
        });
      }
    }
    return { waiting: false, drills: found, filters };
  };
  const onClick = (cardId: string, event: VisualizationClickEvent) => {
    if (!draft.cards.some((each) => each.id === cardId && each.kind === "question")) return;
    // Brushing a time axis sets the date range at once, when what it means is known; until the
    // reading it is built from comes, the menu waits for it, and offers it.
    const offers = offersFor(cardId, event);
    const brushed =
      event.kind === "range" && !offers.waiting
        ? offers.filters.find((each) => each.parameter.type === "date-range")
        : undefined;
    if (brushed) {
      setValue(brushed.parameter, brushed.value);
      return;
    }
    const returnTo = menuReturn(event.cause);
    const opened: MenuState = { cardId, event, run: runner.snapshot(cardId).run, returnTo };
    setMenu(opened);
    // What was clicked stopped standing for the card's rows on screen: its menu goes with it.
    event.ends?.addEventListener("abort", () => setMenu((now) => (now === opened ? null : now)), {
      once: true,
    });
  };
  const menuRun = useCardRun(runner, menu?.cardId ?? null);
  const menuOffers = menu && menuRun === menu.run ? offersFor(menu.cardId, menu.event) : null;
  // The answer clicked was replaced (a run, a refresh): what its menu offered is gone with it.
  useEffect(() => {
    if (menu && menuRun !== menu.run) setMenu(null);
  }, [menu, menuRun]);
  // Waiting for the reading of the revision the answer is for: an older one is read again; a newer
  // one means the dashboard is behind it, and is read again, so the card runs for it.
  // It goes on whenever the reading or the answer's revision changes, not only when the menu opens.
  const waitingFor = menu && menuOffers?.waiting ? menu.cardId : null;
  const waitingCard = draft.cards.find((each) => each.id === waitingFor);
  const readRevision =
    waitingCard?.kind === "question"
      ? cardQuestions.revisions.get(waitingCard.questionId)
      : undefined;
  const answerRevision = waitingFor === null ? null : runner.snapshot(waitingFor).revision;
  useEffect(() => {
    if (waitingFor === null) return;
    const card = latestState.current.present.cards.find((each) => each.id === waitingFor);
    const revision = runner.snapshot(waitingFor).revision;
    if (card?.kind !== "question" || revision === null) return;
    const read = cardQuestions.revisions.get(card.questionId);
    if (read === undefined || read === revision) return;
    if (read > revision) {
      void queryClient.invalidateQueries({
        queryKey: apiKey(dashboardRoutes.get, { params: { id: dashboard.id } }),
      });
      return;
    }
    void queryClient.invalidateQueries({
      queryKey: apiKey(questionRoutes.get, { params: { id: card.questionId } }),
    });
  }, [waitingFor, readRevision, answerRevision]);

  const downloads = useDownloads();
  const onDownload = (cardId: string, format: DownloadFormat) => {
    const card = draft.cards.find(
      (each): each is QuestionCardData => each.id === cardId && each.kind === "question",
    );
    const name = card ? (cardTitle(card) ?? "download") : "download";
    // The card as the dashboard saved it, which a download runs: named by the revisions the page
    // read, so the server refuses it once either has changed.
    const saved = savedCards.get(cardId);
    const question = saved?.kind === "question" && saved.question.available ? saved.question : null;
    if (!question) return;
    // In the order the card's table on screen reads on in, where a person sorted it.
    const answer = answerOf(runner.snapshot(cardId));
    const sort = downloadSortOf(cardViews.current.get(cardId), answer);
    downloads.start(
      answer ?? null,
      routeUrl(runRoutes.downloadCard.path, { id: dashboard.id, cardId }),
      {
        format,
        revision: state.revision,
        questionRevision: question.revision,
        parameters: runValues,
        ...sort,
      },
      name,
    );
  };

  // One reader per card while it reads the same: a card drawn again keeps its table.
  const cardReads = useRef(new Map<string, TableReads>());
  // How a person left each card's table as it reads on, kept through the filters' values and
  // shared by the card and the card opened large.
  const cardViews = useRef(new Map<string, KeptView>());
  const viewOf = (cardId: string): KeptView => {
    const known = cardViews.current.get(cardId);
    if (known !== undefined) return known;
    const made = keptView();
    cardViews.current.set(cardId, made);
    return made;
  };
  // A card's table's Refresh: the dashboard as it is now is read again, and the card run past the
  // cache; an answer for a newer revision of its question reads that too (`otherRevision`).
  const refreshTable = useRef((cardId: string) => {
    void queryClient.invalidateQueries({
      queryKey: apiKey(dashboardRoutes.get, { params: { id: dashboard.id } }),
    });
    runner.refreshCard(cardId);
  });
  /**
   * How a card's table reads on: windows of the card as the dashboard saved
   * it, under the filters' values its answer ran with, at the revisions the
   * page read, so the server refuses them once either has changed. A window
   * refused as the card's run would be takes the card's answer with it.
   * None while editing, where cards run as the draft holds them.
   */
  const onReads = (cardId: string): TableReads | undefined => {
    if (editing) return undefined;
    const saved = savedCards.get(cardId);
    const question = saved?.kind === "question" && saved.question.available ? saved.question : null;
    if (!question) return undefined;
    const made: TableReads = tableReads(
      {
        kind: "card",
        dashboardId: dashboard.id,
        cardId,
        revision: state.revision,
        questionRevision: question.revision,
        parameters: runValues,
      },
      () => refreshTable.current(cardId),
      viewOf(cardId),
      (error) => {
        const refused = failedRun.current(cardId, error);
        // Another reading since is of another answer, which its own windows speak for.
        if (refused && cardReads.current.get(cardId)?.key === made.key) {
          runner.failedRead(cardId, error);
        }
      },
      saved?.kind === "question" ? cardQuestions.answerKeys.get(saved.questionId) : undefined,
    );
    const known = cardReads.current.get(cardId);
    if (known?.key === made.key) return known;
    cardReads.current.set(cardId, made);
    return made;
  };

  /**
   * Removes a card from the draft and says so, with Undo that puts that card
   * back whatever was changed since; for the dashboard's own question, how
   * many questions built on it stop running once the dashboard is saved.
   */
  const removeCard = (cardId: string) => {
    const cards = latestState.current.present.cards;
    const index = cards.findIndex((each) => each.id === cardId);
    const card = cards[index];
    if (!card) return;
    dispatch({ type: "remove-card", id: cardId });
    const name =
      card.kind === "question"
        ? cardTitle(card)
        : card.kind === "text" || card.kind === "heading"
          ? card.text.split("\n")[0]?.trim() || null
          : null;
    const stopping = card.kind === "question" ? stopsRunning(card, dependents) : 0;
    toast({
      title: name ? t("Removed “{name}”", { name }) : t("Removed the card"),
      ...(stopping > 0
        ? {
            description: t(
              "{count} questions built on it will stop running when the dashboard is saved.",
              { count: stopping },
            ),
          }
        : {}),
      action: {
        label: t("Undo"),
        onAction: () => {
          // Saved or discarded since: there is no draft to put it back in.
          if (latest.current.editing) dispatch({ type: "restore-card", card, index });
        },
        until: leaving(),
      },
    });
  };

  // -- A card's answer at the window's size, named in the address so Back closes it --
  const expanding = pageValue(search, "expand", draft.parameters);
  const expandedId = typeof expanding === "string" ? expanding : null;
  // The card this page opened, which Back leaves; one opened from an address is closed in place.
  const expandedHere = useRef<string | null>(null);
  useEffect(() => {
    if (expandedId === null) expandedHere.current = null;
  }, [expandedId]);
  const expandCard = (cardId: string) => {
    expandedHere.current = cardId;
    void navigate({
      to: ".",
      search: (previous: DashboardSearch) =>
        withPageValue(previous, "expand", cardId, draft.parameters),
    });
  };
  const closeExpanded = () => {
    if (expandedId !== null && expandedHere.current === expandedId) {
      expandedHere.current = null;
      router.history.back();
      return;
    }
    void navigate({
      to: ".",
      search: (previous: DashboardSearch) =>
        withPageValue(previous, "expand", undefined, draft.parameters),
      replace: true,
    });
  };
  const expanded = editing
    ? undefined
    : draft.cards.find(
        (each): each is QuestionCardData =>
          each.id === expandedId && each.kind === "question" && each.question.available,
      );
  // A card that cannot be expanded (gone, its question out of the person's sight, or the page being
  // edited) closes, and takes its key out of the address.
  useEffect(() => {
    if (expandedId === null || expanded !== undefined) return;
    expandedHere.current = null;
    void navigate({
      to: ".",
      search: (previous: DashboardSearch) =>
        withPageValue(previous, "expand", undefined, draft.parameters),
      replace: true,
    });
  }, [expandedId, expanded === undefined]);
  // What floats over the expanded answer (the menu a click on it opens) goes inside it.
  const [expandedBox, setExpandedBox] = useState<HTMLElement | null>(null);

  // The page's actions as cards see them: one object, reading the page's latest state.
  const latest = useRef({
    onClick,
    takesFor,
    onDownload,
    onReads,
    editOwned,
    editing,
    removeCard,
    expandCard,
  });
  latest.current = {
    onClick,
    takesFor,
    onDownload,
    onReads,
    editOwned,
    editing,
    removeCard,
    expandCard,
  };
  const actions = useMemo<CardActions>(
    () => ({
      click: (cardId, event) => latest.current.onClick(cardId, event),
      takes: (cardId, values) => latest.current.takesFor(cardId, values),
      download: (cardId, format) => latest.current.onDownload(cardId, format),
      reads: (cardId) => latest.current.onReads(cardId),
      openFilter: (id) => {
        if (latest.current.editing) setPanel({ kind: "filter", id });
        else setOpened((current) => ({ id, nonce: (current?.nonce ?? 0) + 1 }));
      },
      openVisualization: (cardId) => setPanel({ kind: "visualization", cardId }),
      replaceQuestion: (cardId) => setPicker({ mode: "replace", cardId }),
      editQuestion: (cardId) => latest.current.editOwned(cardId),
      remove: (cardId) => latest.current.removeCard(cardId),
      expand: (cardId) => latest.current.expandCard(cardId),
      announce: setAnnouncement,
    }),
    [],
  );
  const offersQuestion = useOffersQuestion();
  const {
    data: listed,
    isError: unlisted,
    isFetching: listing,
    refetch: listAgain,
  } = useQuery(apiQuery(datasourceRoutes.list));
  const mayEdit = useCallback(
    (question: EditedQuestion): MayEdit => {
      // An answer from before stands for nothing while it is asked again, or where that failed:
      // what they may do there can have been taken away since.
      if (listing) return { answer: "asking" };
      if (unlisted) return { answer: "failed", askAgain: () => void listAgain() };
      if (listed === undefined) return { answer: "asking" };
      const source = listed.datasources.find((each) => each.id === question.datasourceId);
      const sql = question.queryType === "native";
      if (sql ? source?.access.canWriteNative : source?.access.canQuery) return { answer: "yes" };
      const why = sql
        ? source
          ? t("Editing this question needs permission to write SQL on {source}.", {
              source: source.name,
            })
          : t("Editing this question needs permission to write SQL on its data source.")
        : source
          ? t("Editing this question needs permission to build questions on {source}.", {
              source: source.name,
            })
          : t("Editing this question needs permission to build questions on its data source.");
      return { answer: "no", why };
    },
    [listed, unlisted, listing, listAgain],
  );
  const mayEditOwned = ({ query }: OwnedQuestion): boolean =>
    mayEdit({ queryType: query.type, datasourceId: query.datasourceId }).answer === "yes";
  const environment = useMemo<DashboardEnvironment>(
    () => ({
      dashboardId: dashboard.id,
      phone,
      runner,
      observe: tracker.observe,
      dispatch,
      actions,
      writing,
      downloads,
      mayEdit,
    }),
    [dashboard.id, phone, runner, tracker, actions, writing, downloads, mayEdit],
  );

  const onPlace = useCallback((id: string, box: Box) => {
    const cards = cardsOn(latestDraft.current, latestTab.current);
    dispatch({ type: "layout", boxes: keyboardPlace(cards, id, box, latestPacked.current) });
  }, []);
  const latestPacked = useRef(state.packed);
  latestPacked.current = state.packed;
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const latestTab = useRef(tabId);
  latestTab.current = tabId;

  // -- Values lists for the filters --
  const sourceFor = (parameter: Parameter) =>
    filterValuesSource(
      dashboard.id,
      parameter,
      runValues,
      editing
        ? {
            saved: lastRead,
            cards: questionCards,
            questions: cardQuestions.byId,
            unsaved,
          }
        : undefined,
    );
  const invalidFilter = useMemo(
    () =>
      editing
        ? draft.parameters.find((parameter) => parameterIssue(parameter) !== undefined)
        : undefined,
    [draft.parameters, editing],
  );
  const invalidDefault = editing && draft.parameters.find((p) => outsideList(p, p.default));

  // -- What is done with the whole dashboard --
  const place = usePlaceActions(dashboard);

  // -- Sharing --
  const reports = useSubscriptionEntries("dashboard", dashboard.id, () => setSubscribing(true));
  const [subscribing, setSubscribing] = useState(false);
  const [sharing, setSharing] = useState(false);
  /** The questions on it, as saved, that people who can open what `readers` can open could not. */
  const leftBehind = useCallback(
    (readers: Dashboard["audience"]): { id: string; name: string }[] => {
      const behind = new Map<string, { id: string; name: string }>();
      for (const card of dashboard.cards) {
        if (card.kind !== "question" || !card.question.available) continue;
        const question = card.question;
        if (question.ownedByDashboard || reaches(question.audience, readers)) continue;
        behind.set(card.questionId, { id: card.questionId, name: question.name });
      }
      return [...behind.values()];
    },
    [dashboard.cards],
  );
  /**
   * Moves the dashboard and the questions given with it, in one request: all of it or nothing.
   * Where it is already, only the questions move.
   */
  const shareTo = async (to: string, along: readonly MovedAlong[]) => {
    await call(dashboardRoutes.move, {
      params: { id: dashboard.id },
      body: {
        revision: dashboard.revision,
        collectionId: to,
        questions: along.map((question) => ({ id: question.id, revision: question.revision })),
      },
    });
    await Promise.all([
      invalidateContent(queryClient),
      queryClient.invalidateQueries({
        queryKey: apiKey(dashboardRoutes.get, { params: { id: dashboard.id } }),
      }),
    ]);
  };
  // What the link in Share can keep: the filters chosen, and the tab where it opens on another.
  const linkKeeps = useMemo(
    () =>
      onScreen(
        draft.parameters,
        values,
        timeZone,
        draft.tabs.find(({ id }, at) => at > 0 && id === tabId),
      ),
    [draft.parameters, values, timeZone, draft.tabs, tabId],
  );
  // Its author is told when its readers would find questions on it they cannot open.
  const unseen =
    dashboard.actions.edit && isShared(dashboard.audience) ? leftBehind(dashboard.audience) : [];

  // -- The page --
  const refreshing = useSyncExternalStore(runner.subscribeBusy, () => runner.refreshing);
  const shared = useSyncExternalStore(runner.subscribeShared, () => runner.sharedFailure);
  const emptyDashboard = draft.cards.length === 0;
  /** The filters with values that filter the card's answer, in words; none when nothing does. */
  const filtered = (card: QuestionCardData) =>
    card.wiring
      .flatMap((wire) => {
        const parameter = filtersNow.find((each) => each.id === wire.parameterId);
        if (!parameter) return [];
        const words = valueWords(parameter, currentValue(parameter, valuesNow), timeZone);
        return words ? [`${parameter.name}: ${words}`] : [];
      })
      .join(" · ");
  /**
   * Whether the answer the card shows is the answer to the card as the
   * dashboard saved it, so a download (which runs the saved card) gives
   * its rows: always while viewing; while editing, when the draft's card
   * decides its answer as the saved one does.
   */
  const savedAsIs = (card: QuestionCardData): boolean => {
    if (!editing) return true;
    const saved = savedCards.get(card.id);
    if (saved?.kind !== "question" || unsaved.has(card.questionId)) return false;
    const asSaved: CardRoute = { kind: "card" };
    return (
      cardKey({ route: asSaved, card, parameters: draft.parameters, values }) ===
      cardKey({ route: asSaved, card: saved, parameters: lastRead.parameters, values: runValues })
    );
  };

  const renderCard = (id: string): ReactNode => {
    const card = shown.find((each) => each.id === id);
    if (!card) return null;
    switch (card.kind) {
      case "question":
        return (
          <QuestionCard
            card={card}
            editing={editing}
            saved={savedAsIs(card)}
            missing={missingFor(card)}
            filtered={filtered(card)}
            planned={plannedKeys.get(card.id) ?? null}
            onPlace={onPlace}
          />
        );
      case "text":
        return <TextCard card={card} editing={editing} onPlace={onPlace} />;
      case "heading":
        return <HeadingCard card={card} editing={editing} onPlace={onPlace} />;
      case "link":
        return <LinkCard card={card} editing={editing} onPlace={onPlace} />;
    }
  };

  const showHistory: MenuEntry = {
    label: t("History"),
    icon: <HistoryIcon aria-hidden />,
    onSelect: () => setHistory(true),
    disabled: save.isPending,
  };
  const addEntries: MenuEntry[] = [
    {
      label: t("Saved question"),
      icon: <Search aria-hidden />,
      onSelect: () => setPicker({ mode: "add" }),
    },
    ...(offersQuestion
      ? [
          {
            label: t("New question"),
            icon: <ChartColumnBig aria-hidden />,
            onSelect: newQuestion,
            disabled: save.isPending || arrivalWaits || !!finished,
          },
        ]
      : []),
    { kind: "separator" },
    { label: t("Text"), icon: <Text aria-hidden />, onSelect: () => addContent("text") },
    { label: t("Heading"), icon: <Heading aria-hidden />, onSelect: () => addContent("heading") },
    { label: t("Link"), icon: <Link2 aria-hidden />, onSelect: () => setLinking(true) },
    ...(draft.description === null
      ? [
          {
            label: t("Description"),
            icon: <TextInitial aria-hidden />,
            onSelect: () => setDescribing(true),
          },
        ]
      : []),
    ...(draft.tabs.length === 0
      ? [
          { kind: "separator" as const },
          {
            label: t("Tab"),
            icon: <Rows3 aria-hidden />,
            onSelect: () => selectTab(addTabTo(draft.tabs, dispatch)),
          },
        ]
      : []),
    { kind: "separator" },
    // What a dashboard not made yet starts with can be chosen again; one there is has a history.
    creatingIn
      ? {
          label: t("Name and collection"),
          icon: <FolderInput aria-hidden />,
          onSelect: () => setStarting(true),
          disabled: save.isPending,
        }
      : showHistory,
  ];

  const actionsBar = editing ? (
    <>
      <IconButton
        label={t("Undo")}
        shortcut={isMac() ? "⌘Z" : "Ctrl Z"}
        icon={<Undo2 />}
        disabled={!undoes}
        onClick={undo}
      />
      <IconButton
        label={t("Redo")}
        shortcut={isMac() ? "⇧⌘Z" : "Ctrl Y"}
        icon={<Redo2 />}
        disabled={!redoes}
        onClick={redo}
      />
      <Menu
        align="end"
        trigger={<Button icon={<Plus aria-hidden />}>{t("Add")}</Button>}
        entries={addEntries}
      />
      <Button variant="quiet" disabled={save.isPending} onClick={discard}>
        {t("Discard")}
      </Button>
      <Button
        variant="primary"
        loading={save.isPending}
        disabled={
          !dirty ||
          !!nameProblem ||
          !!invalidDescription ||
          waiting.length > 0 ||
          connecting.count > 0 ||
          !!invalidFilter ||
          !!invalidDefault ||
          !!finished
        }
        onClick={() => {
          setRefused(null);
          save.mutate({
            draft: state.present,
            revision: state.revision,
            fromDraft: state.fromDraft,
          });
        }}
      >
        {t("Save")}
      </Button>
    </>
  ) : (
    <>
      <IconButton
        label={t("Refresh")}
        icon={<RotateCw />}
        onClick={() => runner.refresh()}
        loading={refreshing}
      />
      <IconButton
        label={fullScreen.on ? t("Leave full screen") : t("Full screen")}
        icon={fullScreen.on ? <Minimize /> : <Maximize />}
        onClick={fullScreen.toggle}
      />
      <Button variant="quiet" icon={<Share2 aria-hidden />} onClick={() => setSharing(true)}>
        {t("Share")}
      </Button>
      <Menu
        align="end"
        trigger={
          <IconButton
            label={
              refreshMinutes === 0
                ? t("More")
                : t("Refreshing every {count} minutes", { count: refreshMinutes })
            }
            icon={refreshMinutes === 0 ? <Ellipsis /> : <Timer />}
            variant={refreshMinutes === 0 ? "quiet" : "secondary"}
          />
        }
        entries={[
          ...reports.subscribe,
          showHistory,
          ...(place.entries.length > 0 ? [{ kind: "separator" as const }, ...place.entries] : []),
          { kind: "separator" },
          { kind: "label", label: t("Refresh automatically") },
          {
            kind: "radio",
            label: t("Refresh automatically"),
            value: String(refreshMinutes),
            onValueChange: (next) =>
              void navigate({
                to: ".",
                search: (previous: DashboardSearch) =>
                  withPageValue(
                    previous,
                    "refresh",
                    next === "0" ? undefined : Number(next),
                    draft.parameters,
                  ),
                replace: true,
              }),
            options: REFRESH_MINUTES.map((minutes) => ({
              value: String(minutes),
              label: minutes === 0 ? t("Off") : t("Every {count} minutes", { count: minutes }),
            })),
          },
          ...reports.setUp,
        ]}
      />
      {dashboard.actions.edit ? (
        <Button
          icon={<Pencil aria-hidden />}
          onClick={startEditing}
          onPointerEnter={() => void loadEditGrid()}
          onFocus={() => void loadEditGrid()}
        >
          {t("Edit")}
        </Button>
      ) : null}
    </>
  );

  const editItems = useMemo<EditGridItem[]>(
    () =>
      shown.map((card) => {
        const shape = cardShape(registry, card);
        return {
          id: card.id,
          x: card.x,
          y: card.y,
          w: card.w,
          h: card.h,
          minW: MIN_SIZES[shape].w,
          minH: MIN_SIZES[shape].h,
        };
      }),
    [shown, registry],
  );
  const viewItems = useMemo<ViewGridItem[]>(
    () =>
      shown.map((card) => ({
        id: card.id,
        x: card.x,
        y: card.y,
        w: card.w,
        h: card.h,
        phoneHeight: phoneHeight(cardShape(registry, card)),
      })),
    [shown, registry],
  );

  const panelFilter =
    panel?.kind === "filter" ? draft.parameters.find((each) => each.id === panel.id) : undefined;
  const panelCard =
    panel?.kind === "visualization"
      ? draft.cards.find(
          (each): each is QuestionCardData => each.id === panel.cardId && each.kind === "question",
        )
      : undefined;

  let grid: ReactNode;
  if (emptyDashboard && !editing) {
    grid = (
      <EmptyState
        size="page"
        align="center"
        title={t("Nothing here yet.")}
        headingLevel={2}
        action={
          dashboard.actions.edit ? (
            <Button
              variant="primary"
              icon={<Plus aria-hidden />}
              onClick={() => {
                startEditing();
                setPicker({ mode: "add" });
              }}
              onPointerEnter={() => void loadEditGrid()}
              onFocus={() => void loadEditGrid()}
            >
              {t("Add a question")}
            </Button>
          ) : undefined
        }
      />
    );
  } else if (editing && shown.length === 0) {
    grid = (
      <div className="dash-empty-edit">
        <Button icon={<Plus aria-hidden />} onClick={() => setPicker({ mode: "add" })}>
          {t("Add a question")}
        </Button>
      </div>
    );
  } else if (editing && phone) {
    // A phone edits the layout it shows: cards in one column, moved a step from their menus.
    grid = <ViewGrid items={viewItems} renderItem={renderCard} />;
  } else if (editing) {
    grid = (
      <Suspense fallback={<ViewGrid items={viewItems} renderItem={renderCard} />}>
        {shown.length === 0 ? null : (
          <EditGrid
            items={editItems}
            renderItem={renderCard}
            packed={state.packed}
            onLayout={(boxes) => dispatch({ type: "layout", boxes })}
          />
        )}
      </Suspense>
    );
  } else {
    grid = <ViewGrid items={viewItems} renderItem={renderCard} />;
  }

  return (
    <Page title={draft.name} crumbs={trail} width="full" unread={unread} sayIn={saidIn}>
      <DashboardContext.Provider value={environment}>
        <CardOrderContext.Provider value={cardOrder}>
          <div
            ref={root}
            className="dash"
            data-editing={editing ? "" : undefined}
            data-full-screen={fullScreen.on ? "" : undefined}
          >
            {fullScreen.on ? <div ref={setSaidIn} className="dash__said" /> : null}
            <header ref={setHeader} className="dash__header">
              {editing ? (
                <input
                  className="dash__name dash__name--field"
                  aria-label={t("Name")}
                  value={draft.name}
                  aria-invalid={nameError ? true : undefined}
                  aria-describedby={nameError ? nameErrorId : undefined}
                  onFocus={() => {
                    nameAtFocus.current = draft.name;
                  }}
                  // The router scrolls what a page draws to where the page before it had what
                  // stood there. After a first save that is this field's end, and with no one
                  // typing in it, the ellipsis there shows nothing of a long name.
                  onScroll={({ currentTarget: field }) => {
                    if (field !== document.activeElement) field.scrollLeft = 0;
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    event.stopPropagation();
                    dispatch({ type: "rename", name: nameAtFocus.current, merge: "typing" });
                    event.currentTarget.blur();
                  }}
                  onChange={(event) =>
                    dispatch({ type: "rename", name: event.target.value, merge: "typing" })
                  }
                />
              ) : (
                <h1 className="dash__name">{draft.name}</h1>
              )}
              <div className="dash__actions">{actionsBar}</div>
            </header>
            {nameError ? (
              <Notice role="alert" tone="danger">
                <span id={nameErrorId}>{nameError}</span>
              </Notice>
            ) : null}
            {editing ? (
              <DescriptionField
                description={draft.description}
                onChange={(description) =>
                  dispatch({ type: "describe", description, merge: "typing" })
                }
                open={describing}
                onOpenChange={setDescribing}
                error={descriptionError}
              />
            ) : draft.description === null ? null : (
              <p className="dash__description">{draft.description}</p>
            )}
            <PlacingNotices
              waiting={waiting}
              connecting={connecting}
              onRetry={placing.retry}
              onTakeBack={placing.takeBack}
            />
            {finished ? (
              <Notice
                role="alert"
                tone="danger"
                action={
                  finished.id ? (
                    <ButtonLink
                      size="compact"
                      to="/dashboard/$id"
                      params={{ id: finished.id }}
                      search={{}}
                      target="_blank"
                      rel="noopener"
                    >
                      {t("Open saved dashboard")}
                    </ButtonLink>
                  ) : null
                }
              >
                {finished.why === "left-behind"
                  ? t(
                      "The dashboard was saved, without what you changed since. Copy those changes before leaving this page.",
                    )
                  : t("This draft was saved already. Copy your changes before leaving this page.")}
              </Notice>
            ) : null}
            <RefusedNotice
              refusals={refusals}
              draft={draft}
              onStart={() => setStarting(true)}
              editable={mayEditOwned}
              onEditQuestion={editOwned}
              onShowTab={selectTab}
              onShowCard={(card) => {
                if (card.tabId) selectTab(card.tabId);
                setFocusCard(card.id);
              }}
            />
            <MisfitNotices parameters={draft.parameters} values={values} onChange={setValue} />
            {invalidFilter && panelFilter?.id !== invalidFilter.id ? (
              <Notice role="alert" tone="danger">
                {parameterIssue(invalidFilter)?.message}
              </Notice>
            ) : null}
            {invalidDefault && panelFilter?.id !== invalidDefault.id ? (
              <Notice role="alert" tone="danger">
                {t("The default for {name} is not in the list. Choose another value or clear it.", {
                  name: invalidDefault.name,
                })}
              </Notice>
            ) : null}
            {history ? (
              <History
                target={{ kind: "dashboard", id: dashboard.id }}
                dirty={editing && dirty}
                close={() => setHistory(false)}
                preview={(version, check) =>
                  version.kind === "dashboard" ? (
                    <PastDashboard id={dashboard.id} version={version} check={check} />
                  ) : null
                }
                save={async (body, signal) => {
                  const saved = await call(
                    dashboardRoutes.restoreVersion,
                    { params: { id: dashboard.id }, body },
                    { signal },
                  );
                  if (signal.aborted) return;
                  endPlacing();
                  clearStashedEdit(keep, dashboard.id);
                  queryClient.setQueryData(
                    apiKey(dashboardRoutes.get, { params: { id: saved.id } }),
                    saved,
                  );
                  dispatch({ type: "discard", dashboard: saved });
                  setEditing(false);
                  setPanel(null);
                  setSaveErrors(new Map());
                  void invalidateContent(queryClient);
                }}
              />
            ) : null}
            {dashboard.archived ? <TrashNotice dashboard={dashboard} /> : null}
            {!editing && unseen.length > 0 ? (
              <Notice
                role="note"
                action={
                  <Button size="compact" onClick={() => setSharing(true)}>
                    {t("Share")}
                  </Button>
                }
              >
                {t("People who open it cannot see {count} of its questions.", {
                  count: unseen.length,
                })}
              </Notice>
            ) : null}
            <FilterBar
              parameters={draft.parameters}
              timeZone={timeZone}
              values={values}
              onChange={setValue}
              onReset={resetFilters}
              sourceFor={sourceFor}
              opened={opened}
              editing={editing}
              onEdit={(id) => setPanel({ kind: "filter", id })}
              add={
                editing ? (
                  <AddFilter
                    cards={questionCards}
                    questions={cardQuestions}
                    parameters={draft.parameters}
                    dispatch={dispatch}
                    onAdded={(id) => setPanel({ kind: "filter", id })}
                  />
                ) : undefined
              }
              errors={saveErrors}
            />
            <DashboardTabs
              tabs={draft.tabs}
              current={tabId}
              onSelect={selectTab}
              editing={editing}
              dispatch={dispatch}
              cardCount={(id) => draft.cards.filter((card) => card.tabId === id).length}
            />
            {shared ? (
              <Notice
                tone="danger"
                role="alert"
                action={
                  <Button size="compact" onClick={() => runner.retryFailed()}>
                    {t("Retry")}
                  </Button>
                }
              >
                {errorMessage(shared.error)}
              </Notice>
            ) : null}
            <div className="dash__grid" role={draft.tabs.length > 0 ? "tabpanel" : undefined}>
              {grid}
            </div>
            <div className="visually-hidden" role="status" aria-live="polite">
              {announcement}
            </div>
          </div>
          {panelFilter ? (
            <FilterSettings
              parameter={panelFilter}
              leftList={draft.setAside?.[panelFilter.id]?.list}
              timeZone={timeZone}
              parameters={draft.parameters}
              saved={savedIds.has(panelFilter.id)}
              cards={questionCards}
              questions={cardQuestions}
              error={saveErrors.get(panelFilter.id)}
              source={sourceFor(panelFilter)}
              dispatch={dispatch}
              onClose={() => setPanel(null)}
            />
          ) : null}
          {panelCard ? (
            <VisualizationDrawer
              card={panelCard}
              runner={runner}
              dispatch={dispatch}
              onClose={() => setPanel(null)}
            />
          ) : null}
          {place.dialog}
        </CardOrderContext.Provider>
      </DashboardContext.Provider>

      <QuestionPicker
        open={picker !== null}
        onOpenChange={(open) => (open ? undefined : setPicker(null))}
        title={picker?.mode === "replace" ? t("Replace question") : t("Add a question")}
        exclude={
          picker?.mode === "replace"
            ? draft.cards.find(
                (card): card is QuestionCardData =>
                  card.id === picker.cardId && card.kind === "question",
              )?.questionId
            : undefined
        }
        choice={
          picker?.mode === "replace"
            ? {
                one: ({ id, name }) => {
                  setPicker(null);
                  placing.confirm({
                    kind: "replace",
                    question: { id, name },
                    cardId: picker.cardId,
                  });
                },
              }
            : {
                several: (items) => {
                  setPicker(null);
                  placing.confirm({
                    kind: "add",
                    questions: items.map(({ id, name }) => ({ id, name })),
                    tabId,
                  });
                },
              }
        }
      />
      {creatingIn ? (
        <NewDashboardDialog
          open={starting}
          onOpenChange={setStarting}
          words={{ title: t("Name and collection"), confirm: t("Apply") }}
          collectionId={creatingIn}
          initial={{ name: draft.name, description: draft.description }}
          refused={{
            name: nameError,
            description: descriptionError,
            collectionId: refusals.find((each) => each.part.kind === "place")?.message,
          }}
          onStart={({ name, description, collectionId }) => {
            setStarting(false);
            dispatch({ type: "describe", name, description, creatingIn: collectionId });
          }}
        />
      ) : null}
      {linking ? (
        <LinkDialog
          open
          onOpenChange={setLinking}
          initial={{ url: "", title: "" }}
          onSave={(link) => {
            const id = newId();
            dispatch({
              type: "add-card",
              id,
              tabId,
              card: { kind: "link", url: link.url, ...(link.title ? { title: link.title } : {}) },
              size: DEFAULT_SIZES.link,
              ...(phone ? { at: "end" as const } : {}),
            });
            setFocusCard(id);
          }}
        />
      ) : null}
      {expanded ? (
        <DashboardContext.Provider value={environment}>
          <ExpandedCard
            card={expanded}
            saved={savedAsIs(expanded)}
            filtered={filtered(expanded)}
            planned={plannedKeys.get(expanded.id) ?? null}
            onClose={closeExpanded}
            onContainer={setExpandedBox}
          />
        </DashboardContext.Provider>
      ) : null}
      <FloatingContainer element={expanded ? expandedBox : null}>
        <DrillMenu
          drills={menuOffers ? (menuOffers.waiting ? [] : menuOffers.drills) : null}
          waiting={menuOffers?.waiting === true}
          failure={
            menuOffers && !menuOffers.waiting && menuOffers.failed !== undefined
              ? {
                  message: messageOf(menuOffers.failed),
                  onRetry: () => {
                    const card = draft.cards.find((each) => each.id === menu?.cardId);
                    if (card?.kind === "question") cardQuestions.retry(card.questionId);
                  },
                }
              : undefined
          }
          actions={
            menuOffers && !menuOffers.waiting
              ? menuOffers.filters.map((filter) => ({
                  label: t("Filter this dashboard by {filter}", { filter: filter.label }),
                  onSelect: () => {
                    setMenu(null);
                    setValue(filter.parameter, filter.value);
                  },
                }))
              : undefined
          }
          anchor={menuOffers ? (menu?.event.anchor ?? null) : null}
          leaves
          returnTo={menu?.returnTo ?? null}
          onClose={() => setMenu(null)}
          onDrill={(query) => {
            setMenu(null);
            void navigate({
              to: "/question/new",
              search: { q: draftAddress(keep, questionDraft(query)) },
            });
          }}
        />
      </FloatingContainer>
      {subscribing ? (
        <Subscribe
          item={{ kind: "dashboard", id: dashboard.id }}
          tabId={tabId}
          parameters={draft.parameters}
          values={values}
          close={() => setSubscribing(false)}
        />
      ) : null}
      <ShareDialog
        open={sharing}
        onOpenChange={setSharing}
        kind="dashboard"
        id={dashboard.id}
        name={dashboard.name}
        collectionId={dashboard.collectionId}
        shown={linkKeeps}
        canMove={dashboard.actions.move}
        move={shareTo}
      />
      <ConflictDialog
        open={conflict}
        title={t("Someone else saved this dashboard")}
        onClose={() => {
          setConflict(false);
          // Chosen, or put aside: nothing waits for the person's choice now.
          clearStashedEdit(keep, dashboard.id);
        }}
        onKeepMine={async () => {
          const latestRead = await latestDashboard();
          dispatch({ type: "rebase", dashboard: latestRead });
        }}
        onTakeTheirs={async () => {
          const latestRead = await latestDashboard();
          endPlacing();
          dispatch({ type: "discard", dashboard: latestRead });
          setEditing(false);
          setPanel(null);
        }}
      />
      <LeaveDialog
        {...leave}
        lost={t("Your changes to “{name}” will be lost.", { name: draft.name })}
        onLeave={() => {
          save.end();
          endPlacing(true);
          // Changes brought here that what waited held in the tab: they are left too.
          if (!released.current) clearStashedEdit(keep, dashboard.id);
        }}
      />
    </Page>
  );
}

/**
 * What a save was refused for, where it is not a field on screen: what was
 * refused, named, why, and the way to it.
 */
function RefusedNotice({
  refusals,
  draft,
  onStart,
  editable,
  onEditQuestion,
  onShowTab,
  onShowCard,
}: {
  refusals: readonly Refusal[];
  draft: DashboardDraft;
  onStart: () => void;
  /** Whether the person can open one of the dashboard's own questions to change it. */
  editable: (question: OwnedQuestion) => boolean;
  onEditQuestion: (cardId: string) => void;
  onShowTab: (id: string) => void;
  onShowCard: (card: DraftCard) => void;
}) {
  // A name, a description and a filter's setting are said at their own fields.
  const refusal = refusals.find(
    ({ part }) => part.kind !== "name" && part.kind !== "description" && part.kind !== "filter",
  );
  if (!refusal) return null;
  const { part, message } = refusal;
  const found = (): { name: string | null; label: string; go: () => void } | null => {
    switch (part.kind) {
      case "tab": {
        const tab = draft.tabs.find((each) => each.id === part.id);
        return tab ? { name: tab.name, label: t("Show it"), go: () => onShowTab(tab.id) } : null;
      }
      case "card": {
        const card = draft.cards.find((each) => each.id === part.id);
        if (!card) return null;
        const name = card.kind === "question" ? cardTitle(card) : null;
        return { name, label: t("Show it"), go: () => onShowCard(card) };
      }
      case "question": {
        const question = draft.questions.find((each) => each.id === part.id);
        const card = draft.cards.find(
          (each) => each.kind === "question" && each.questionId === part.id,
        );
        if (!question || !card) return null;
        return editable(question)
          ? { name: question.name, label: t("Edit question"), go: () => onEditQuestion(card.id) }
          : { name: question.name, label: t("Show it"), go: () => onShowCard(card) };
      }
      default:
        return { name: null, label: t("Name and collection"), go: onStart };
    }
  };
  const to = found();
  if (!to) return null;
  return (
    <Notice
      role="alert"
      tone="danger"
      title={
        to.name === null
          ? t("Novi could not save the dashboard")
          : t("Novi could not save “{name}”", { name: to.name })
      }
      action={
        <Button size="compact" onClick={to.go}>
          {to.label}
        </Button>
      }
    >
      {message}
    </Notice>
  );
}

/**
 * What waits for its card, in a line: questions still being read, and each
 * choice that could not be, named, with a way to read it again and a way
 * to go on without it.
 */
function PlacingNotices({
  waiting,
  connecting,
  onRetry,
  onTakeBack,
}: {
  waiting: readonly Waiting[];
  /** The questions being read for a filter to be wired to. */
  connecting: ReturnType<typeof useAwaitedWires>;
  onRetry: (id: string) => void;
  onTakeBack: (id: string) => void;
}) {
  const reading = waiting.filter((each) => each.failures === null);
  return (
    <>
      {waiting.map(({ id, failures }) => {
        if (failures === null) return null;
        const names = failures.flatMap(({ name }) => (name === null ? [] : [name]));
        return (
          <Notice
            key={id}
            role="alert"
            tone="danger"
            title={
              names.length > 0
                ? t("Novi could not add {name}", {
                    name: new Intl.ListFormat(locale(), { type: "conjunction" }).format(names),
                  })
                : t("Novi could not add the question")
            }
            action={
              <>
                <Button size="compact" variant="quiet" onClick={() => onTakeBack(id)}>
                  {t("Leave it out")}
                </Button>
                <Button size="compact" onClick={() => onRetry(id)}>
                  {t("Retry")}
                </Button>
              </>
            }
          >
            {[...new Set(failures.map(({ message }) => message))].join(" ")}
          </Notice>
        );
      })}
      {reading.length > 0 ? (
        <Notice role="status">
          {t("Adding {count} questions. You can save when they are on the dashboard.", {
            count: questionsIn(reading),
          })}
        </Notice>
      ) : null}
      {connecting.count > 0 ? (
        <Notice
          role="status"
          action={
            <Button size="compact" onClick={connecting.stop}>
              {t("Don't wait")}
            </Button>
          }
        >
          {t("Connecting {count} questions to the filters. You can save when they are read.", {
            count: connecting.count,
          })}
        </Notice>
      ) : null}
    </>
  );
}

/** Whether the runner has finished its first stream, or had nothing to run for a few seconds. */
function useSettled(runner: DashboardRunner): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (settled) return;
    let started = runner.busy;
    const timer = window.setTimeout(() => setSettled(true), 4000);
    const stop = runner.subscribeBusy(() => {
      if (runner.busy) started = true;
      else if (started) setSettled(true);
    });
    return () => {
      stop();
      window.clearTimeout(timer);
    };
  }, [runner, settled]);
  return settled;
}

/** Auto-refresh: every `minutes`, while the tab is shown and nothing is running; never two at once. */
function useAutoRefresh(runner: DashboardRunner, minutes: number) {
  useEffect(() => {
    if (minutes === 0) return;
    const period = minutes * 60_000;
    let last = Date.now();
    const tick = () => {
      if (document.hidden || runner.busy) return;
      if (Date.now() - last < period) return;
      last = Date.now();
      runner.refresh();
    };
    const timer = window.setInterval(tick, Math.min(period, 15_000));
    const onVisible = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [runner, minutes]);
}

/** The dashboard shown full screen, and back. */
function useFullScreen(root: RefObject<HTMLDivElement | null>) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const change = () =>
      setOn(document.fullscreenElement !== null && document.fullscreenElement === root.current);
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, [root]);
  const toggle = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void root.current?.requestFullscreen?.().catch(() => {});
  };
  return { on, toggle };
}

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/** The things a merge replaced, in a few words: “Orders”, the filter “Status”, and the name. */
function replacedWords(things: readonly ReplacedThing[]): string {
  const words = things.map((thing): string => {
    switch (thing.kind) {
      case "card":
        return thing.label === null ? t("a card") : t("“{name}”", { name: thing.label });
      case "filter":
        return t("the filter “{name}”", { name: thing.label ?? "" });
      case "tab":
        return t("the tab “{name}”", { name: thing.label ?? "" });
      case "name":
        return t("the name");
      case "description":
        return t("the description");
      default:
        return thing.of === "tabs" ? t("the order of the tabs") : t("the order of the filters");
    }
  });
  return new Intl.ListFormat(locale(), { type: "conjunction" }).format(words);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : t("Something went wrong. Try again.");
}

/**
 * The zone the dashboard's answers are in: that of the first card, in
 * reading order, with an answer; undefined before any has come.
 */
function useAnswerZone(
  runner: DashboardRunner,
  cards: readonly { id: string }[],
): string | undefined {
  const ids = cards.map((card) => card.id).join(",");
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = ids.split(",").map((id) => runner.subscribe(id, listener));
      return () => {
        for (const stop of stops) stop();
      };
    },
    [runner, ids],
  );
  return useSyncExternalStore(subscribe, () => {
    for (const id of ids.split(",")) {
      const run = runner.snapshot(id).run;
      const zone = run && run.status !== "failed" ? run.result?.timeZone : undefined;
      if (zone) return zone;
    }
    return undefined;
  });
}

/** The answer a card shows, followed as it changes; null for no card. */
function useCardRun(runner: DashboardRunner, cardId: string | null): CardRunState["run"] {
  const subscribe = useCallback(
    (listener: () => void) => (cardId === null ? () => {} : runner.subscribe(cardId, listener)),
    [runner, cardId],
  );
  return useSyncExternalStore(subscribe, () =>
    cardId === null ? null : runner.snapshot(cardId).run,
  );
}

/**
 * Keeps the height of a bar that stays in view (`bar`, while there is one)
 * in `--dash-bar-height` on `root`, so what is focused or scrolled to below
 * it comes to rest below it, not under it.
 */
function useBarHeight(bar: HTMLElement | null, root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const holder = root.current;
    if (!bar || !holder) return;
    const measure = () => holder.style.setProperty("--dash-bar-height", `${bar.offsetHeight}px`);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(bar);
    return () => {
      observer?.disconnect();
      holder.style.removeProperty("--dash-bar-height");
    };
  }, [bar, root]);
}
