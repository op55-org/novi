import type { ClickedValue } from "@novi/core";
import { useNavigate } from "@tanstack/react-router";
import { ChartColumnBig, Download, ExternalLink, Table2 } from "lucide-react";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Dialog,
  errorMessage,
  Menu,
  type MenuEntry,
  NoAccess,
  SegmentedControl,
  useToast,
} from "../../../ui/index.ts";
import { DownloadNotices, RunStatus, useDownloadLimitLabel } from "../../runs/index.ts";
import {
  pictureEntries,
  useVisualizationRegistry,
  Visualization,
  type VisualizationClickEvent,
  type VisualizationPicture,
} from "../../visualization/index.ts";
import { useDashboard } from "../context.ts";
import { type QuestionCard as QuestionCardData, takesClicks } from "../document.ts";
import { cardAnswer } from "./QuestionCard.tsx";

export interface ExpandedCardProps {
  card: QuestionCardData;
  /** Whether the card is saved on the dashboard as it is: then it downloads as the dashboard's card. */
  saved: boolean;
  /** The filters with values that filter its answer, in words. */
  filtered: string;
  /** The key the page plans for the card now (`PlannedCard.key`), or null. */
  planned: string | null;
  onClose: () => void;
  /**
   * The element inside it that what floats over it (the menu a click opens)
   * attaches to, since nothing outside it can be reached while it is open.
   */
  onContainer: (element: HTMLElement | null) => void;
}

/**
 * A card's answer at the window's size, inside the dashboard: the same
 * answer the card shows, with the dashboard's filters, drawn as its chart
 * or as a table, with its download, its picture, and the drills a click
 * on it offers, all from the same reading and answer as the card
 * (`cardAnswer`). Closed
 * by Escape, its close button, or Back; "Open saved question" goes to the
 * saved question as saved.
 */
export function ExpandedCard({
  card,
  saved,
  filtered,
  planned,
  onClose,
  onContainer,
}: ExpandedCardProps) {
  const { runner, actions, downloads: started } = useDashboard();
  const registry = useVisualizationRegistry();
  const limitLabel = useDownloadLimitLabel();
  const navigate = useNavigate();
  const [table, setTable] = useState(false);
  // The drawing on screen as a picture, while it can be one.
  const [picture, setPicture] = useState<VisualizationPicture | null>(null);
  const toast = useToast();
  const state = useSyncExternalStore(
    useCallback((listener: () => void) => runner.subscribe(card.id, listener), [runner, card.id]),
    () => runner.snapshot(card.id),
  );
  const onClick = useCallback(
    (event: VisualizationClickEvent) => actions.click(card.id, event),
    [actions, card.id],
  );
  const takesClick = useCallback(
    (values: readonly ClickedValue[]) => actions.takes(card.id, values),
    [actions, card.id],
  );
  // Opened from an address, the card may be far down the page and not asked for yet: it is now.
  useEffect(() => {
    runner.setVisibility(card.id, "visible");
  }, [runner, card.id]);
  const answer = cardAnswer(card, state, planned, registry);
  if (!answer) return null;
  const { title, visualization, run, type, outOfDate, refused, dataAsOf } = answer;
  const downloads = saved && !outOfDate;
  const running = state.startedAt !== null && run.status === "running";
  const offers: MenuEntry[] = [
    ...(downloads
      ? [
          ...(limitLabel === null ? [] : [{ kind: "label" as const, label: limitLabel }]),
          { label: t("CSV"), onSelect: () => actions.download(card.id, "csv") },
          { label: t("JSON lines"), onSelect: () => actions.download(card.id, "jsonl") },
        ]
      : []),
    // A picture of what is drawn, while that answers the card as the page shows it.
    ...pictureEntries(outOfDate ? null : picture, (error) =>
      toast({
        title: t("Novi could not make the picture"),
        description: errorMessage(error),
        tone: "error",
      }),
    ),
  ];
  // With no rows to offer, the picture's entries open the menu: nothing to set them apart from.
  if (offers[0]?.kind === "separator") offers.shift();
  return (
    <Dialog
      open
      size="window"
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={title}
      description={filtered || undefined}
    >
      <div className="dash-expanded" ref={onContainer}>
        <div className="dash-expanded__bar">
          <SegmentedControl
            label={t("Show as")}
            size="compact"
            value={table ? "table" : "chart"}
            onValueChange={(value) => setTable(value === "table")}
            options={[
              { value: "chart", label: t("Chart"), icon: <ChartColumnBig aria-hidden /> },
              { value: "table", label: t("Table"), icon: <Table2 aria-hidden /> },
            ]}
          />
          {offers.length > 0 ? (
            <Menu
              trigger={
                <Button size="compact" variant="quiet" icon={<Download aria-hidden />}>
                  {t("Download")}
                </Button>
              }
              entries={offers}
            />
          ) : null}
          <Button
            size="compact"
            variant="quiet"
            icon={<ExternalLink aria-hidden />}
            onClick={() =>
              void navigate({
                to: "/question/$id",
                params: { id: card.questionId },
                search: { q: undefined },
              })
            }
          >
            {t("Open saved question")}
          </Button>
          {running && state.startedAt !== null ? (
            <RunStatus startedAt={state.startedAt} phase={state.phase} />
          ) : null}
          {/* A card on a source Novi copies: how old its copy is, as the card's menu says. */}
          {dataAsOf !== null && !running ? (
            <span className="dash-expanded__as-of">{dataAsOf}</span>
          ) : null}
        </div>
        <div className="dash-expanded__answer" data-stale={outOfDate ? "" : undefined}>
          {refused ? (
            <NoAccess align="center" what={t("the data this question reads")} headingLevel={3} />
          ) : (
            <Visualization
              run={run}
              type={type}
              settings={visualization.settings}
              version={visualization.version}
              showTable={table}
              label={title}
              onClick={outOfDate || !takesClicks(card) ? undefined : onClick}
              takesClick={takesClick}
              onRetry={() => runner.retry(card.id)}
              onDownload={downloads ? () => actions.download(card.id, "csv") : undefined}
              reads={downloads ? actions.reads(card.id) : undefined}
              emptyDescription={filtered || undefined}
              onPicture={setPicture}
            />
          )}
          <DownloadNotices downloads={started} answer={answer.result} />
        </div>
      </div>
    </Dialog>
  );
}
