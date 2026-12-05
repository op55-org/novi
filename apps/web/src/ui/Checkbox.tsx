import "./Choice.css";
import { Check, Minus } from "lucide-react";
import { type InputHTMLAttributes, type ReactNode, type Ref, useEffect, useRef } from "react";
import { cx } from "./cx.ts";
import { useFieldControl } from "./Field.tsx";

export interface CheckboxProps
  extends Omit<
    InputHTMLAttributes<HTMLInputElement>,
    "type" | "onChange" | "checked" | "children"
  > {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Shown as a dash: some of what it stands for is checked (a "select all" box). */
  indeterminate?: boolean;
  /** Its label. Without one, give `aria-label`. */
  children?: ReactNode;
  /** A line under the label. */
  description?: ReactNode;
  invalid?: boolean;
  ref?: Ref<HTMLInputElement>;
}

/** A yes-or-no choice that takes effect when the form is saved. For an immediate setting, use `Switch`. */
export function Checkbox({
  checked,
  onCheckedChange,
  indeterminate = false,
  children,
  description,
  invalid,
  className,
  ref,
  ...rest
}: CheckboxProps) {
  const field = useFieldControl({
    id: rest.id,
    "aria-describedby": rest["aria-describedby"],
    invalid,
  });
  const own = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (own.current) own.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label className={cx("ui-choice", className)} data-disabled={rest.disabled ? "" : undefined}>
      <span className="ui-choice__control">
        <input
          {...rest}
          {...field}
          ref={(node) => {
            own.current = node;
            if (typeof ref === "function") ref(node);
            else if (ref) ref.current = node;
          }}
          type="checkbox"
          checked={checked}
          aria-checked={indeterminate ? "mixed" : undefined}
          onChange={(event) => onCheckedChange(event.target.checked)}
        />
        <span className="ui-checkbox__box" aria-hidden>
          <Check className="ui-checkbox__check" />
          <Minus className="ui-checkbox__dash" />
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
