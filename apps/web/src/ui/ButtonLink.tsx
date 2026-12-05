import "./Button.css";
import { createLink, type LinkComponent } from "@tanstack/react-router";
import type { AnchorHTMLAttributes, ReactNode, Ref } from "react";
import type { ButtonVariant } from "./Button.tsx";
import { cx } from "./cx.ts";

interface ButtonAnchorProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  variant?: ButtonVariant;
  size?: "default" | "compact";
  icon?: ReactNode;
  ref?: Ref<HTMLAnchorElement>;
}

function ButtonAnchor({
  variant = "secondary",
  size = "default",
  icon,
  className,
  children,
  ...rest
}: ButtonAnchorProps) {
  return (
    <a {...rest} className={cx("ui-button", className)} data-variant={variant} data-size={size}>
      {icon}
      <span>{children}</span>
    </a>
  );
}

const RouterButtonAnchor = createLink(ButtonAnchor);

/**
 * A link to a page of the app that looks like a button: an empty state's
 * "Connect your data". Typed by the router like `Link`.
 */
export const ButtonLink: LinkComponent<typeof ButtonAnchor> = (props) => (
  <RouterButtonAnchor preload="intent" {...props} />
);
