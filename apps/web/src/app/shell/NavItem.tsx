import { createLink, type LinkComponent } from "@tanstack/react-router";
import type { AnchorHTMLAttributes, ReactNode, Ref } from "react";
import { Tooltip } from "../../ui/index.ts";
import { useMaybeShell } from "./context.ts";

interface NavAnchorProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  icon: ReactNode;
  label: string;
  ref?: Ref<HTMLAnchorElement>;
}

function NavAnchor({ icon, label, className, ...rest }: NavAnchorProps) {
  const collapsed = useMaybeShell()?.collapsed ?? false;
  const anchor = (
    <a {...rest} className={["app-nav__item", className].filter(Boolean).join(" ")}>
      {icon}
      <span className="app-nav__text">{label}</span>
    </a>
  );
  return collapsed ? (
    <Tooltip content={label} side="right">
      {anchor}
    </Tooltip>
  ) : (
    anchor
  );
}

const RouterNavAnchor = createLink(NavAnchor);

/**
 * A link in the sidebar: an icon with its words. When the sidebar shows
 * icons only, the words stay for assistive technology and show as a tooltip.
 */
export const NavItem: LinkComponent<typeof NavAnchor> = (props) => (
  <RouterNavAnchor preload="intent" {...props} />
);
