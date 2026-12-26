import "./Badge.css";
import type { ReactNode } from "react";
import { locale } from "../i18n/index.ts";

export interface BadgeProps {
  /** `neutral` for plain facts; the others carry meaning, so pair them with words. */
  tone?: "neutral" | "bay" | "success" | "danger" | "mimosa";
  children: ReactNode;
}

/** A short label beside something, in words alone: "Admin", "Syncing", "Failed". */
export function Badge({ tone = "neutral", children }: BadgeProps) {
  return (
    <span className="ui-badge" data-tone={tone}>
      {children}
    </span>
  );
}

/** The largest number a count writes; above it, "999+". */
const COUNT_MOST = 999;

/** A number beside a label: items in a list, filters applied. */
export function Count({ value }: { value: number }) {
  const written = new Intl.NumberFormat(locale()).format(Math.min(value, COUNT_MOST));
  return <span className="ui-count">{value > COUNT_MOST ? `${written}+` : written}</span>;
}
