import "./input.css";
import type { InputHTMLAttributes, ReactNode, Ref, TextareaHTMLAttributes } from "react";
import { cx } from "./cx.ts";
import { useFieldControl } from "./Field.tsx";

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  /** An icon before the text (a search field's magnifier). */
  icon?: ReactNode;
  /** Something after the text: a clear button, a unit, a shortcut. */
  end?: ReactNode;
  invalid?: boolean;
  size?: "default" | "compact";
  ref?: Ref<HTMLInputElement>;
}

/** One line of text. Takes its id, description, and validity from the `Field` around it. */
export function TextField({
  icon,
  end,
  invalid,
  size = "default",
  className,
  ...rest
}: TextFieldProps) {
  const field = useFieldControl({
    id: rest.id,
    "aria-describedby": rest["aria-describedby"],
    invalid,
    required: rest.required,
  });
  const input = { type: "text", ...rest, ...field };
  if (icon === undefined && end === undefined) {
    return <input {...input} className={cx("ui-input", className)} data-size={size} />;
  }
  return (
    <span
      className={cx("ui-input", "ui-input--affixed", className)}
      data-size={size}
      data-disabled={rest.disabled ? "" : undefined}
    >
      {icon ? (
        <span className="ui-input__icon" aria-hidden>
          {icon}
        </span>
      ) : null}
      <input {...input} />
      {end ? <span className="ui-input__end">{end}</span> : null}
    </span>
  );
}

export interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
  /** Sets it in the code face, for SQL and certificates. */
  code?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
}

/** Several lines of text. */
export function TextArea({ invalid, code, className, rows = 3, ...rest }: TextAreaProps) {
  const field = useFieldControl({
    id: rest.id,
    "aria-describedby": rest["aria-describedby"],
    invalid,
    required: rest.required,
  });
  return (
    <textarea
      {...rest}
      {...field}
      rows={rows}
      className={cx("ui-input", className)}
      data-code={code ? "" : undefined}
      spellCheck={code ? false : rest.spellCheck}
    />
  );
}
