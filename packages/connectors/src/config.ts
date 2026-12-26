import type { FormValue } from "@novi/core";
import { certificatesProblem } from "./certificates.ts";
import { invalidSetting } from "./errors.ts";

/**
 * Reading a connection form's value. The server checks values against the
 * form before it calls a driver; these checks make each driver safe on its
 * own and give the same messages everywhere.
 */

/** A text setting, trimmed; undefined when absent or empty. */
export function textSetting(config: FormValue, key: string): string | undefined {
  const value = config[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalidSetting(`The setting "${key}" must be text.`);
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** A text setting that must be given; `message` says what to enter. */
export function requiredText(config: FormValue, key: string, message: string): string {
  const value = textSetting(config, key);
  if (value === undefined) throw invalidSetting(message);
  return value;
}

/** A secret setting, untrimmed (spaces may belong to a password); undefined when absent or empty. */
export function secretSetting(config: FormValue, key: string): string | undefined {
  const value = config[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw invalidSetting(`The setting "${key}" must be text.`);
  return value;
}

/**
 * A key or token, which has no blanks of its own: refused with those that
 * came along as it was copied. What a driver uses of a secret is what is
 * saved of it, since that is what the server knows to take out of whatever
 * a service says; so none is trimmed on its way to one. `what` names it.
 */
export function tokenSetting(config: FormValue, key: string, what: string): string | undefined {
  const value = secretSetting(config, key);
  if (value !== undefined && value !== value.trim()) {
    throw invalidSetting(`Enter ${what} without the spaces or line breaks around it.`);
  }
  return value;
}

/**
 * Certificates in PEM (a control's `certificates`), trimmed; undefined when
 * absent or empty. Refuses anything else, as the server did before it stored
 * them.
 */
export function certificatesSetting(
  config: FormValue,
  key: string,
  label: string,
): string | undefined {
  const value = textSetting(config, key);
  const problem = value === undefined ? null : certificatesProblem(value, label);
  if (problem !== null) throw invalidSetting(problem);
  return value;
}

/** A whole-number setting within bounds, or `fallback` when absent. */
export function integerSetting(
  config: FormValue,
  key: string,
  fallback: number,
  bounds: { min: number; max: number; label: string },
): number {
  const raw = config[key];
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = typeof raw === "string" ? Number(raw.trim()) : raw;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    throw invalidSetting(
      `${bounds.label} must be a whole number from ${bounds.min} to ${bounds.max}.`,
    );
  }
  return value;
}

/** One of a choice's values, or `fallback` when absent. */
export function choiceSetting<T extends string>(
  config: FormValue,
  key: string,
  options: readonly T[],
  fallback: T,
): T {
  const value = config[key];
  if (value === undefined || value === null || value === "") return fallback;
  const match = options.find((option) => option === value);
  if (match === undefined) {
    throw invalidSetting(`The setting "${key}" must be one of: ${options.join(", ")}.`);
  }
  return match;
}
