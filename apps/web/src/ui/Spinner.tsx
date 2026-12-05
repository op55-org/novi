import "./Spinner.css";
import { cx } from "./cx.ts";

export interface SpinnerProps {
  /** Pixels. */
  size?: number;
  /**
   * What is loading, for assistive technology. Leave it out when the spinner
   * sits in something that already says so (a busy button).
   */
  label?: string;
  className?: string;
}

/**
 * Says that something started by an action is under way. Shown inside what
 * is loading (a button, a row), never over an empty page: an empty page
 * shows a skeleton of what is coming.
 */
export function Spinner({ size = 16, label, className }: SpinnerProps) {
  return (
    <svg
      className={cx("ui-spinner", className)}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <circle className="ui-spinner__track" cx="10" cy="10" r="8" />
      <circle cx="10" cy="10" r="8" strokeDasharray="14 50.3" />
    </svg>
  );
}
