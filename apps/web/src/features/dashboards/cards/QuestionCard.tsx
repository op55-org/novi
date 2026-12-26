import { type ClickedValue, isNoviError, newId, type ResultSet } from "@novi/core";
import type { VisualizationRegistry } from "@novi/viz";
import { useNavigate } from "@tanstack/react-router";
import {
  ChartColumnBig,
  Copy,
  Download,
  ExternalLink,
  History,
  Maximize2,
  Paintbrush,
  Pencil,
  Replace,
  RotateCw,
  SquarePen,
  Table2,
  Trash2,
} from "lucide-react";
import { memo, type ReactNode, useCallback, useState, useSyncExternalStore } from "react";
import { dataAsOf, formatRelative } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  EmptyState,
  errorMessage,
  IconButton,
  type MenuEntry,
  NoAccess,
  useToast,
} from "../../../ui/index.ts";
import { DownloadNotices, RunStatus, useDownloadLimitLabel } from "../../runs/index.ts";
import {
  pictureEntries,
  useVisualizationRegistry,
  Visualization,
  type VisualizationClickEvent,
  type VisualizationPicture,
  type VisualizationRun,
} from "../../visualization/index.ts";
import { type MayEdit, useDashboard } from "../context.ts";
import { cardTitle, type QuestionCard as QuestionCardData, takesClicks } from "../document.ts";
import { type Box, MIN_SIZES } from "../layout.ts";
import type { CardRunState } from "../runs.ts";
import { expectedType } from "../shape.ts";
import { CardFrame, type CardFrameProps } from "./CardFrame.tsx";
import { TitleDialog } from "./TitleDialog.tsx";

export interface QuestionCardProps {
  card: QuestionCardData;
  editing: boolean;
  /** Whether the card is saved on the dashboard as it is: then it runs, and downloads, as the dashboard's card. */
  saved: boolean;
  /** A required filter wired to it that has no value: the card asks for one instead of running. */
  missing: { id: string; name: string } | null;
  /** The filters with values that filter its answer, in words, for "No rows match". */
  filtered: string;
  /**
   * The key the page plans for it now (`PlannedCard.key`), or null when it
   * is not planned: an answer asked with another key is out of date.
   */
  planned: string | null;
  onPlace: (id: string, box: Box) => void;
}

/**
 * The menu's way to change the card's question: the entry on a yes, a line
 * saying why not on a no, and until it is known a line saying that, or, of
 * a check that failed, one that asks again.
 */
function editEntries(may: MayEdit, edit: () => void): MenuEntry[] {
  switch (may.answer) {
    case "yes":
      return [{ label: t("Edit question"), icon: <SquarePen aria-hidden />, onSelect: edit }];
    case "no":
      return [{ kind: "label", label: may.why }];
    case "asking":
      return [{ kind: "label", label: t("Checking whether you can edit this question…") }];
    case "failed":
      return [
        { kind: "label", label: t("Novi could not check whether you can edit this question.") },
        { label: t("Check again"), icon: <RotateCw aria-hidden />, onSelect: may.askAgain },
      ];
  }
}

/** A card not asked for yet: its skeleton, and nothing busy. */
const WAITING: VisualizationRun = { status: "waiting" };

type CardQuestionVisualization = Extract<
  QuestionCardData["question"],
  { available: true }
>["visualization"];

/** What a card's answer comes to, as the card and its expanded view both draw it. */
export interface CardAnswer {
  title: string;
  visualization: CardQuestionVisualization;
  run: VisualizationRun;
  /** The result on screen, by which what is said of its downloads knows it; null while there is none. */
  result: ResultSet | null;
  /** The type to draw: the question's, or what an automatic one will be before its answer. */
  type: string;
  /**
   * An answer to another revision of the question, or to what the page
   * asked before: drawn as out of date, taking no clicks, downloading
   * nothing, until it is run again.
   */
  outOfDate: boolean;
  /** The data it reads is not the person's to see. */
  refused: boolean;
  failure: unknown;
  /**
   * For a card on a source Novi copies: how old the copy its answer read is,
   * in words (`dataAsOf`); null otherwise, and for an answer out of date.
   */
  dataAsOf: string | null;
}

/**
 * A card's answer from its run state and what the page plans for it: one
 * reading for the card and its expanded view, so both draw the same answer
 * and offer the same things from it. Null for a question the person may
 * not see.
 */
