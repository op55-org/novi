import "./Skeleton.css";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { t } from "../i18n/index.ts";
import { cx } from "./cx.ts";

export interface SkeletonProps {
  /** CSS length; a number is pixels. */
  width?: number | string;
  height?: number | string;
  radius?: "chip" | "control" | "card" | "round";
  className?: string;
}

const RADII = {
  chip: "var(--radius-chip)",
  control: "var(--radius-control)",
  card: "var(--radius-card)",
  round: "50%",
} as const;

/** A block standing in for content that is loading, in its final shape. */
export function Skeleton({
  width = "100%",
  height = 16,
  radius = "chip",
  className,
}: SkeletonProps) {
  const style: CSSProperties = { width, height, borderRadius: RADII[radius] };
  return <span className={cx("ui-skeleton", className)} style={style} aria-hidden />;
}

/** Lines of text loading; the last is shorter, as paragraphs end. */
export function SkeletonText({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <span className={cx("ui-skeleton-text", className)} aria-hidden>
      {Array.from({ length: lines }, (_, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the lines are identical placeholders.
        <Skeleton key={index} width={index === lines - 1 && lines > 1 ? "60%" : "100%"} />
      ))}
    </span>
  );
}

/** Whether `ms` have passed since the component appeared. */
export function useDelay(ms: number): boolean {
  const [passed, setPassed] = useState(ms <= 0);
  useEffect(() => {
    if (ms <= 0) return;
    const timer = window.setTimeout(() => setPassed(true), ms);
    return () => window.clearTimeout(timer);
  }, [ms]);
  return passed;
}

export interface LoadingProps {
  /** The skeleton of what is coming. */
  children: ReactNode;
  /** What is loading, announced to assistive technology. */
  label?: string;
  /** Milliseconds before the skeleton shows, so fast answers never flash one. */
  delay?: number;
}

/**
 * A loading state: nothing for the first 200 ms, then the skeleton of the
 * final shape. Never a spinner over nothing.
 */
export function Loading({ children, label, delay = 200 }: LoadingProps) {
  const shown = useDelay(delay);
  return (
    <div role="status" aria-busy="true" aria-live="polite">
      <span className="visually-hidden">{label ?? t("Loading")}</span>
      {shown ? children : null}
    </div>
  );
}
