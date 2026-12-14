import "./history.css";
import type { HistoryEntry } from "@novi/core";
import { changedText } from "@novi/query";
import { t } from "../../i18n/index.ts";

/** One folded question, with the changed part marked when there are two readings. */
export function QueryDifference({
  query,
  name,
}: {
  query: Omit<NonNullable<HistoryEntry["query"]>, "before"> & { before: string | null };
  name?: string;
}) {
  const title = query.before === null ? t("Show query") : t("Compare queries");
  const sql = query.native ? "history-sql" : undefined;
  return (
    <details className="history-difference">
      <summary>{name ? t("{title} · {name}", { title, name }) : title}</summary>
      {query.before === null ? (
        <div className={sql}>{query.after}</div>
      ) : (
        changedText(query.before, query.after).map(({ start, changed, end }, index) => (
          <div key={index === 0 ? "before" : "after"}>
            <span>{index === 0 ? t("Before") : t("After")}</span>
            <div className={sql}>
              {start}
              <mark>{changed}</mark>
              {end}
            </div>
          </div>
        ))
      )}
    </details>
  );
}
