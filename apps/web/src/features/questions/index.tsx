import "./questions.css";
import { type OwnedQuestion, QUERY_VERSION, questionRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { ChartColumnBig } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { apiQuery, keptRead, useMe } from "../../api/index.ts";
import { useKeptWork, useUnkeptWork } from "../../app/keep.ts";
import { LostPage } from "../../app/shell/LostPage.tsx";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Loading,
  PageHeader,
  Skeleton,
  SkeletonText,
} from "../../ui/index.ts";
import { holdStashedEdit, stashedEditKey, stashedQuestion } from "../dashboards/stash.ts";
import { DataPicker } from "./DataPicker.tsx";
import {
  type DraftRead,
  draftOf,
  type QuestionDraft,
  readDraftAddress,
  savedDraft,
} from "./draft.ts";
import { useDatasources } from "./metadata.ts";
import { keepOpened, type Opening, openedAt, readPlace, useOpening, usePlace } from "./opening.ts";
import { QuestionEditor, UnkeptLine } from "./QuestionEditor.tsx";
import { useSqlSources } from "./sql/source.ts";
import { firstLanguageOf, inLanguage } from "./sql/syntax.ts";
import { builtFor } from "./start.ts";

/**
 * The question pages: a new question (`/question/new`), which first asks
 * what data, and a saved one (`/question/:id`). Loaded when their route is
 * first opened, not with the app.
 */

const newRoute = getRouteApi("/app/question/new");

/** What a question started over is for (`builtFor`); nothing for one of its own. */
type BuiltFor = Partial<ReturnType<typeof builtFor>>;

/**
 * The draft an address's `q` names, as the page shows it. Until a draft is
 * being edited, the page follows the address: a draft this tab does not
 * keep, or cannot read, says so, and its way on works. Once one is being
 * edited, the editor owns the address, and an address that names nothing
 * readable never takes that draft away. A draft that is not this
 * session's is not opened, and its key is taken out of the address,
 * saying nothing of it.
 *
 * A new question on a table opens once the table and the settings are
 * read (`useOpening`). From then on its place in the history names the
 * question it opened as, for as long as the app stays loaded: going back to
 * it finds the same one, whatever sync or the settings say since, and
 * another question started from the same table is another (`usePlace`).
 */
function useAddressedDraft(q: string | undefined): {
  /** What names the address on this page. */
  place: string | undefined;
  read: DraftRead | undefined;
  /** The draft being edited, kept while the address names nothing readable. */
  editing: QuestionDraft | undefined;
  /** How far a new question on a table has opened, while `read` is its start. */
  opening: Opening;
  /** What a place names. */
  readAddress: (place: string) => DraftRead;
} {
  const keep = useKeptWork();
  const navigate = useNavigate();
  const place = usePlace(keep, q);
  const asked = useMemo(() => (q === undefined ? undefined : readDraftAddress(keep, q)), [keep, q]);
  // Once it has opened, a start is what it opened as, and is not read again.
  const before = place === undefined ? undefined : openedAt(keep, place);
  const opening = useOpening(
    asked?.kind === "start" && before === undefined ? asked.start : undefined,
    place,
  );
  if (place !== undefined && opening.draft) keepOpened(keep, place, opening.draft);
  const started = before ?? opening.draft;
  const readAddress = useCallback((named: string) => readPlace(keep, named), [keep]);
  const read: DraftRead | undefined = started ? { kind: "draft", draft: started } : asked;
  const last = useRef<QuestionDraft | undefined>(undefined);
  if (read?.kind === "draft") last.current = read.draft;
  else if (read === undefined) last.current = undefined;
  const foreign = read?.kind === "foreign" && last.current === undefined;
  useEffect(() => {
    if (!foreign) return;
    void navigate({
      to: ".",
      search: (previous: Record<string, unknown>) => ({ ...previous, q: undefined }),
      replace: true,
    });
  }, [foreign, navigate]);
  return { place, read, editing: last.current, opening, readAddress };
}

/** A new question on a table, until what it opens on is known; or why it cannot be. */
function OpeningTable({ opening }: { opening: Opening }) {
  // Read meanwhile: the editor that follows needs them first.
  useDatasources();
  return (
    <Page title={t("New question")} width="full">
      {opening.error ? (
        <ErrorState
          title={t("Novi could not open this table")}
          error={opening.error}
          onRetry={opening.retry}
          headingLevel={1}
        />
      ) : (
        <Loading label={t("Opening the table")}>
          <QuestionSkeleton />
        </Loading>
      )}
    </Page>
  );
}

