import "./questions.css";
import { isNoviError, questionRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { ChartColumnBig, FileQuestion, Link2Off, SquareCode } from "lucide-react";
import { useMemo } from "react";
import { apiQuery } from "../../api/index.ts";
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
import { decodeDraft, type QuestionDraft } from "./draft.ts";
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
  const draft = useMemo(() => (q === undefined ? undefined : decodeDraft(q)), [q]);
  if (mode === "sql") {
    return (
      <Page title={t("New SQL query")}>
        <PageHeader title={t("New SQL query")} />
        <EmptyState
          icon={<SquareCode />}
          title={t("The SQL editor will be here")}
          description={t(
            "Write SQL against a data source with completion for its tables and fields, run it, and chart the result.",
          )}
          headingLevel={2}
        />
      </Page>
    );
  }
  if (draft === undefined) {
    return (
      <Page title={t("New question")}>
        <PageHeader
          title={t("New question")}
          description={t("What data do you want to ask about? Pick a table to see its rows.")}
        />
        <DataPicker forDashboard={dashboard} />
      </Page>
    );
  }
  if ("error" in draft) return <BrokenLink message={draft.error} />;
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
  const question = useQuery(apiQuery(questionRoutes.get, { params: { id } }));
  // The draft is read once per question: later changes of the address are the editor's.
  const initial = useMemo<QuestionDraft | { error: string } | undefined>(() => {
    const data = question.data;
    if (data?.query.type !== "structured") return undefined;
    return q === undefined
      ? { query: data.query, visualization: data.visualization }
      : decodeDraft(q);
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
            icon={<FileQuestion />}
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
          icon={<SquareCode />}
          title={t("This question is written in SQL")}
          description={t("SQL questions will open in the SQL editor, which is coming.")}
          headingLevel={2}
        />
      </Page>
    );
  }
  if (initial === undefined) return null;
  if ("error" in initial) return <BrokenLink message={initial.error} />;
  return <QuestionEditor key={data.id} initial={initial} question={data} />;
}

function BrokenLink({ message }: { message: string }) {
  return (
    <Page title={t("Question")}>
      <EmptyState
        icon={<Link2Off />}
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
