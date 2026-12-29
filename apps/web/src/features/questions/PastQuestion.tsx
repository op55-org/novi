import { isNoviError, type ParameterValues, type PastVersion } from "@novi/core";
import { useEffect, useState } from "react";
import { t } from "../../i18n/index.ts";
import { VersionFilters } from "../history/VersionFilters.tsx";
import { Visualization } from "../visualization/index.ts";
import { ResultFooter } from "./result/ResultArea.tsx";
import { answersRequest, type RunRequest, useQuestionRun } from "./runs.ts";
import { tagParameter, valuesFor } from "./sql/tags.ts";

/**
 * An immutable question runs as composed, even if the current question has
 * the same query. As a draft of that one its columns have the names its
 * chart would find them by were the version restored.
 */
export function PastQuestion({
  id,
  version,
  check,
}: {
  id: string;
  version: Extract<PastVersion, { kind: "question" }>;
  check: () => void;
}) {
  const { query, visualization, name, description } = version.question;
  const [values, setValues] = useState<ParameterValues>({});
  const request: RunRequest = {
    kind: "query",
    query,
    ...(query.type === "native" ? { draftOf: id } : {}),
    ...(query.type === "native" ? { parameters: valuesFor(query, values) } : {}),
  };
  const { runner, snapshot } = useQuestionRun(request);
  const error = snapshot.run?.status === "failed" ? snapshot.run.error : null;
  useEffect(() => {
    if (isNoviError(error) && ["not-found", "forbidden"].includes(error.code)) check();
  }, [error]);
  const run = !error && snapshot.result && !answersRequest(snapshot, request) ? null : snapshot.run;
  return (
    <>
      {description ? <p className="question-page__description">{description}</p> : null}
      {query.type === "native" ? (
        <>
          <pre className="history-sql">{query.text}</pre>
          <VersionFilters
            parameters={query.tags.map((tag) => tagParameter(tag))}
            values={values}
            setValues={setValues}
          />
        </>
      ) : (
        <p className="history-sentence">
          {version.sentence ?? t("This query cannot be described.")}
        </p>
      )}
      <div className="history-chart">
        <Visualization
          {...visualization}
          run={run ?? { status: "waiting" }}
          label={name}
          onRetry={() => runner.retry()}
        />
      </div>
      {run?.status === "done" ? (
        <ResultFooter result={run.result} onRefresh={() => runner.retry(true)} />
      ) : null}
    </>
  );
}
