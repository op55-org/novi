import { isNoviError, type ParameterValues, type PastVersion } from "@novi/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n/index.ts";
import { ExternalLink, Markdown, NoAccess } from "../../ui/index.ts";
import { VersionFilters } from "../history/VersionFilters.tsx";
import { useVisualizationRegistry, Visualization } from "../visualization/index.ts";
import { cardAnswer } from "./cards/QuestionCard.tsx";
import { VisibilityTracker } from "./context.ts";
import { DashboardTabs } from "./DashboardTabs.tsx";
import { cardsOn, currentTab, type QuestionCard } from "./document.ts";
import { needsValue } from "./filters.ts";
import { ViewGrid } from "./grid/ViewGrid.tsx";
import { readingOrder } from "./layout.ts";
import { type CardRoute, cardKey, DashboardRunner, type PlannedCard } from "./runs.ts";
import { cardShape, phoneHeight } from "./shape.ts";

/** A historical layout always runs as a draft. Only owned queries have a recorded revision. */
export function PastDashboard({
  id,
  version,
  check,
}: {
  id: string;
  version: Extract<PastVersion, { kind: "dashboard" }>;
  check: () => void;
}) {
  const dashboard = version.dashboard;
  const { tabs, parameters, questions } = dashboard;
  const [selected, select] = useState<string>();
  const [values, setValues] = useState<ParameterValues>({});
  const tab = currentTab(tabs, selected);
  const registry = useVisualizationRegistry();
  const [runner] = useState(
    () =>
      new DashboardRunner(id, {
        onGone: check,
        onOtherRevision: check,
        onFailure: (_, error) => {
          if (isNoviError(error) && ["forbidden", "not-found"].includes(error.code)) check();
        },
      }),
  );
  const [tracker] = useState(
    () => new VisibilityTracker((key, where) => runner.setVisibility(key, where)),
  );
  useEffect(
    () => () => {
      runner.dispose();
      tracker.disconnect();
    },
    [runner, tracker],
  );
  const shown = useMemo(() => readingOrder(cardsOn(dashboard, tab)), [dashboard, tab]);
  const plan = useMemo(() => {
    const owned = new Map(questions.map((q) => [q.id, q.query]));
    const plans = new Map<string, PlannedCard>();
    for (const card of shown) {
      if (card.kind !== "question" || !card.question.available) continue;
      if (
        card.wiring.some((wire) =>
          parameters.some((p) => p.id === wire.parameterId && needsValue(p, values)),
        )
      )
        continue;
      const query = owned.get(card.questionId);
      const route: CardRoute = {
        kind: "draft",
        card: {
          id: card.id,
          questionId: card.questionId,
          wiring: card.wiring,
          ...(query ? { query } : {}),
        },
      };
      plans.set(card.id, {
        id: card.id,
        route,
        key: cardKey({ route, card, parameters, values }),
        revision: query ? undefined : card.question.revision,
      });
    }
    return plans;
  }, [shown, parameters, questions, values]);
  useEffect(
    () =>
      runner.plan(
        [...plan.values()],
        values,
        dashboard.cards.map((card) => card.id),
        parameters,
      ),
    [runner, plan, values, dashboard, parameters],
  );
  const items = shown.map((card) => ({
    ...card,
    phoneHeight: phoneHeight(cardShape(registry, card)),
  }));
  return (
    <div className="dash history-board">
      {dashboard.description ? <p>{dashboard.description}</p> : null}
      <VersionFilters parameters={parameters} values={values} setValues={setValues} />
      <DashboardTabs
        tabs={tabs}
        current={tab}
        onSelect={select}
        editing={false}
        dispatch={() => {}}
        cardCount={(key) => dashboard.cards.filter((card) => card.tabId === key).length}
      />
      <ViewGrid
        items={items}
        renderItem={(key) => {
          const card = shown.find((c) => c.id === key);
          if (!card) return null;
          switch (card.kind) {
            case "question":
              return (
                <Answer
                  card={card}
                  runner={runner}
                  tracker={tracker}
                  planned={plan.get(card.id)?.key ?? null}
                />
              );
            case "heading":
              return <h2 className="dash-card__heading">{card.text}</h2>;
            case "link":
              return (
                <div className="dash-card__link">
                  <ExternalLink href={card.url}>{card.title || card.url}</ExternalLink>
                </div>
              );
            case "text":
              return (
                <div className="dash-card" data-kind="text">
                  <div className="dash-card__text">
                    <Markdown text={card.text} />
                  </div>
                </div>
              );
          }
        }}
      />
      {!shown.length ? <p>{t("Nothing here yet.")}</p> : null}
    </div>
  );
}

function Answer({
  card,
  runner,
  tracker,
  planned,
}: {
  card: QuestionCard;
  runner: DashboardRunner;
  tracker: VisibilityTracker;
  planned: string | null;
}) {
  const element = useRef<HTMLElement>(null);
  useEffect(
    () => (element.current ? tracker.observe(element.current, card.id) : undefined),
    [tracker, card.id, card.question.available],
  );
  const state = useSyncExternalStore(
    useCallback((listener) => runner.subscribe(card.id, listener), [runner, card.id]),
    () => runner.snapshot(card.id),
  );
  const answer = cardAnswer(card, state, planned, useVisualizationRegistry());
  if (!card.question.available || !answer)
    return (
      <div className="dash-card">
        <div className="dash-card__state">
          {!card.question.available && card.question.message ? (
            card.question.message
          ) : (
            <NoAccess what={t("this question")} size="compact" />
          )}
        </div>
      </div>
    );
  return (
    <section className="dash-card" ref={element} aria-label={answer.title}>
      <header className="dash-card__header">
        <h3 className="dash-card__title">{answer.title}</h3>
      </header>
      <div className="dash-card__body">
        {!planned ? (
          <p>{t("Choose a value for the required filter.")}</p>
        ) : state.outOfDate ? (
          <p>{t("This answer is out of date.")}</p>
        ) : (
          <Visualization
            {...answer.visualization}
            type={answer.type}
            run={answer.outOfDate ? { status: "waiting" } : answer.run}
            label={answer.title}
            onRetry={() => runner.retry(card.id)}
          />
        )}
      </div>
    </section>
  );
}
