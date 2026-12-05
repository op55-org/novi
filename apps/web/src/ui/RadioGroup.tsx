import "./Choice.css";
import { type ReactNode, useId } from "react";
import { FieldSet } from "./Field.tsx";

export interface RadioOption {
  value: string;
  label: ReactNode;
  /** A few words under the label, only where the label cannot say it: "Only on a network you trust." */
  description?: ReactNode;
  disabled?: boolean;
}

export interface RadioGroupProps {
  /** What is being chosen. */
  legend: ReactNode;
  value: string | null;
  onValueChange: (value: string) => void;
  options: readonly RadioOption[];
  help?: ReactNode;
  error?: ReactNode;
  optional?: boolean;
  orientation?: "vertical" | "horizontal";
  name?: string;
  disabled?: boolean;
  required?: boolean;
}

/**
 * One choice from a few, all visible at once, each named by its label.
 * Native radio buttons: arrow keys move between them.
 */
export function RadioGroup({
  legend,
  value,
  onValueChange,
  options,
  help,
  error,
  optional,
  orientation = "vertical",
  name,
  disabled,
  required,
}: RadioGroupProps) {
  const made = useId();
  const group = name ?? made;
  const invalid = error !== undefined && error !== null && error !== false && error !== "";
  return (
    <FieldSet legend={legend} help={help} error={error} optional={optional}>
      <div className="ui-radio-group" data-orientation={orientation}>
        {options.map((option) => (
          <label
            key={option.value}
            className="ui-choice"
            data-disabled={disabled || option.disabled ? "" : undefined}
          >
            <span className="ui-choice__control">
              <input
                type="radio"
                name={group}
                value={option.value}
                checked={value === option.value}
                disabled={disabled || option.disabled}
                required={required}
                aria-invalid={invalid || undefined}
                onChange={() => onValueChange(option.value)}
              />
              <span className="ui-radio__dot" aria-hidden />
            </span>
            <span className="ui-choice__text">
              {option.label}
              {option.description ? (
                <span className="ui-choice__description">{option.description}</span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
    </FieldSet>
  );
}
