import "./Choice.css";
import type { InputHTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "./cx.ts";
import { useFieldControl } from "./Field.tsx";

export interface SwitchProps
  extends Omit<
    InputHTMLAttributes<HTMLInputElement>,
    "type" | "onChange" | "checked" | "children"
  > {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Its label, which names the setting, not the state ("Sync automatically"). */
  children?: ReactNode;
  /** A few words under the label, rarely: a label that needs a sentence is the wrong label. */
  description?: ReactNode;
  ref?: Ref<HTMLInputElement>;
}

/** A setting that is on or off. */
export function Switch({
  checked,
  onCheckedChange,
  children,
  description,
  className,
  ...rest
}: SwitchProps) {
  const field = useFieldControl({ id: rest.id, "aria-describedby": rest["aria-describedby"] });
  return (
    <label className={cx("ui-choice", className)} data-disabled={rest.disabled ? "" : undefined}>
      <span className="ui-choice__control">
        <input
          {...rest}
          {...field}
          type="checkbox"
          role="switch"
          checked={checked}
          aria-checked={checked}
          onChange={(event) => onCheckedChange(event.target.checked)}
        />
        <span className="ui-switch__track" aria-hidden>
          <span className="ui-switch__thumb" />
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
