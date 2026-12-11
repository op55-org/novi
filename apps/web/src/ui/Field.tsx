import "./Field.css";
import { createContext, type ReactNode, useContext, useId } from "react";
import { t } from "../i18n/index.ts";

/**
 * What a control needs from the field around it: its id (which the label
 * points at) and the ids of the help and error that describe it.
 */
export interface FieldControlProps {
  id: string;
  "aria-describedby"?: string | undefined;
  "aria-invalid"?: true | undefined;
  "aria-errormessage"?: string | undefined;
  required?: boolean | undefined;
}

const FieldContext = createContext<FieldControlProps | null>(null);
const FieldLabelContext = createContext<string | undefined>(undefined);

/**
 * The id of the label of the `Field` a control is in, for what else that
 * label names: a popup the control opens. Undefined outside a field.
 */
export function useFieldLabel(): string | undefined {
  return useContext(FieldLabelContext);
}

/**
 * The props a control takes from its `Field`, if it is in one. Its own
 * props win, so a control can still be given an id.
 */
export function useFieldControl(own: {
  id?: string | undefined;
  "aria-describedby"?: string | undefined;
  invalid?: boolean | undefined;
  required?: boolean | undefined;
}): FieldControlProps {
  const field = useContext(FieldContext);
  const fallback = useId();
  const describedBy =
    [field?.["aria-describedby"], own["aria-describedby"]].filter(Boolean).join(" ") || undefined;
  const invalid = own.invalid === true || field?.["aria-invalid"] === true;
  return {
    id: own.id ?? field?.id ?? fallback,
    "aria-describedby": describedBy,
    "aria-invalid": invalid ? true : undefined,
    "aria-errormessage": invalid ? field?.["aria-errormessage"] : undefined,
    required: own.required ?? field?.required,
  };
}

export interface FieldProps {
  label: ReactNode;
  /**
   * A few words under the control, only where the format cannot be guessed
   * or a wrong value does harm ("At least 8 characters."). A label that
   * needs a sentence is the wrong label.
   */
  help?: ReactNode;
  /** What is wrong with the value and how to fix it. Marks the control invalid. */
  error?: ReactNode;
  required?: boolean;
  /** Says "Optional" beside the label, for forms where most fields are required. */
  optional?: boolean;
  /** The control's id; one is made when absent. */
  id?: string;
  className?: string;
  /** One control: a TextField, Select, Combobox, ... */
  children: ReactNode;
}

/**
 * A labelled control with its help and its error, wired together with ids
 * so assistive technology reads them with the control.
 */
export function Field({
  label,
  help,
  error,
  required,
  optional,
  id,
  className,
  children,
}: FieldProps) {
  const made = useId();
  const controlId = id ?? made;
  const labelId = `${controlId}-label`;
  const helpId = `${controlId}-help`;
  const errorId = `${controlId}-error`;
  const hasError = error !== undefined && error !== null && error !== false && error !== "";
  const control: FieldControlProps = {
    id: controlId,
    "aria-describedby":
      [hasError ? errorId : null, help ? helpId : null].filter(Boolean).join(" ") || undefined,
    "aria-invalid": hasError ? true : undefined,
    "aria-errormessage": hasError ? errorId : undefined,
    required,
  };
  return (
    <div className={["ui-field", className].filter(Boolean).join(" ")}>
      <label className="ui-field__label" htmlFor={controlId} id={labelId}>
        {label}
        {optional ? <span className="ui-field__optional">{t("Optional")}</span> : null}
      </label>
      <FieldContext.Provider value={control}>
        <FieldLabelContext.Provider value={labelId}>{children}</FieldLabelContext.Provider>
      </FieldContext.Provider>
      {hasError ? (
        <p className="ui-field__error" id={errorId}>
          {error}
        </p>
      ) : null}
      {help ? (
        <p className="ui-field__help" id={helpId}>
          {help}
        </p>
      ) : null}
    </div>
  );
}

export interface FieldSetProps {
  legend: ReactNode;
  help?: ReactNode;
  error?: ReactNode;
  optional?: boolean;
  className?: string;
  children: ReactNode;
}

/** A labelled group of controls (radio buttons, a segmented control), as a fieldset. */
export function FieldSet({ legend, help, error, optional, className, children }: FieldSetProps) {
  const id = useId();
  const hasError = error !== undefined && error !== null && error !== false && error !== "";
  return (
    <fieldset
      className={["ui-fieldset", className].filter(Boolean).join(" ")}
      aria-describedby={
        [hasError ? `${id}-error` : null, help ? `${id}-help` : null].filter(Boolean).join(" ") ||
        undefined
      }
    >
      <legend className="ui-field__label">
        {legend}
        {optional ? <span className="ui-field__optional">{t("Optional")}</span> : null}
      </legend>
      <div className="ui-field">
        {children}
        {hasError ? (
          <p className="ui-field__error" id={`${id}-error`}>
            {error}
          </p>
        ) : null}
        {help ? (
          <p className="ui-field__help" id={`${id}-help`}>
            {help}
          </p>
        ) : null}
      </div>
    </fieldset>
  );
}