export function cardAnswer(
  card: QuestionCardData,
  state: CardRunState,
  planned: string | null,
  registry: VisualizationRegistry,
): CardAnswer | null {
  const question = card.question;
  if (!question.available) return null;
  const visualization = card.overrides.visualization ?? question.visualization;
  const run = state.run ?? WAITING;
  const result = run.status === "failed" ? undefined : run.result;
  // Until an answer arrives, the skeleton takes the shape of what will be drawn.
  const type =
    result === undefined && visualization.type === "auto"
      ? (expectedType(registry, visualization, question.resultColumns) ?? "auto")
      : visualization.type;
  const failure = run.status === "failed" ? run.error : undefined;
  const outOfDate =
    result !== undefined &&
    (state.outOfDate ||
      (planned !== null && state.answered !== null && state.answered !== planned));
  return {
    title: cardTitle(card) ?? question.name,
    visualization,
    run,
    result: result ?? null,
    type,
    outOfDate,
    // A wire the person may not make names its filter, in the save's words: the card says them.
    refused:
      isNoviError(failure) &&
      failure.code === "forbidden" &&
      failure.details?.parameterId === undefined,
    failure,
    dataAsOf: result === undefined || outOfDate ? null : dataAsOf(result),
  };
}

/**
 * A card that shows a question: its title, its answer drawn as the
 * question's visualization (or the card's own), its own progress, error,
 * and Retry, and a menu. A question the person may not see is a quiet frame
 * that says so, without its title.
 */
