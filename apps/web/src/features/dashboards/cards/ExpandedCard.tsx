import { useNavigate } from "@tanstack/react-router";
import { Download, ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { formatRelative } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import { Button, Dialog, Menu, NoAccess } from "../../../ui/index.ts";
import { DownloadNotices, RunStatus, useDownloadEntries } from "../../runs/index.ts";
import {
  ShowAsTable,
  typeNow,
  usePictureMenu,
  useVisualizationRegistry,
  Visualization,
} from "../../visualization/index.ts";
import { useDashboard } from "../context.ts";
import { type QuestionCard as QuestionCardData, takesClicks } from "../document.ts";
import { type CardLack, CardNeeds } from "./CardNeeds.tsx";
import { cardAnswer, useCardDrawing } from "./QuestionCard.tsx";

export interface ExpandedCardProps {
  card: QuestionCardData;
  /** Whether the card is saved on the dashboard as it is: then it downloads as the dashboard's card. */
  saved: boolean;
  /** A value the card needs and has not got: it says which instead of running. */
  lack: CardLack | null;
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
  lack,
  filtered,
  planned,
  onClose,
  onContainer,
}: ExpandedCardProps) {
  const { runner, actions, downloads: started, mayChange } = useDashboard();
  const registry = useVisualizationRegistry();
  const downloadEntries = useDownloadEntries();
  const navigate = useNavigate();
  const [table, setTable] = useState(false);
  const picture = usePictureMenu();
  const { state, onClick, takesClick } = useCardDrawing(card.id);
  // Opened from an address, the card may be far down the page and not asked for yet: it is now.
  useEffect(() => {
    runner.setVisibility(card.id, "visible");
  }, [runner, card.id]);
  const answer = cardAnswer(card, state, planned, lack, registry);
  if (!answer) return null;
  const { title, visualization, run, type, outOfDate, files, refused, dataAsOf, kept } = answer;
  const downloads = saved && files;
  const running = state.startedAt !== null && run.status === "running";
  const offers = downloadEntries(
    downloads ? (format) => actions.download(card.id, format) : null,
    // A picture of what is drawn, while that answers the card as the page shows it.
    picture.entries(files),
    answer.result,
  );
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
          {refused ? null : (
            <ShowAsTable
              drawn={typeNow(registry, type, answer.result)}
              result={answer.result}
              pressed={table}
              onPressedChange={setTable}
            />
          )}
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
          {/* How old the answer is: its copy, on a source Novi copies, as the card's menu says, and
              when it was computed where it was kept from before, as the card's header says. */}
          {(dataAsOf !== null || kept !== null) && !running ? (
            <span className="dash-expanded__as-of">
              {dataAsOf !== null ? <span>{dataAsOf}</span> : null}
              {kept !== null ? (
                <>
                  <span>
                    {t("From the cache, computed {when}", { when: formatRelative(kept) })}
                  </span>
                  <Button
                    size="compact"
                    variant="quiet"
                    onClick={() => runner.refreshCard(card.id)}
                  >
                    {t("Refresh")}
                  </Button>
                </>
              ) : null}
            </span>
          ) : null}
        </div>
        <div className="dash-expanded__answer" data-stale={outOfDate ? "" : undefined}>
          {lack ? (
            <CardNeeds
              lack={lack}
              mayEdit={mayChange}
              onChoose={(filterId) => {
                // The filters are on the page this covers.
                onClose();
                actions.openFilter(filterId);
              }}
            />
          ) : refused ? (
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
              onDownload={downloads ? () => actions.download(card.id, "xlsx") : undefined}
              reads={downloads ? actions.reads(card.id) : undefined}
              emptyDescription={filtered || undefined}
              onPicture={picture.onPicture}
            />
          )}
          <DownloadNotices downloads={started} answer={answer.result} />
        </div>
      </div>
    </Dialog>
  );
}
