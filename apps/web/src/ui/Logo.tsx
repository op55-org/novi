import "./Logo.css";
import { cx } from "./cx.ts";

/** The mark: mimosa over the bay. Decorative; the name beside it says "Novi". */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg className={cx("ui-logo__mark", className)} viewBox="0 0 32 32" aria-hidden>
      <rect className="ui-logo__ground" width="32" height="32" rx="7" />
      <circle className="ui-logo__sun" cx="16" cy="13" r="6" />
      <path className="ui-logo__wave" d="M5 23.5c3.7-2.6 7.3-2.6 11 0s7.3 2.6 11 0" />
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