export const QuestionCard = memo(function QuestionCard({
  card,
  editing,
  saved,
  missing,
  filtered,
  planned,
  onPlace,
}: QuestionCardProps) {
  const { runner, dispatch, actions, phone, downloads, mayEdit } = useDashboard();
  const registry = useVisualizationRegistry();
  const limitLabel = useDownloadLimitLabel();
  const navigate = useNavigate();
  const [table, setTable] = useState(false);
  const [renaming, setRenaming] = useState(false);
  // The drawing on screen as a picture, while it can be one.
  const [picture, setPicture] = useState<VisualizationPicture | null>(null);
  const toast = useToast();
  const state = useSyncExternalStore(
    useCallback((listener: () => void) => runner.subscribe(card.id, listener), [runner, card.id]),
    () => runner.snapshot(card.id),
  );
  const shared = useSyncExternalStore(runner.subscribeShared, () => runner.sharedFailure);
  const onClick = useCallback(
    (event: VisualizationClickEvent) => actions.click(card.id, event),
    [actions, card.id],
  );
  const takesClick = useCallback(
    (values: readonly ClickedValue[]) => actions.takes(card.id, values),
    [actions, card.id],
  );
  const onRetry = useCallback(() => runner.retry(card.id), [runner, card.id]);
  const onDownload = useCallback(() => actions.download(card.id, "csv"), [actions, card.id]);
  const place = useCallback((box: Box) => onPlace(card.id, box), [onPlace, card.id]);

  const question = card.question;
  const min = MIN_SIZES.chart;
  if (!question.available) {
    const menu: MenuEntry[] = editing
      ? [
          {
            label: t("Remove"),
            icon: <Trash2 aria-hidden />,
            danger: true,
            onSelect: () => actions.remove(card.id),
          },
        ]
      : [];
    // A question the person may see but that cannot be shown says why, in the server's words.
    return (
      <CardShell
        card={card}
        label={
          question.message
            ? t("A question that cannot be shown")
            : t("A question you don't have access to")
        }
        menu={menu}
        editing={editing}
        min={min}
        onPlace={place}
      >
        <div className="dash-card__state">
          {question.message ? (
            <EmptyState
              size="compact"
              align="center"
              title={t("Not available")}
              description={question.message}
              headingLevel={3}
            />
          ) : (
            <NoAccess size="compact" align="center" what={t("this question")} headingLevel={3} />
          )}
        </div>
      </CardShell>
    );
  }

  const answer = cardAnswer(card, state, planned, registry);
  if (!answer) return null;
  const { title, visualization, run, type, outOfDate, refused, failure } = answer;
  const result = run.status === "failed" ? undefined : run.result;
  // The page says once that the cards' streams failed; this card stays quiet.
  const quiet = failure !== undefined && shared !== null && state.failedWithStream;

  const menu: MenuEntry[] = [];
  if (!editing) {
    // A card on a source Novi copies says how old its copy is.
    if (answer.dataAsOf !== null) {
      menu.push({ kind: "label", label: answer.dataAsOf }, { kind: "separator" });
    }
    menu.push({
      label: t("Expand"),
      icon: <Maximize2 aria-hidden />,
      onSelect: () => actions.expand(card.id),
    });
    menu.push({
      label: t("Open saved question"),
      icon: <ExternalLink aria-hidden />,
      onSelect: () =>
        void navigate({
          to: "/question/$id",
          params: { id: card.questionId },
          search: { q: undefined },
        }),
    });
    menu.push({
      label: table ? t("Show as chart") : t("Show as table"),
      icon: table ? <ChartColumnBig aria-hidden /> : <Table2 aria-hidden />,
      onSelect: () => setTable(!table),
    });
    menu.push({
      label: t("Refresh"),
      icon: <RotateCw aria-hidden />,
      onSelect: () => runner.refreshCard(card.id),
    });
    // A download runs the card as the server has it now: offered only while the answer shown is
    // the answer to the card as the page shows it.
    if (saved && !outOfDate) {
      menu.push(
        { kind: "separator" },
        ...(limitLabel === null ? [] : [{ kind: "label" as const, label: limitLabel }]),
        {
          label: t("CSV"),
          icon: <Download aria-hidden />,
          onSelect: () => actions.download(card.id, "csv"),
        },
        {
          label: t("JSON lines"),
          icon: <Download aria-hidden />,
          onSelect: () => actions.download(card.id, "jsonl"),
        },
      );
    }
    // A picture of what the card draws, while that answers the card as the page shows it.
    menu.push(
      ...pictureEntries(outOfDate ? null : picture, (error) =>
        toast({
          title: t("Novi could not make the picture"),
          description: errorMessage(error),
          tone: "error",
        }),
      ),
    );
  } else {
    const own = question.ownedByDashboard && question.canEdit;
    menu.push(
      { label: t("Change title"), icon: <Pencil aria-hidden />, onSelect: () => setRenaming(true) },
      {
        label: t("Change visualization"),
        icon: <Paintbrush aria-hidden />,
        onSelect: () => actions.openVisualization(card.id),
      },
      ...(own ? editEntries(mayEdit(question), () => actions.editQuestion(card.id)) : []),
      {
        label: t("Replace question"),
        icon: <Replace aria-hidden />,
        onSelect: () => actions.replaceQuestion(card.id),
      },
      {
        label: t("Duplicate"),
        icon: <Copy aria-hidden />,
        // On a phone, a copy goes last, where a phone shows what was added.
        onSelect: () =>
          dispatch({
            type: "duplicate-card",
            id: card.id,
            newId: newId(),
            ...(phone ? { at: "end" as const } : {}),
          }),
      },
      { kind: "separator" },
      {
        label: t("Remove"),
        icon: <Trash2 aria-hidden />,
        danger: true,
        onSelect: () => actions.remove(card.id),
      },
    );
  }

  const cached = result?.fromCache ? result.computedAt : null;
  const headerActions =
    !editing && cached ? (
      <IconButton
        size="compact"
        label={t("Computed {when}. Refresh", { when: formatRelative(cached) })}
        icon={<History />}
        onClick={() => runner.refreshCard(card.id)}
      />
    ) : null;

  let body: ReactNode;
  if (missing) {
    body = (
      <div className="dash-card__state">
        <EmptyState
          size="compact"
          align="center"
          title={t("{filter} needs a value", { filter: missing.name })}
          headingLevel={3}
          action={
            editing ? undefined : (
              <Button onClick={() => actions.openFilter(missing.id)}>{t("Choose a value")}</Button>
            )
          }
        />
      </div>
    );
  } else if (quiet) {
    body = (
      <div className="dash-card__state">
        <p className="dash-card__quiet">{t("Could not run")}</p>
      </div>
    );
  } else if (refused) {
    body = (
      <div className="dash-card__state">
        <NoAccess
          size="compact"
          align="center"
          what={t("the data this question reads")}
          headingLevel={3}
        />
      </div>
    );
  } else {
    body = (
      <Visualization
        run={run}
        type={type}
        settings={visualization.settings}
        version={visualization.version}
        showTable={table}
        label={title}
        onClick={editing || outOfDate || !takesClicks(card) ? undefined : onClick}
        takesClick={takesClick}
        onRetry={onRetry}
        onDownload={saved && !editing && !outOfDate ? onDownload : undefined}
        reads={saved && !editing && !outOfDate ? actions.reads(card.id) : undefined}
        onEditSettings={editing ? () => actions.openVisualization(card.id) : undefined}
        emptyDescription={filtered || undefined}
        onPicture={setPicture}
      />
    );
  }

  const running = state.startedAt !== null && run.status === "running" && !missing;
  const status =
    running && state.startedAt !== null ? (
      <RunStatus startedAt={state.startedAt} phase={state.phase} />
    ) : null;

  return (
    <>
      <CardShell
        card={card}
        title={title}
        label={title}
        menu={menu}
        actions={headerActions}
        editing={editing}
        min={min}
        onPlace={place}
        status={status}
        stale={outOfDate}
      >
        {body}
        <DownloadNotices downloads={downloads} answer={answer.result} />
      </CardShell>
      {renaming ? (
        <TitleDialog
          open
          onOpenChange={setRenaming}
          title={card.overrides.title ?? ""}
          placeholder={question.name}
          onSave={(next) =>
            dispatch({
              type: "change-card",
              id: card.id,
              change: { kind: "overrides", overrides: { title: next || null } },
            })
          }
        />
      ) : null}
    </>
  );
});

/** A question card's frame: observed, so it runs when it comes near the window. */
function CardShell(props: Omit<CardFrameProps, "observed">) {
  return <CardFrame {...props} observed />;
}
