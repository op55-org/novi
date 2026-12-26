import "./SearchField.css";
import { Search, X } from "lucide-react";
import { useRef } from "react";
import { t } from "../i18n/index.ts";
import { cx } from "./cx.ts";
import { IconButton } from "./IconButton.tsx";
import { TextField, type TextFieldProps } from "./TextField.tsx";

export interface SearchFieldProps
  extends Omit<TextFieldProps, "type" | "icon" | "end" | "ref" | "value" | "onChange"> {
  value: string;
  onValueChange: (value: string) => void;
}

/**
 * The words a list is searched by. While it holds any, it offers to clear
 * them, which leaves the keyboard in the field. Outside a `Field`, name it
 * with `aria-label`.
 */
export function SearchField({ value, onValueChange, className, ...rest }: SearchFieldProps) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <TextField
      {...rest}
      ref={input}
      type="search"
      className={cx("ui-search", "ui-list-search", className)}
      icon={<Search />}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
      end={
        value ? (
          <IconButton
            size="compact"
            label={t("Clear the search")}
            icon={<X />}
            onClick={() => {
              onValueChange("");
              // The button goes with the words, and would take the focus with it.
              input.current?.focus();
            }}
          />
        ) : undefined
      }
    />
  );
}
