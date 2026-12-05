import "./Logo.css";
import { cx } from "./cx.ts";

/**
 * The mark: a stair step with a mimosa ball in its notch. Decorative; the
 * name beside it says "Novi".
 *
 * One drawing serves every size. It fills a 16-unit square: the step's arms
 * are half of it, so at any even size their edges are whole pixels.
 * docs/design.md ("Logo") has the construction.
 */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg className={cx("ui-logo__mark", className)} viewBox="0 0 16 16" aria-hidden>
      <path
        className="ui-logo__step"
        d="M9.5 0h5A1.5 1.5 0 0 1 16 1.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 0 14.5v-5A1.5 1.5 0 0 1 1.5 8h5.75A.75.75 0 0 0 8 7.25V1.5A1.5 1.5 0 0 1 9.5 0z"
      />
      <circle className="ui-logo__ball" cx="3.5" cy="3.5" r="3.5" />
    </svg>
  );
}

/** The mark and the site's name. */
export function Logo({
  name = "Novi",
  showName = true,
  className,
}: {
  name?: string;
  showName?: boolean;
  className?: string;
}) {
  return (
    <span className={cx("ui-logo", className)}>
      <LogoMark />
      {showName ? <span>{name}</span> : <span className="visually-hidden">{name}</span>}
    </span>
  );
}
