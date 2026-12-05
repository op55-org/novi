import "./Badge.css";
import type { ReactNode } from "react";
import { locale } from "../i18n/index.ts";
import { cx } from "./cx.ts";

export interface BadgeProps {
  /** `neutral` for plain facts; the others carry meaning, so pair them with words. */
  tone?: "neutral" | "bay" | "success" | "danger" | "mimosa";
  icon?: ReactNode;
  className?: string;
  children: ReactNode;
}

/** A short label beside something: "Admin", "Syncing", "Failed". */
export function Badge({ tone = "neutral", icon, className, children }: BadgeProps) {
  return (
    <span className={cx("ui-badge", className)} data-tone={tone}>
      {icon}
      {children}
    </span>
  );
}

export interface CountProps {
  value: number;
  /** What is counted, for assistive technology: "3 unread". Without it the number is read alone. */
  label?: string;
  tone?: "neutral" | "bay" | "mimosa";
  /** Shows `max+` above it. */
  max?: number;
  className?: string;
}

/** A number beside a label: items in a list, filters applied. */
export function Count({ value, label, tone = "neutral", max = 999, className }: CountProps) {
  const text =
    value > max
      ? `${new Intl.NumberFormat(locale()).format(max)}+`
      : new Intl.NumberFormat(locale()).format(value);
  return (
    <span className={cx("ui-count", className)} data-tone={tone}>
      <span aria-hidden={label ? true : undefined}>{text}</span>
      {label ? <span className="visually-hidden">{label}</span> : null}
    </span>
  );
}
