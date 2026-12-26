import { certificatesProblem } from "@novi/connectors";
import {
  type FormControl,
  type FormSpec,
  type FormValue,
  formControlShown,
  type Json,
  NoviError,
  type SecretState,
  type SecretStates,
} from "@novi/core";
import type { SecretBinding, SecretBox } from "../platform/secret-box.ts";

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

/** What a form is told of a saved secret: whether this server can read it, and nothing of it. */
export function savedSecret(
  secrets: Pick<SecretBox, "canOpen">,
  sealed: string,
  binding: SecretBinding,
): SecretState {
  return secrets.canOpen(sealed, binding) ? { set: true } : { set: true, lost: true };
}

/**
 * What a form is told of each saved secret, by its key; `binding` gives
 * what one was sealed for. One that `given`, a form's new value, replaces
 * or clears is left out: nothing is asked of a secret that is let go.
 */
export function savedSecrets(
  secrets: Pick<SecretBox, "canOpen">,
  sealed: Readonly<Record<string, string>>,
  binding: (key: string) => SecretBinding,
  given: FormValue = {},
): SecretStates {
  return Object.fromEntries(
    Object.entries(sealed)
      .filter(([key]) => given[key] === undefined)
      .map(([key, each]) => [key, savedSecret(secrets, each, binding(key))]),
  );
}

/**
 * Refuses a form that leaves alone a saved secret this server cannot read,
 * naming it: what needs the secret could only fail.
 */
export function refuseLostSecrets(spec: FormSpec, value: FormValue, stored: SecretStates): void {
  const all = controls(spec);
  for (const control of all) {
    if (control.kind !== "secret" || value[control.key] !== undefined) continue;
    if (stored[control.key]?.lost !== true || !formControlShown(control, value, all)) continue;
    throw invalid(
      `The saved ${control.label} cannot be read with this server's secret key. Enter it again${control.required ? "" : ", or remove it"}.`,
      control.key,
    );
  }
}

/**
 * Checks `value` against `spec`. A secret `stored` says is set counts as
 * given when it is left out (an edit that leaves a saved password alone),
 * and is refused when the server cannot read it. A partial form checks
 * only what was sent. Its list checks its own prerequisites.
 */
export function checkFormValue(
  spec: FormSpec,
  value: FormValue,
  stored: SecretStates = {},
  partial = false,
): void {
  if (!partial) refuseLostSecrets(spec, value, stored);
  const all = controls(spec);
  const byKey = new Map(all.map((control) => [control.key, control]));
  for (const key of Object.keys(value)) {
    if (!byKey.has(key)) throw invalid(`The connection form has no setting "${key}".`, key);
  }
  for (const control of all) {
    const raw = value[control.key];
    if (raw === undefined || raw === null || raw === "") {
      const given =
        control.kind === "secret" && raw === undefined && stored[control.key]?.set === true;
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
