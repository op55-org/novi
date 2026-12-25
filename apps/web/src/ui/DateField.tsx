import { isDateOnly } from "@novi/core";
import { useEffect, useRef, useState } from "react";
import { TextField, type TextFieldProps } from "./TextField.tsx";

/** A calendar day, null for a deliberate blank, undefined for an unfinished date.
 * A partial edit can leave value empty without firing a change event. Read
 * at confirmation too when the control is outside a validating form. */
export function readDay(input: HTMLInputElement): string | null | undefined {
  if (input.validity.badInput || (input.value && !isDateOnly(input.value))) return undefined;
  return input.value || null;
}

/** Keep partial segments in the browser. Native form validation blocks
 * submission until they make a day or the person clears them all. Outside a
 * form, `onUnfinished` says that what is typed is not a day, and `day` is
 * undefined for as long as that is what its caller holds. */
export function DateField({
  day,
  onDayChange,
  onUnfinished,
  onBlur,
  ...props
}: Pick<
  TextFieldProps,
  | "ref"
  | "size"
  | "aria-label"
  | "aria-describedby"
  | "invalid"
  | "disabled"
  | "onFocus"
  | "onBlur"
> & {
  day: string | null | undefined;
  onDayChange: (value: string | null) => void;
  onUnfinished?: () => void;
}) {
  const [unfinished, setUnfinished] = useState(false);
  // Given another day meanwhile (an undo), the field shows that one and not what was begun.
  const [given, setGiven] = useState(day);
  if (given !== day) {
    setGiven(day);
    if (day !== undefined) setUnfinished(false);
  }
  const partial = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (unfinished || partial.current === null) return;
    // Its value is empty already, so drawing no day writes nothing: the segments go only so.
    if (!day) partial.current.value = "";
    partial.current = null;
  }, [unfinished, day]);
  const read = (input: HTMLInputElement) => {
    const value = readDay(input);
    setUnfinished(value === undefined);
    if (value === undefined) {
      partial.current = input;
      onUnfinished?.();
    } else if (value !== day || unfinished) onDayChange(value);
  };
  return (
    <TextField
      {...props}
      type="date"
      max="9999-12-31"
      value={unfinished ? "" : (day ?? "")}
      onChange={(event) => read(event.currentTarget)}
      onKeyUp={(event) => read(event.currentTarget)}
      onBlur={(event) => {
        read(event.currentTarget);
        onBlur?.(event);
      }}
    />
  );
}
