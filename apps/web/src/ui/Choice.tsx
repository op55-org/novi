import "./Choice.css";
import type { InputHTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "./cx.ts";
import { useFieldControl } from "./Field.tsx";

export interface ChoiceProps
  extends Omit<
    InputHTMLAttributes<HTMLInputElement>,
    "type" | "onChange" | "checked" | "children"
  > {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Its label, which names the setting, not the state ("Sync automatically"). Without one, give `aria-label`. */
  children?: ReactNode;
  /** A few words under the label, rarely: a label that needs a sentence is the wrong label. */
  description?: ReactNode;
  ref?: Ref<HTMLInputElement>;
}

/** What is on or off, with its label: a native checkbox drawn over by the `mark` of `Checkbox` or `Switch`. */
export function Choice({
  mark,
  checked,
  onCheckedChange,
  children,
  description,
  className,
  ...rest
}: ChoiceProps & { mark: ReactNode }) {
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
        {mark}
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
