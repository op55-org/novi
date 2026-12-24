import { Chart } from "@herceg/react";
import type { ResultSet } from "@novi/core";
import type { ProgressTile, TileDrawing, TrendTile } from "@novi/viz";
import { Check, Minus, TrendingDown, TrendingUp } from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";
import { useLayoutEffect } from "react";
import { t } from "../../../i18n/index.ts";
import type { TakesClick, VisualizationClickEvent } from "../contracts.ts";
import { pointAt, rectOf } from "./anchor.ts";
import { clickEvent, takenValues } from "./clicks.ts";
import { DrawBoundary } from "./DrawBoundary.tsx";

export interface TileViewProps {
  drawing: TileDrawing;
  result: ResultSet;
  label: string | undefined;
  /** Someone reading a published page (`VisualizationProps.visitor`). */
  visitor: boolean | undefined;
  onClick: ((event: VisualizationClickEvent) => void) | undefined;
  takesClick?: TakesClick | undefined;
  onRender: (() => void) | undefined;
  /**
   * The id of the notice beside the drawing (what it does not show, and
   * settings drawn otherwise), which describes a drawing that writes no
   * description of its own.
   */
  describedBy?: string | undefined;
}

/**
 * A number, a trend, or a progress bar, drawn by Novi in the page's type:
 * the number as large as its box allows (container query units), written
 * as its column's display writes it. With a click handler the tile is one
 * button standing for the cell of the result it shows.
 */
export function TileView({
  drawing,
  result,
  label,
  visitor,
  onClick,
  takesClick,
  onRender,
  describedBy,
}: TileViewProps) {
  const { tile } = drawing;
  useLayoutEffect(() => onRender?.(), [drawing, onRender]);

  const context = { result, drawing, takes: takesClick };
  const report = (cause: "pointer" | "keyboard", at: () => ReturnType<typeof rectOf>) => {
    if (onClick === undefined) return;
    const reported = clickEvent("tile", { kind: "tile" }, context, at, cause);
    if (reported) onClick(reported);
  };
  const clickable = onClick !== undefined && takenValues({ kind: "tile" }, context) !== null;
  const name = [label, spoken(drawing)].filter(Boolean).join(": ");

  const content =
    tile.type === "number" ? (
      <>
        <span className="viz-tile__value tabular" title={tile.text}>
          {tile.text}
        </span>
        <span className="viz-tile__label">{tile.label}</span>
      </>
    ) : tile.type === "trend" ? (
      <Trend tile={tile} visitor={visitor} />
    ) : (
      <Progress tile={tile} />
    );

  if (!clickable) {
    return (
      <figure
        className="viz-tile"
        data-type={tile.type}
        aria-label={name}
        aria-describedby={describedBy}
      >
        {content}
      </figure>
    );
  }
  return (
    // A tile holds a sparkline and a bar, block content a <button> may not hold.
    // biome-ignore lint/a11y/useSemanticElements: see above.
    <div
      className="viz-tile"
      data-type={tile.type}
      data-clickable=""
      role="button"
      tabIndex={0}
      aria-label={name}
      aria-describedby={describedBy}
      onClick={(event: MouseEvent<HTMLDivElement>) =>
        report(event.detail === 0 ? "keyboard" : "pointer", () =>
          event.detail === 0 ? rectOf(event.currentTarget) : pointAt(event.clientX, event.clientY),
        )
      }
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        const element = event.currentTarget;
        report("keyboard", () => rectOf(element));
      }}
    >
      {content}
    </div>
  );
}

/** What the tile says, in one sentence, for assistive technology. */
function spoken({ tile }: TileDrawing): string {
  switch (tile.type) {
    case "number":
      return `${tile.label} ${tile.text}`;
    case "trend": {
      const change =
        tile.changeText === null
          ? ""
          : t(", {change} against {previous} in {period}", {
              change: tile.changeText,
              previous: tile.previousText ?? "",
              period: tile.previousPeriod ?? "",
            });
      return `${tile.label} ${tile.text} ${t("in {period}", { period: tile.period })}${change}`;
    }
    case "progress":
      return t("{label} {value}, {share} of the goal of {goal}", {
        label: tile.label,
        value: tile.text,
        share: tile.shareText,
        goal: tile.goalText,
      });
  }
}

function Trend({ tile, visitor }: { tile: TrendTile; visitor: boolean | undefined }) {
  const Icon =
    tile.direction === "up" ? TrendingUp : tile.direction === "down" ? TrendingDown : Minus;
  const tone = tile.good === null ? "neutral" : tile.good ? "good" : "bad";
  return (
    <>
      <span className="viz-tile__value tabular" title={tile.text}>
        {tile.text}
      </span>
      <span className="viz-tile__label">
        {tile.label} · {tile.period}
      </span>
      {tile.changeText !== null ? (
        <span className="viz-tile__change" data-tone={tone}>
          <Icon aria-hidden />
          <span className="tabular">{tile.changeText}</span>
          {tile.previousText !== null ? (
            <span className="viz-tile__previous">
              {t("vs. {value} in {period}", {
                value: tile.previousText,
                period: tile.previousPeriod ?? "",
              })}
            </span>
          ) : null}
        </span>
      ) : null}
      {tile.sparkline !== null ? <Sparkline options={tile.sparkline} visitor={visitor} /> : null}
    </>
  );
}

/**
 * The line of every period: a picture of what the numbers above say, so
 * kept from the keyboard and screen readers. One that cannot be drawn
 * leaves those numbers standing.
 */
function Sparkline({
  options,
  visitor,
}: {
  options: NonNullable<TrendTile["sparkline"]>;
  visitor: boolean | undefined;
}) {
  const { marks, ...rest } = options;
  return (
    <div className="viz-tile__sparkline" inert aria-hidden>
      <DrawBoundary guarding={options} visitor={visitor} part>
        {() => (
          <Chart
            {...rest}
            marks={marks}
            tooltip={false}
            style={{ width: "100%", height: "100%" }}
            errorMode="throw"
          />
        )}
      </DrawBoundary>
    </div>
  );
}

function Progress({ tile }: { tile: ProgressTile }) {
  const share = tile.share === null ? 0 : Math.max(0, Math.min(1, tile.share));
  const reached = tile.share !== null && tile.share >= 1;
  return (
    <>
      <span className="viz-tile__value tabular" title={tile.text}>
        {tile.text}
      </span>
      <span className="viz-tile__label">{tile.label}</span>
      <span className="viz-tile__track" aria-hidden>
        <span
          className="viz-tile__bar"
          style={{ width: `${share * 100}%`, background: tile.color }}
        />
      </span>
      <span className="viz-tile__goal">
        {reached ? <Check aria-hidden /> : null}
        <span className="tabular">
          {reached
            ? t("{share} of the goal of {goal}: reached", {
                share: tile.shareText,
                goal: tile.goalText,
              })
            : t("{share} of the goal of {goal}", { share: tile.shareText, goal: tile.goalText })}
        </span>
      </span>
    </>
  );
}
