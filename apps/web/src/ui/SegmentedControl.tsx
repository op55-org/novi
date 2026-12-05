import "./SegmentedControl.css";
import { type ReactNode, useId } from "react";
import { cx } from "./cx.ts";

export interface SegmentedOption {
  value: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface SegmentedControlProps {
  /** What is being chosen, for assistive technology. */
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  options: readonly SegmentedOption[];
  size?: "default" | "compact";
  className?: string;
}

/**
 * Two to five options side by side, one chosen: a view, a mode, a theme.
 * Native radio buttons underneath, so arrow keys move the choice.
 */
export function SegmentedControl({
  label,
  value,
  onValueChange,
  options,
  size = "default",
  className,
}: SegmentedControlProps) {
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cx("ui-segmented", className)}
      data-size={size}
    >
      {options.map((option) => (
        <label key={option.value} className="ui-segmented__option">
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            disabled={option.disabled}
            onChange={() => onValueChange(option.value)}
          />
          {option.icon}
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  );
}
