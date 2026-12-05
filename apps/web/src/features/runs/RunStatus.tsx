import "./runs.css";
import { useEffect, useState } from "react";
import { locale, t } from "../../i18n/index.ts";
import { Button, cx, Spinner } from "../../ui/index.ts";
import type { RunPhase } from "./events.ts";

/** A duration written for the locale: "180 ms", "4.2 s", "1.5 min". */
export function formatDuration(ms: number): string {
  const format = (value: number, unit: "millisecond" | "second" | "minute") =>
    new Intl.NumberFormat(locale(), {
      style: "unit",
      unit,
      unitDisplay: "short",
      maximumFractionDigits: unit === "millisecond" ? 0 : 1,
    }).format(value);
  if (ms < 1000) return format(ms, "millisecond");
  if (ms < 60_000) return format(ms / 1000, "second");
  return format(ms / 60_000, "minute");
}

/** Whole seconds since `since`, ticking while shown. */
function useSeconds(since: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return Math.max(0, Math.floor((now - since) / 1000));
}

/** What a run is waiting on, in words. */
export function phaseWords(phase: RunPhase | null): string {
  switch (phase) {
    case "queued":
      return t("Waiting for other questions to finish");
    case "running":
      return t("Running in the database");
    default:
      return t("Running");
  }
}

export interface RunStatusProps {
  /** When the run was sent (`Date.now()`). */
  startedAt: number;
  phase: RunPhase | null;
  /** Stops the run; without it, no Cancel is offered (a dashboard card's runs stop with the page's). */
  onCancel?: (() => void) | undefined;
  className?: string | undefined;
}

/**
 * A run under way, once it has taken 200 ms: what it is waiting on, how
 * long it has been, and Cancel. Announced politely, once.
 */
export function RunStatus({ startedAt, phase, onCancel, className }: RunStatusProps) {
  const [shown, setShown] = useState(() => Date.now() - startedAt >= 200);
  useEffect(() => {
    if (shown) return;
    const timer = window.setTimeout(
      () => setShown(true),
      Math.max(0, 200 - (Date.now() - startedAt)),
    );
    return () => window.clearTimeout(timer);
  }, [shown, startedAt]);
  if (!shown) return null;
  return <Shown startedAt={startedAt} phase={phase} onCancel={onCancel} className={className} />;
}

function Shown({ startedAt, phase, onCancel, className }: RunStatusProps) {
  const seconds = useSeconds(startedAt);
  return (
    <div className={cx("run-status", className)}>
      <Spinner size={14} />
      {/* The phase is announced when it changes; the ticking time is not. */}
      <span role="status">{phaseWords(phase)}</span>
      <span className="run-status__time" aria-hidden>
        {formatDuration(seconds * 1000)}
      </span>
      {onCancel ? (
        <Button size="compact" variant="secondary" onClick={onCancel}>
          {t("Cancel")}
        </Button>
      ) : null}
    </div>
  );
}
