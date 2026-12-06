import type { SkeletonShape } from "@novi/viz";
import { t } from "../../i18n/index.ts";
import { Skeleton, useDelay } from "../../ui/index.ts";

/** A round chart's disc: most of the box's shorter side (the body is a size container). */
const DISC = "min(70cqh, 70cqw)";

/** Heights of the bars, as shares of the plot: a quiet, fixed shape. */
const BARS = [0.45, 0.7, 0.55, 0.85, 0.6, 0.75, 0.4, 0.65];

/**
 * A visualization that has nothing to draw yet: nothing for 200 ms, then a
 * skeleton in the shape of what will be drawn (its definition's
 * `skeleton`), filling the box. It does not move. It is busy, and says it
 * is loading, only while its run is on its way (`busy`); one not asked for
 * yet shows the same shape quietly.
 */
export function VisualizationSkeleton({
  shape,
  busy = true,
}: {
  shape: SkeletonShape;
  busy?: boolean;
}) {
  const shown = useDelay(200);
  return (
    <div
      role={busy ? "status" : undefined}
      aria-busy={busy || undefined}
      aria-live={busy ? "polite" : undefined}
    >
      {busy ? <span className="visually-hidden">{t("Loading the visualization")}</span> : null}
      {shown ? (
        <div className="viz-skeleton" data-shape={shape} aria-hidden>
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
      ) : null}
    </div>
  );
}