function QuestionSkeleton() {
  return (
    <div className="question-page">
      <Skeleton width={320} height={28} />
      <Skeleton width="60%" height={34} />
      <SkeletonText lines={4} />
    </div>
  );
}

/** `/question/new`: what data, then the question; or the draft the address names. */
export function NewQuestionPage() {
  const search = newRoute.useSearch();
  const { q, mode, dashboard, owned, collection } = search;
  const { place, read, editing, opening, readAddress } = useAddressedDraft(q);
  const keep = useKeptWork();
  // The dashboard's draft, kept while a question is built for it: while it is held in memory
  // alone, choosing the data says so too, and asks before the tab unloads.
  const unkept = useUnkeptWork([
    dashboard && editing === undefined ? stashedEditKey(dashboard) : null,
  ]);
  // It waits as long as this page is open, however long the question takes.
  useEffect(() => (dashboard ? holdStashedEdit(keep, dashboard) : undefined), [keep, dashboard]);
  // The dashboard's own question being changed, as the dashboard's kept changes have it.
  const ownedQuestion = useMemo(
    () => (dashboard && owned ? stashedQuestion(keep, dashboard, owned) : null),
    [keep, dashboard, owned],
  );
  if (read?.kind === "start") return <OpeningTable opening={opening} />;
  // SQL is one editor from its first keystroke on, before and after the address names its draft.
  if (mode === "sql" && (editing === undefined || editing.query.type === "native")) {
    if (editing === undefined && read?.kind === "missing") {
      return <MissingDraft over={builtFor(search)} />;
    }
    if (editing === undefined && read?.kind === "broken") {
      return <BrokenLink message={read.error} over={builtFor(search)} />;
    }
    return (
      <NewSqlQuery
        forDashboard={dashboard}
        startedIn={collection}
        editing={editing}
        owned={ownedQuestion ?? undefined}
        place={place}
        readAddress={readAddress}
      />
    );
  }
  if (editing === undefined) {
    if (read?.kind === "missing") return <MissingDraft over={builtFor(search)} />;
    if (read?.kind === "broken") {
      return <BrokenLink message={read.error} over={builtFor(search)} />;
    }
    return (
      <Page title={t("New question")}>
        <PageHeader title={t("New question")} actions={unkept ? <UnkeptLine /> : undefined} />
        <DataPicker forDashboard={dashboard} owned={owned} startedIn={collection} />
      </Page>
    );
  }
  // A drill or another table opens a new editor; back and forward within one change its draft.
  // SQL keeps its editor when its data source changes.
  return (
    <QuestionEditor
      key={editing.query.type === "native" ? "native" : editing.query.datasourceId}
      initial={editing}
      question={null}
      forDashboard={dashboard}
      startedIn={collection}
      owned={ownedQuestion ?? undefined}
      place={place}
      readAddress={readAddress}
    />
  );
}

const savedRoute = getRouteApi("/app/question/$id");

/** `/question/:id`: a saved question with its answer, and the unsaved changes the address names. */
export function SavedQuestionPage() {
  const { id } = savedRoute.useParams();
  const { q } = savedRoute.useSearch();
  const { place, read, editing, opening, readAddress } = useAddressedDraft(q);
  const question = useQuery(apiQuery(questionRoutes.get, { params: { id } }));
  // The question whose editor is open: from then on, the address is the editor's.
  const opened = useRef<string | null>(null);

  const kept = keptRead(question);
  if (kept.state === "pending") {
    return (
      <Page title={t("Question")} width="full">
        <Loading label={t("Loading the question")}>
          <QuestionSkeleton />
        </Loading>
      </Page>
    );
  }
  if (kept.state === "lost") {
    return (
      <Page title={t("Question")} width="full">
        <LostPage
          lost={kept}
          what={t("this question")}
          missing={t("This question is not available")}
          failed={t("Novi could not load this question")}
        />
      </Page>
    );
  }
  if (read?.kind === "start") return <OpeningTable opening={opening} />;
  const data = kept.data;
  const asSaved = savedDraft(data);
  if (opened.current !== data.id) {
    if (read?.kind === "missing") return <MissingDraft question={data.id} />;
    if (read?.kind === "broken") return <BrokenLink message={read.error} />;
  }
  opened.current = data.id;
  // A draft from an address that says no revision is taken as started from the first one: saving
  // it then meets the conflict of anything saved since, never writing over it.
  const initial = editing ? { ...editing, revision: editing.revision ?? 1 } : asSaved;
  return (
    <QuestionEditor
      key={data.id}
      initial={initial}
      question={data}
      unread={kept.unread}
      place={place}
      readAddress={readAddress}
    />
  );
}

