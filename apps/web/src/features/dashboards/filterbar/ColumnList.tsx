import type { Parameter } from "@novi/core";
import { useMemo } from "react";
import { t } from "../../../i18n/index.ts";
import { ListFailure, Told } from "../../../ui/index.ts";
import { type Choice, ChoiceList } from "../../questions/sentence/ChoiceList.tsx";
import {
  type DashboardColumn,
  type FilterCard,
  isLoading,
  type Offer,
  offeredColumns,
} from "./columns.ts";

/**
 * The columns a filter can be put on, by table, each with how many of the
 * dashboard's questions it would filter: what "Add a filter" and a filter's
 * Column open. It fills in as the questions are read.
 */
export function ColumnList({
  cards,
  columns,
  current,
  selected,
  onRetry,
  onChoose,
}: {
  cards: readonly FilterCard[];
  columns: readonly DashboardColumn[];
  /** The filter that is changed, and the column it is on; none for a new one. */
  current?: Parameter | undefined;
  selected?: DashboardColumn | undefined;
  /** Reads again the questions that could not be read. */
  onRetry: () => void;
  onChoose: (offer: Offer) => void;
}) {
  const offers = useMemo(() => offeredColumns(columns, current), [columns, current]);
  const loading = cards.some(isLoading);
  const state = (
    <>
      {loading ? <Told className="ui-listbox__empty">{t("Loading…")}</Told> : null}
      {cards.some((card) => card.failure !== undefined) ? (
        <ListFailure className="dash-columns__failure" onRetry={onRetry}>
          {t("Some questions could not be read.")}
        </ListFailure>
      ) : null}
    </>
  );
  if (offers.length === 0) {
    const unread = loading || cards.some((card) => card.failure !== undefined);
    return unread ? (
      state
    ) : (
      <p className="ui-listbox__empty">
        {cards.length === 0
          ? t("No questions on this dashboard yet.")
          : t("No question here has a column to filter.")}
      </p>
    );
  }
  const choices = offers.map(({ column, wiring }): Choice => {
    const reach = { count: wiring.size, total: cards.length };
    return {
      id: column.id,
      label: column.name,
      description: column.detail,
      group: column.group,
      groupId: column.groupId,
      selected: column.id === selected?.id,
      end: (
        <>
          <span aria-hidden>{t("{count} of {total}", reach)}</span>
          <span className="visually-hidden">{t("{count} of {total} questions", reach)}</span>
        </>
      ),
    };
  });
  return (
    <ChoiceList
      className="dash-columns"
      choices={choices}
      label={t("Columns")}
      searchLabel={t("Search columns")}
      busy={loading}
      footer={loading || cards.some((card) => card.failure !== undefined) ? state : undefined}
      onChoose={(choice) => {
        const offer = offers.find((each) => each.column.id === choice.id);
        if (offer) onChoose(offer);
      }}
    />
  );
}
