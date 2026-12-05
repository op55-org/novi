import { t } from "../../i18n/index.ts";
import { Loading, Skeleton } from "../../ui/index.ts";

/** The shapes a visualization's skeleton takes, by what it will draw. */
export type SkeletonShape = "bars" | "rows" | "number" | "round" | "block";

const SHAPES: Readonly<Record<string, SkeletonShape>> = {
  table: "rows",
  pivot: "rows",
  number: "number",
  trend: "number",
  progress: "number",
  gauge: "round",
  pie: "round",
  sunburst: "round",
  radar: "round",
  treemap: "block",
  sankey: "block",
  map: "block",
  funnel: "block",
};

/** The skeleton for a type: bars for charts along axes, and for a type not known yet. */
export function skeletonShape(type: string | null): SkeletonShape {
  return type === null ? "bars" : (SHAPES[type] ?? "bars");
}

/** A round chart's disc: most of the box's shorter side (the body is a size container). */
const DISC = "min(70cqh, 70cqw)";

/** Heights of the bars, as shares of the plot: a quiet, fixed shape. */
const BARS = [0.45, 0.7, 0.55, 0.85, 0.6, 0.75, 0.4, 0.65];

/**
 * A visualization loading: nothing for 200 ms, then a skeleton in the
 * shape of what will be drawn, filling the box. It does not move.
 */
export function VisualizationSkeleton({ type }: { type: string | null }) {
  const shape = skeletonShape(type);
  return (
    <Loading label={t("Loading the visualization")}>
      <div className="viz-skeleton" data-shape={shape}>
        {shape === "bars" ? (
          <div className="viz-skeleton__plot">
            {BARS.map((height, index) => (
              <Skeleton key={index} height={`${height * 100}%`} radius="chip" />
            ))}
          </div>
        ) : shape === "rows" ? (
          <div className="viz-skeleton__rows">
            <Skeleton height={12} width="60%" />
            {Array.from({ length: 6 }, (_, index) => (
              <Skeleton key={index} height={12} width={index % 2 === 0 ? "100%" : "85%"} />
            ))}
          </div>
        ) : shape === "number" ? (
          <div className="viz-skeleton__number">
            <Skeleton height="clamp(20px, 30cqh, 72px)" width="55%" radius="control" />
            <Skeleton height={12} width="35%" />
          </div>
        ) : shape === "round" ? (
          <div className="viz-skeleton__round">
            <Skeleton radius="round" width={DISC} height={DISC} />
          </div>
        ) : (
          <Skeleton height="100%" radius="control" />
        )}
      </div>
    </Loading>
  );
}