/**
 * The address names an unsaved question of this session's that this tab
 * does not keep: said in a line, with a way on. From a saved question's
 * address, the way on is the question as saved; from a new one's, to start
 * over for what it was for (`over`).
 */
function MissingDraft({ question, over = {} }: { question?: string; over?: BuiltFor }) {
  return (
    <Page title={t("Question")}>
      <EmptyState
        title={t("This unsaved question is not here.")}
        headingLevel={1}
        action={
          question ? (
            <ButtonLink
              to="/question/$id"
              params={{ id: question }}
              search={{}}
              variant="primary"
              icon={<ChartColumnBig aria-hidden />}
            >
              {t("Open the question as saved")}
            </ButtonLink>
          ) : (
            <ButtonLink
              to="/question/new"
              search={over}
              variant="primary"
              icon={<ChartColumnBig aria-hidden />}
            >
              {t("Start a new question")}
            </ButtonLink>
          )
        }
      />
    </Page>
  );
}

function BrokenLink({ message, over = {} }: { message: string; over?: BuiltFor }) {
  return (
    <Page title={t("Question")}>
      <EmptyState
        title={t("This link cannot be opened")}
        description={message}
        headingLevel={1}
        action={
          <ButtonLink
            to="/question/new"
            search={over}
            variant="primary"
            icon={<ChartColumnBig aria-hidden />}
          >
            {t("Start a new question")}
          </ButtonLink>
        }
      />
    </Page>
  );
}

/**
 * A new SQL query, on the first data source the person may write SQL on
 * (the editor offers the others), or the draft the address names. Someone
 * who may write SQL on none is told so. The editor is the same one once
 * the address names its draft, so typing goes on where it was.
 */
function NewSqlQuery({
  forDashboard,
  startedIn,
  editing,
  owned,
  place,
  readAddress,
}: {
  forDashboard: string | undefined;
  startedIn: string | undefined;
  editing: QuestionDraft | undefined;
  owned: OwnedQuestion | undefined;
  place: string | undefined;
  readAddress: (place: string) => DraftRead;
}) {
  const sources = useSqlSources(null);
  const me = useMe();
  if (editing === undefined && !sources.loaded) {
    if (sources.error) {
      return (
        <Page title={t("New SQL query")}>
          <ErrorState
            title={t("Novi could not list your data")}
            error={sources.error}
            onRetry={sources.retry}
            headingLevel={1}
          />
        </Page>
      );
    }
    return (
      <Page title={t("New SQL query")}>
        <Loading label={t("Loading your data")}>
          <SkeletonText lines={4} />
        </Loading>
      </Page>
    );
  }
  const source = sources.writable[0];
  // In the language its engine lists first (each writable source takes one).
  const first = source && firstLanguageOf(source);
  const initial =
    editing ??
    (source &&
      first &&
      draftOf(
        inLanguage(
          { type: "native", version: QUERY_VERSION, datasourceId: source.id, text: "", tags: [] },
          first,
        ),
      ));
  if (initial === undefined) {
    return (
      <Page title={t("New SQL query")}>
        <PageHeader title={t("New SQL query")} />
        <EmptyState
          title={t("You cannot write SQL on any data source")}
          description={
            me.isAdmin
              ? t("Add a data source whose engine takes SQL.")
              : t("An administrator can give you access.")
          }
          headingLevel={2}
        />
      </Page>
    );
  }
  return (
    <QuestionEditor
      key="native"
      initial={initial}
      question={null}
      forDashboard={forDashboard}
      startedIn={startedIn}
      owned={owned}
      place={place}
      readAddress={readAddress}
    />
  );
}
