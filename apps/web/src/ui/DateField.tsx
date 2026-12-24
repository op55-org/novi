import { isDateOnly } from "@novi/core";
import { useState } from "react";
import { TextField, type TextFieldProps } from "./TextField.tsx";

/** A calendar day, null for a deliberate blank, undefined for an unfinished date.
 * A partial edit can leave value empty without firing a change event. Read
 * at confirmation too when the control is outside a validating form. */
export function readDay(input: HTMLInputElement): string | null | undefined {
  if (input.validity.badInput || (input.value && !isDateOnly(input.value))) return undefined;
  return input.value || null;
}

/** Keep partial segments in the browser. Native form validation blocks
 * submission until they make a day or the person clears them all. */
export function DateField({
  day,
  onDayChange,
  ...props
}: Pick<
  TextFieldProps,
  "ref" | "size" | "aria-label" | "aria-describedby" | "invalid" | "disabled"
> & {
  day: string | null;
  onDayChange: (value: string | null) => void;
}) {
  const [unfinished, setUnfinished] = useState(false);
  const read = (input: HTMLInputElement) => {
    const value = readDay(input);
    setUnfinished(value === undefined);
    if (value !== undefined && (value !== day || unfinished)) onDayChange(value);
  };
  return (
    <TextField
      {...props}
      type="date"
      max="9999-12-31"
      value={unfinished ? "" : (day ?? "")}
      onChange={(event) => read(event.currentTarget)}
      onKeyUp={(event) => read(event.currentTarget)}
      onBlur={(event) => read(event.currentTarget)}
    />
  );
}
