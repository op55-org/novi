import {
  type FormControl,
  type FormSpec,
  type FormValue,
  isNoviError,
  type Json,
  type SecretStates,
} from "@novi/core";
import { t } from "../i18n/index.ts";

/**
 * The rules of a `FormSpec`'s value, apart from how it is drawn: defaults,
 * which controls show, what is missing, and what is sent.
 *
 * A secret's place in the value says what to do with the stored one: absent
 * keeps it, text replaces it, and null removes it. A form never holds a
 * stored secret: the server does not send them. One the server cannot read
 * (`lost`) is not kept: it is entered again, or removed.
 */

/** Which secrets already have a stored value, as the server says. */
export type SecretsState = SecretStates;

/** Messages by control key. */
export type FormErrors = Readonly<Record<string, string>>;

/** Every control of a spec, in order. */
export function formControls(spec: FormSpec): FormControl[] {
  return spec.sections.flatMap((section) => section.controls);
}

/** Whether a control shows, given the value of the one it depends on. */
export function isVisible(control: FormControl, value: FormValue): boolean {
  if (!control.visibleWhen) return true;
  const current = value[control.visibleWhen.key];
  return control.visibleWhen.in.some((allowed) => allowed === current);
}

/**
 * The value a form starts with: what was saved, and each control's default
 * where nothing was. Secrets start absent (keep what is stored).
 */
export function initialFormValue(spec: FormSpec, saved: FormValue = {}): FormValue {
  const value: Record<string, Json> = {};
  for (const control of formControls(spec)) {
    if (control.kind === "secret") continue;
    const stored = saved[control.key];
    if (stored !== undefined) value[control.key] = stored;
    else if ("default" in control && control.default !== undefined)
      value[control.key] = control.default;
    else if (control.kind === "toggle") value[control.key] = false;
  }
  return value;
}

function isEmpty(value: Json | undefined): boolean {
  return (
    value === undefined || value === null || (typeof value === "string" && value.trim() === "")
  );
}

/**
 * What is wrong with a value, by control key: required controls left
 * empty, numbers out of bounds. Hidden controls are not checked.
 */
export function validateForm(
  spec: FormSpec,
  value: FormValue,
  secrets: SecretsState = {},
): FormErrors {
  const errors: Record<string, string> = {};
  for (const control of formControls(spec)) {
    if (!isVisible(control, value)) continue;
    const current = value[control.key];
    const label = control.label;
    if (control.kind === "secret") {
      const { set = false, lost = false } = secrets[control.key] ?? {};
      const keeping = current === undefined && set && !lost;
      if (control.required && !keeping && isEmpty(current)) {
        errors[control.key] = t("{label} is needed.", { label });
      } else if (lost && current !== null && isEmpty(current)) {
        errors[control.key] = t("Enter {label} again, or remove it.", { label });
      }
      continue;
    }
    if (control.required && control.kind !== "toggle" && isEmpty(current)) {
      errors[control.key] = t("{label} is needed.", { label });
      continue;
    }
    if (control.kind === "number" && typeof current === "number") {
      if (control.integer && !Number.isInteger(current)) {
        errors[control.key] = t("{label} must be a whole number.", { label });
      } else if (control.min !== undefined && current < control.min) {
        errors[control.key] = t("{label} must be at least {min}.", { label, min: control.min });
      } else if (control.max !== undefined && current > control.max) {
        errors[control.key] = t("{label} must be at most {max}.", { label, max: control.max });
      }
    }
  }
  return errors;
}

/**
 * The value to send: only the controls that show, with empty text left
 * out, and secrets only when they are replaced or removed. A stored secret
 * the person removed is removed even when its control was hidden after:
 * otherwise it would be kept, unseen, against what they asked.
 */
export function formValueToSubmit(spec: FormSpec, value: FormValue): FormValue {
  const out: Record<string, Json> = {};
  for (const control of formControls(spec)) {
    const current = value[control.key];
    if (control.kind === "secret" && current === null) {
      out[control.key] = null;
      continue;
    }
    if (!isVisible(control, value)) continue;
    if (current === undefined) continue;
    if (control.kind === "secret") {
      if (current === null || (typeof current === "string" && current !== ""))
        out[control.key] = current;
      continue;
    }
    if (
      typeof current === "string" &&
      current.trim() === "" &&
      (control.kind === "text" || control.kind === "listed")
    )
      continue;
    out[control.key] = current;
  }
  return out;
}

/**
 * Errors from the server's `invalid-request` answer, by control key: issues
 * whose path is `<prefix>.<key>` (`body.settings.host`).
 */
export function serverFieldErrors(details: unknown, prefix: string): FormErrors {
  const errors: Record<string, string> = {};
  if (typeof details !== "object" || details === null || !("issues" in details)) return errors;
  const issues = (details as { issues: unknown }).issues;
  if (!Array.isArray(issues)) return errors;
  for (const issue of issues) {
    if (typeof issue !== "object" || issue === null) continue;
    const { path, message } = issue as { path?: unknown; message?: unknown };
    if (typeof path !== "string" || typeof message !== "string") continue;
    if (!path.startsWith(`${prefix}.`)) continue;
    const key = path.slice(prefix.length + 1).split(".")[0];
    if (key && errors[key] === undefined) errors[key] = message;
  }
  return errors;
}

/** The same for a request that failed: none unless the server refused what was sent. */
export function refusedFields(error: unknown, prefix = "body"): FormErrors {
  return isNoviError(error) && error.code === "invalid-request"
    ? serverFieldErrors(error.details, prefix)
    : {};
}
