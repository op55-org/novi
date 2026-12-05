import { type FormControl, type FormSpec, type FormValue, type Json, NoviError } from "@novi/core";

/**
 * Checking a connection form's value against the driver's `FormSpec`
 * before it is stored or used: no unknown keys, each value of its control's
 * kind and within its bounds, and every required control that is shown
 * given a value.
 */

function controls(spec: FormSpec): FormControl[] {
  return spec.sections.flatMap((section) => section.controls);
}

/** Whether a control is shown, given the other values (and their defaults). */
function shown(control: FormControl, value: FormValue, all: FormControl[]): boolean {
  if (!control.visibleWhen) return true;
  const other = all.find((candidate) => candidate.key === control.visibleWhen?.key);
  const current =
    value[control.visibleWhen.key] ?? (other && "default" in other ? other.default : undefined);
  return control.visibleWhen.in.some((allowed) => allowed === current);
}

const invalid = (message: string, key: string) =>
  new NoviError("invalid-request", message, { details: { field: key } });

function checkControl(control: FormControl, raw: Json): void {
  const label = control.label;
  switch (control.kind) {
    case "text":
    case "secret":
      if (typeof raw !== "string") throw invalid(`${label} must be text.`, control.key);
      if (raw.length > 100_000) throw invalid(`${label} is too long.`, control.key);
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
 * given (an edit that leaves a saved password alone).
 */
export function checkFormValue(
  spec: FormSpec,
  value: FormValue,
  storedSecrets: ReadonlySet<string> = new Set(),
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
      if (control.required && !given && shown(control, value, all)) {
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
