import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { Button, type ButtonVariant } from "./Button.tsx";
import { Tooltip } from "./Tooltip.tsx";

export interface IconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "aria-label"> {
  /** What pressing it does, in words: read by assistive technology and shown as its tooltip. */
  label: string;
  icon: ReactNode;
  variant?: ButtonVariant;
  size?: "default" | "compact";
  loading?: boolean;
  /** A keyboard shortcut shown in the tooltip. */
  shortcut?: string;
  tooltipSide?: "top" | "right" | "bottom" | "left";
  ref?: Ref<HTMLButtonElement>;
}

/** A button that is only an icon. Its label is never optional. */
export function IconButton({
  label,
  icon,
  variant = "quiet",
  shortcut,
  tooltipSide,
  ...rest
}: IconButtonProps) {
  return (
    <Tooltip content={label} shortcut={shortcut} side={tooltipSide}>
      <Button {...rest} variant={variant} icon={icon} aria-label={label} data-icon-only="" />
    </Tooltip>
  );
}
