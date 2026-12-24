import type { FormSpec, FormValue } from "@novi/core";
import { type ConflictChange, shortValues } from "../../app/saving.tsx";
import { formControls, type SecretsState } from "../../ui/formValue.ts";

/**
 * The settings an engine or a kind of sign-in provider declares, as two
 * people change them at once.
 */

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * `mine`, made from `from`, moved onto `to`: each setting changed here
 * stays as changed, every other is as `to` has it.
 */
export function rebaseSettings(from: FormValue, mine: FormValue, to: FormValue): FormValue {
  const settings: Record<string, FormValue[string]> = { ...to };
  for (const key of new Set([...Object.keys(from), ...Object.keys(mine)])) {
    const value = mine[key];
    if (same(value, from[key])) continue;
    if (value === undefined) delete settings[key];
    else settings[key] = value;
  }
  return settings;
}

/** What a read says of declared settings. */
interface Read {
  settings: FormValue;
  secrets: SecretsState;
}

/**
 * The settings that differ between two reads, by label, each but a secret
 * with the person's value (`yours`) and theirs where they are short text.
 */
export function changedSettings(
  spec: FormSpec,
  before: Read,
  after: Read,
  yours: FormValue,
): (string | ConflictChange)[] {
  return formControls(spec).flatMap(({ key, kind, label }): (string | ConflictChange)[] => {
    if (kind === "secret") {
      // A secret is never sent back: only whether one is stored can differ.
      return before.secrets[key]?.set === after.secrets[key]?.set ? [] : [label];
    }
    if (same(before.settings[key], after.settings[key])) return [];
    return [{ label, values: shortValues(yours[key], after.settings[key]) }];
  });
}
