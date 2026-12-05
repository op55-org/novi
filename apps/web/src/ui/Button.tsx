import "./Button.css";
import { Slot } from "radix-ui";
import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "./cx.ts";
import { Spinner } from "./Spinner.tsx";

export type ButtonVariant = "primary" | "secondary" | "quiet" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** `primary` for the one obvious next step; `danger` only for what destroys. */
  variant?: ButtonVariant;
  /** `compact` (28 px) in toolbars and table rows. */
  size?: "default" | "compact";
  /** An icon before the label. */
  icon?: ReactNode;
  /** An icon after the label (a menu's chevron). */
  iconAfter?: ReactNode;
  /**
   * Shows a spinner in place of the label and ignores presses, keeping the
   * button focusable so focus is not lost while the action runs.
   */
  loading?: boolean;
  /** Renders the child element (a link) with the button's look. */
  asChild?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

/**
 * A button that says what happens: "Save question", "Move to trash". Its
 * label is the action, in sentence case.
 */
export function Button({
  variant = "secondary",
  size = "default",
  icon,
  iconAfter,
  loading = false,
  asChild = false,
  className,
  children,
  type = "button",
  disabled,
  onClick,
  ...rest
}: ButtonProps) {
  const props = {
    ...rest,
    className: cx("ui-button", className),
    "data-variant": variant,
    "data-size": size,
    "aria-busy": loading || undefined,
    "aria-disabled": loading || undefined,
    onClick: loading ? undefined : onClick,
  };
  if (asChild) {
    return (
      <Slot.Root {...props}>
        {icon}
        <Slot.Slottable>{children}</Slot.Slottable>
        {iconAfter}
      </Slot.Root>
    );
  }
  return (
    <button {...props} type={type} disabled={disabled}>
      {icon}
      {children === undefined ? null : <span>{children}</span>}
      {iconAfter}
      {loading ? (
        <span className="ui-button__spinner">
          <Spinner />
        </span>
      ) : null}
    </button>
  );
}
