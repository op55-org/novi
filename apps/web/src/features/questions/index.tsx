import "./questions.css";
import { isNoviError, questionRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { ChartColumnBig } from "lucide-react";
import { useMemo } from "react";
import { apiQuery } from "../../api/index.ts";
import { useKeptWork } from "../../app/keep.ts";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Loading,
  NoAccess,
  PageHeader,
  Skeleton,
  SkeletonText,
} from "../../ui/index.ts";
import { DataPicker } from "./DataPicker.tsx";
import { type QuestionDraft, readDraftAddress } from "./draft.ts";
import { QuestionEditor } from "./QuestionEditor.tsx";

/**
 * The question pages: a new question (`/question/new`), which first asks
 * what data, and a saved one (`/question/:id`). Loaded when their route is
 * first opened, not with the app.
 */

const newRoute = getRouteApi("/app/question/new");

/** `/question/new`: what data, then the question; or the draft the address holds. */
export function NewQuestionPage() {
  const { q, mode, dashboard } = newRoute.useSearch();
  const keep = useKeptWork();
  const draft = useMemo(() => (q === undefined ? undefined : readDraftAddress(keep, q)), [q]);
  if (mode === "sql") {
    return (
      <Page title={t("New SQL query")}>
        <PageHeader title={t("New SQL query")} />
        <EmptyState title={t("The SQL editor is coming.")} headingLevel={2} />
      </Page>
    );
  }
  if (draft === undefined) {
    return (
      <Page title={t("New question")}>
        <PageHeader title={t("New question")} />
        <DataPicker forDashboard={dashboard} />
      </Page>
    );
  }
  if ("error" in draft) {
    return draft.missing ? <MissingDraft /> : <BrokenLink message={draft.error} />;
  }
  // A drill or another table opens a new editor; back and forward within one change its draft.
  return (
    <QuestionEditor
      key={draft.query.datasourceId}
      initial={draft}
      question={null}
      forDashboard={dashboard}
    />
  );
}

const savedRoute = getRouteApi("/app/question/$id");

/** `/question/:id`: a saved question with its answer, and the unsaved changes the address holds. */
export function SavedQuestionPage() {
  const { id } = savedRoute.useParams();
  const { q } = savedRoute.useSearch();
  const keep = useKeptWork();
  const question = useQuery(apiQuery(questionRoutes.get, { params: { id } }));
  // The draft is read once per question: later changes of the address are the editor's.
  const initial = useMemo<
    | (QuestionDraft & { revision?: number | undefined })
    | { error: string; missing?: true }
    | undefined
  >(() => {
    const data = question.data;
    if (data?.query.type !== "structured") return undefined;
    return q === undefined
      ? { query: data.query, visualization: data.visualization }
      : readDraftAddress(keep, q);
  }, [question.data?.id]);

  if (question.isPending) {
    return (
      <Page title={t("Question")} width="full">
        <Loading label={t("Loading the question")}>
          <div className="question-page">
            <Skeleton width={320} height={28} />
            <Skeleton width="60%" height={34} />
            <SkeletonText lines={4} />
          </div>
        </Loading>
      </Page>
    );
  }
  if (question.isError) {
    const error = question.error;
    return (
      <Page title={t("Question")} width="full">
        {isNoviError(error) && error.code === "forbidden" ? (
          <NoAccess what={t("this question")} headingLevel={1} />
        ) : isNoviError(error) && error.code === "not-found" ? (
          <EmptyState
            title={t("This question does not exist")}
            description={t("It may have been deleted, or the link is mistyped.")}
            headingLevel={1}
          />
        ) : (
          <ErrorState
            title={t("Novi could not load this question")}
            error={error}
            onRetry={() => void question.refetch()}
            headingLevel={1}
          />
        )}
      </Page>
    );
  }
  const data = question.data;
  if (data.query.type !== "structured") {
    return (
      <Page title={data.name} width="full">
        <PageHeader title={data.name} description={data.description} />
        <EmptyState
          title={t("This question is written in SQL")}
          description={t("The SQL editor is coming.")}
          headingLevel={2}
        />
      </Page>
    );
  }
  if (initial === undefined) return null;
  if ("error" in initial) {
    return initial.missing ? (
      <MissingDraft question={data.id} />
    ) : (
      <BrokenLink message={initial.error} />
    );
  }
  return (
    <QuestionEditor
      key={data.id}
      initial={initial}
      question={data}
      baseRevision={initial.revision}
    />
  );
}

/**
 * The address names an unsaved question kept in another tab, or one this
 * tab no longer keeps: said in a line, with a way on. From a saved
 * question's address, the way on is the question as saved.
 */
function MissingDraft({ question }: { question?: string }) {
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
              search={{}}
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

function BrokenLink({ message }: { message: string }) {
  return (
    <Page title={t("Question")}>
      <EmptyState
        title={t("This link cannot be opened")}
        description={message}
        headingLevel={1}
        action={
          <ButtonLink
            to="/question/new"
            search={{}}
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
