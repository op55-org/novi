import type { Question } from "@novi/core";
import { useEffect, useMemo, useRef } from "react";
import { errorMessage } from "../../../ui/index.ts";
import { type QuestionMetadata, useDatasources } from "../../questions/metadata.ts";
import { awaitedCards, type DashboardDraft, type QuestionCard } from "../document.ts";
import type { EditorAction } from "../editor.ts";
import type { CardQuestions } from "../questions.ts";
import { cardTargets, type TargetChoice } from "../wiring.ts";
import { dashboardColumns, type FilterCard, isLoading } from "./columns.ts";

/** What each question offers a filter, kept while the question and its metadata are the same. */
type Kept = Map<
  string,
  {
    question: Question;
    metadata: QuestionMetadata | undefined;
    source: string | undefined;
    targets: readonly TargetChoice[];
  }
>;

/** A question card as its filters see it, from what is read of its question so far. */
function filterCard(
  card: QuestionCard,
  questions: CardQuestions,
  sources: ReadonlyMap<string, string>,
  kept: Kept,
): FilterCard {
  const base = { id: card.id, wiring: card.wiring };
  if (!card.question.available) return base;
  const question = { id: card.questionId, name: card.question.name };
  const entry = questions.byId.get(card.questionId);
  if (!entry) {
    const failed = questions.failures.get(card.questionId);
    return {
      ...base,
      question,
      ...(failed === undefined ? {} : { failure: errorMessage(failed) }),
    };
  }
  const source = sources.get(entry.question.query.datasourceId);
  let held = kept.get(card.questionId);
  if (
    held?.question !== entry.question ||
    held.metadata !== entry.metadata ||
    held.source !== source
  ) {
    held = { ...entry, source, targets: cardTargets(entry.question, entry.metadata, source) };
    kept.set(card.questionId, held);
  }
  return { ...base, question, targets: held.targets };
}

/**
 * The question cards, in reading order, as their filters see them, and the
 * columns they have. For what is open: it reads every column of every
 * question.
 */
export function useFilterCards(cards: readonly QuestionCard[], questions: CardQuestions) {
  const kept = useRef<Kept>(new Map());
  const sources = useSourceNames();
  const read = cards.map((card) => filterCard(card, questions, sources, kept.current));
  // Which cards there are, and what each offers: not where they stand, nor what is wired.
  const offered = useSame(
    read.flatMap((card) => [card.id, card.question?.id, card.question?.name, card.targets]),
  );
  const columns = useMemo(() => dashboardColumns(read), [offered]);
  return { cards: read, columns };
}

/** The list as it was first given, for as long as its entries are the same. */
function useSame<T>(list: readonly T[]): readonly T[] {
  const held = useRef(list);
  const before = held.current;
  if (before.length !== list.length || before.some((entry, index) => entry !== list[index]))
    held.current = list;
  return held.current;
}

/**
 * Wires the filters whose column was chosen before some questions were read
 * to those cards as each comes, as they were wired to the others
 * (`DashboardDraft.awaited`). Save waits for as many cards as wait still
 * (`count`), or until the person stops the wait: none of them is then
 * wired, as one that cannot be read is not. One that was on the column
 * already keeps its wire.
 */
export function useAwaitedWires(
  draft: DashboardDraft,
  questions: CardQuestions,
  dispatch: (action: EditorAction) => void,
): { count: number; stop: () => void } {
  const sources = useSourceNames();
  const waiting = new Map(awaitedCards(draft).map(({ card }) => [card.id, card]));
  useEffect(() => {
    for (const card of waiting.values()) {
      const read = filterCard(card, questions, sources, new Map());
      if (!isLoading(read)) dispatch({ type: "card-read", card: read });
    }
  });
  const stop = () => {
    for (const { id, questionId, question, wiring } of waiting.values())
      dispatch({
        type: "card-read",
        card: {
          id,
          wiring,
          question: { id: questionId, name: question.available ? question.name : "" },
        },
      });
  };
  return { count: waiting.size, stop };
}

/** What each data source the person may use is called, by id. */
function useSourceNames(): ReadonlyMap<string, string> {
  const listed = useDatasources().data?.datasources;
  return useMemo(() => new Map(listed?.map(({ id, name }) => [id, name])), [listed]);
}
