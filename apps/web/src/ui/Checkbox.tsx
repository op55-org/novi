import { Check } from "lucide-react";
import { Choice, type ChoiceProps } from "./Choice.tsx";

export type CheckboxProps = ChoiceProps;

/** A yes-or-no choice that takes effect when the form is saved. For an immediate setting, use `Switch`. */
export function Checkbox(props: CheckboxProps) {
  return (
    <Choice
      {...props}
      mark={
        <span className="ui-checkbox__box" aria-hidden>
          <Check className="ui-checkbox__check" />
        </span>
      }
    />
  );
}
