import { Choice, type ChoiceProps } from "./Choice.tsx";

/** A setting that is on or off. */
export function Switch(props: ChoiceProps) {
  return (
    <Choice
      {...props}
      role="switch"
      aria-checked={props.checked}
      mark={
        <span className="ui-switch__track" aria-hidden>
          <span className="ui-switch__thumb" />
        </span>
      }
    />
  );
}
