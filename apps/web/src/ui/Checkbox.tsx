import "./Choice.css";
import { Check } from "lucide-react";
import type { InputHTMLAttributes, ReactNode } from "react";
import { cx } from "./cx.ts";
import { useFieldControl } from "./Field.tsx";

export interface CheckboxProps
  extends Omit<
    InputHTMLAttributes<HTMLInputElement>,
    "type" | "onChange" | "checked" | "children"
  > {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Its label. Without one, give `aria-label`. */
  children?: ReactNode;
  /** A line under the label. */
  description?: ReactNode;
}

/** A yes-or-no choice that takes effect when the form is saved. For an immediate setting, use `Switch`. */
export function Checkbox({
  checked,
  onCheckedChange,
  children,
  description,
  className,
  ...rest
}: CheckboxProps) {
  const field = useFieldControl({ id: rest.id, "aria-describedby": rest["aria-describedby"] });
  return (
    <label className={cx("ui-choice", className)} data-disabled={rest.disabled ? "" : undefined}>
      <span className="ui-choice__control">
        <input
          {...rest}
          {...field}
          type="checkbox"
          checked={checked}
          onChange={(event) => onCheckedChange(event.target.checked)}
        />
        <span className="ui-checkbox__box" aria-hidden>
          <Check className="ui-checkbox__check" />
        </span>
      </span>
      {children || description ? (
        <span className="ui-choice__text">
          {children}
          {description ? <span className="ui-choice__description">{description}</span> : null}
        </span>
      ) : null}
    </label>
  );
}
