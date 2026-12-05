import "./Notice.css";
import type { ReactNode } from "react";
import { cx } from "./cx.ts";

export interface NoticeProps {
  /**
   * `attention` for what needs a look now (in the trash); `danger` for what
   * failed; `success` for what just worked.
   */
  tone?: "attention" | "danger" | "success";
  /** What happened, first and in bold: "Sync failed". */
  title?: ReactNode;
  /** What to know or do about it, in a line. */
  children?: ReactNode;
  /** One action at its end: Restore, Connect anyway. */
  action?: ReactNode;
  /** `alert` for a failure the person just caused; `status` for one that changes on its own. */
  role?: "alert" | "status" | "note";
  className?: string;
}

/**
 * A line about now (docs/design.md, "A callout is for now"): what failed,
 * what is in the trash, what a test found. A tint, no hairline, no icon.
 * Never for how the product works.
 */
export function Notice({
  tone = "attention",
  title,
  children,
  action,
  role,
  className,
}: NoticeProps) {
  return (
    <div className={cx("ui-notice", className)} data-tone={tone} role={role}>
      <div className="ui-notice__text">
        {title ? <p className="ui-notice__title">{title}</p> : null}
        {children ? <p>{children}</p> : null}
      </div>
      {action ? <div className="ui-notice__action">{action}</div> : null}
    </div>
  );
}
