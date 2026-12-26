import { certificatesProblem } from "@novi/connectors";
import {
  type FormControl,
  type FormSpec,
  type FormValue,
  formControlShown,
  type Json,
  NoviError,
} from "@novi/core";

/**
 * Checking a connection form's value against the driver's `FormSpec`
 * before it is stored or used: no unknown keys, each value of its control's
 * kind and within its bounds, a secret as long as one of its kind is,
 * certificates that are certificates and hold no private key, and every
 * required control that is shown given a value.
 */

function controls(spec: FormSpec): FormControl[] {
  return spec.sections.flatMap((section) => section.controls);
}

const invalid = (message: string, key: string) =>
  new NoviError("invalid-request", message, { details: { field: key } });

function checkControl(control: FormControl, raw: Json): void {
  const label = control.label;
  switch (control.kind) {
    case "listed":
    case "text":
    case "secret":
      if (typeof raw !== "string") throw invalid(`${label} must be text.`, control.key);
      if (raw.length > 100_000) throw invalid(`${label} is too long.`, control.key);
      if (control.kind === "secret" && control.certificates === true) {
        const problem = certificatesProblem(raw, label);
        if (problem !== null) throw invalid(problem, control.key);
      }
      if (control.kind === "secret" && raw.trim().length < (control.minLength ?? 0)) {
        throw invalid(
          `${label} is too short: it has at least ${control.minLength} characters. Copy all of it.`,
          control.key,
        );
      }
      return;
    case "number":
      if (typeof raw !== "number" || !Number.isFinite(raw))
        throw invalid(`${label} must be a number.`, control.key);
      if (control.integer && !Number.isInteger(raw))
        throw invalid(`${label} must be a whole number.`, control.key);
      if (control.min !== undefined && raw < control.min)
        throw invalid(`${label} must be at least ${control.min}.`, control.key);
      if (control.max !== undefined && raw > control.max)
        throw invalid(`${label} must be at most ${control.max}.`, control.key);
      return;
    case "toggle":
      if (typeof raw !== "boolean") throw invalid(`${label} must be on or off.`, control.key);
      return;
    case "choice":
      if (!control.options.some((option) => option.value === raw)) {
        throw invalid(`${label} must be one of the listed choices.`, control.key);
      }
      return;
  }
}

/**
 * Checks `value` against `spec`. Secrets listed in `storedSecrets` count as
 * given (an edit that leaves a saved password alone). A partial form checks
 * only what was sent. Its list checks its own prerequisites.
 */
export function checkFormValue(
  spec: FormSpec,
  value: FormValue,
  storedSecrets: ReadonlySet<string> = new Set(),
  partial = false,
): void {
  const all = controls(spec);
  const byKey = new Map(all.map((control) => [control.key, control]));
  for (const key of Object.keys(value)) {
    if (!byKey.has(key)) throw invalid(`The connection form has no setting "${key}".`, key);
  }
  for (const control of all) {
    const raw = value[control.key];
    if (raw === undefined || raw === null || raw === "") {
      const given =
        control.kind === "secret" && raw === undefined && storedSecrets.has(control.key);
      if (!partial && control.required && !given && formControlShown(control, value, all)) {
        throw invalid(`${control.label} is needed.`, control.key);
      }
      continue;
    }
    checkControl(control, raw);
  }
}

/** The form's secret keys and the others, for storing them apart. */
export function splitSecrets(
  spec: FormSpec,
  value: FormValue,
): { settings: FormValue; secrets: Record<string, string | null> } {
  const secretKeys = new Set(
    controls(spec)
      .filter((control) => control.kind === "secret")
      .map((control) => control.key),
  );
  const settings: FormValue = {};
  const secrets: Record<string, string | null> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (secretKeys.has(key)) {
      if (raw === null || raw === "") secrets[key] = null;
      else if (typeof raw === "string") secrets[key] = raw;
    } else {
      settings[key] = raw;
    }
  }
  return { settings, secrets };
}

/** The keys of a form's secret controls. */
export function secretControlKeys(spec: FormSpec): string[] {
  return controls(spec)
    .filter((control) => control.kind === "secret")
    .map((control) => control.key);
}
