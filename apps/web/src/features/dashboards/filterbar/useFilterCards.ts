import type { ParameterTarget, Question } from "@novi/core";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { errorMessage } from "../../../ui/index.ts";
import { type QuestionMetadata, useDatasources } from "../../questions/metadata.ts";
import type { DashboardDraft, QuestionCard } from "../document.ts";
import type { EditorAction } from "../editor.ts";
import type { CardQuestions } from "../questions.ts";
import { cardTargets, sameTarget, type TargetChoice } from "../wiring.ts";
import { type DashboardColumn, dashboardColumns, type FilterCard, targetOn } from "./columns.ts";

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

/** A filter put on a column while some questions were still on their way. */
export interface ColumnChosen {
  parameterId: string;
  column: DashboardColumn;
  /** The cards it was wired to at once. */
  wiring: ReadonlyMap<string, ParameterTarget>;
  /** The cards whose questions were on their way. */
  waiting: readonly string[];
  /** The change's `merge`: what comes later is the same step of undo. */
  merge: string;
}

/**
 * Wires a filter just put on a column to the cards whose questions come
 * later, as it was wired to the others, in the same step of undo. A card
 * whose question cannot be read is left out, and so is everything once
 * the filter is gone or on another column.
 */
export function useLateWires(
  cards: readonly QuestionCard[],
  questions: CardQuestions,
  parameters: DashboardDraft["parameters"],
  dispatch: (action: EditorAction) => void,
): (chosen: ColumnChosen) => void {
  const pending = useRef<ColumnChosen | null>(null);
  const sources = useSourceNames();
  useEffect(() => {
    const chosen = pending.current;
    if (!chosen) return;
    const { parameterId, column, wiring, merge } = chosen;
    const parameter = parameters.find((each) => each.id === parameterId);
    const wireOf = (card: QuestionCard) =>
      card.wiring.find((wire) => wire.parameterId === parameterId);
    const stands =
      wiring.size === 0 ||
      cards.some((card) => {
        const [target, wire] = [wiring.get(card.id), wireOf(card)];
        return target && wire && sameTarget(target, wire.target);
      });
    if (!parameter || !stands) {
      pending.current = null;
      return;
    }
    const waiting = chosen.waiting.filter((id) => {
      const card = cards.find((each) => each.id === id);
      if (!card || questions.failures.has(card.questionId)) return false;
      const read = filterCard(card, questions, sources, new Map());
      if (!read.targets) return true;
      const target = wireOf(card) ? undefined : targetOn(column, read, parameter);
      if (target) dispatch({ type: "wire", parameterId, cardId: id, target, merge });
      return false;
    });
    pending.current = waiting.length > 0 ? { ...chosen, waiting } : null;
  });
  return useCallback((chosen) => {
    pending.current = chosen.waiting.length > 0 ? chosen : null;
  }, []);
}

/** What each data source the person may use is called, by id. */
function useSourceNames(): ReadonlyMap<string, string> {
  const listed = useDatasources().data?.datasources;
  return useMemo(() => new Map(listed?.map(({ id, name }) => [id, name])), [listed]);
}
