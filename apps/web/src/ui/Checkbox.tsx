import { Check } from "lucide-react";
import { Choice, type ChoiceProps } from "./Choice.tsx";

/** A yes-or-no choice that takes effect when the form is saved. For an immediate setting, use `Switch`. */
export function Checkbox(props: ChoiceProps) {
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
