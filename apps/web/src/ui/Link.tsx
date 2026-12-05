import "./Link.css";
import { createLink, type LinkComponent } from "@tanstack/react-router";
import { ExternalLink as ExternalIcon } from "lucide-react";
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { t } from "../i18n/index.ts";
import { cx } from "./cx.ts";

interface AnchorProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  /** Inherits the text's color and shows its underline only on hover (names in lists). */
  quiet?: boolean;
  ref?: Ref<HTMLAnchorElement>;
}

function Anchor({ quiet, className, ...rest }: AnchorProps) {
  return <a {...rest} className={cx("ui-link", className)} data-quiet={quiet ? "" : undefined} />;
}

const RouterAnchor = createLink(Anchor);

/** A link to a page of the app, typed by the router: `<Link to="/collection/$id" params={{ id }}>`. */
export const Link: LinkComponent<typeof Anchor> = (props) => (
  <RouterAnchor preload="intent" {...props} />
);

/** The protocols a link from content may use. */
const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** Whether a URL is one Novi will link to: http, https, or mailto. */
export function isSafeUrl(url: string): boolean {
  try {
    return SAFE_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

export interface ExternalLinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  href: string;
  children: ReactNode;
}

/**
 * A link out of Novi, opened in a new tab. A URL that is not http, https,
 * or mailto is shown as text, never as a link.
 */
export function ExternalLink({ href, children, className, ...rest }: ExternalLinkProps) {
  if (!isSafeUrl(href)) return <span className={className}>{children}</span>;
  return (
    <a
      {...rest}
      href={href}
      className={cx("ui-link", className)}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
      <ExternalIcon className="ui-link__external" aria-hidden />
      <span className="visually-hidden">{t("(opens in a new tab)")}</span>
    </a>
  );
}

/** A button that looks like a link, for actions inside text. */
export function LinkButton({
  className,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...rest} type={type} className={cx("ui-link", className)} />;
}
