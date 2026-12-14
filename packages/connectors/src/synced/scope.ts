import type { FormControl, FormValue, Json } from "@novi/core";
import type { SyncedKind } from "./types.ts";

/**
 * Checks that a kind places every setting of its form: each control that
 * is not a secret changes the scope when its value changes, or is named in
 * `endsRound` (how the source signs in, or whose access it reads with), or
 * in `readsAlike` (it changes nothing read); no secret changes the scope
 * (replacing a token keeps the published copy) or is named in either. A
 * control is tried where the form shows it: with the choices its
 * `visibleWhen` asks for, and with every option of every choice.
 *
 * `syncedDriver` runs it, so a kind that forgets a setting (a region, an
 * endpoint, the tables it reads) is refused when it is registered instead
 * of mixing two accounts' data in one copy.
 *
 * @throws Error naming the kind and the control, for the kind's author.
 */
export function checkScope(kind: SyncedKind): void {
  const controls = kind.form.sections.flatMap((section) => section.controls);
  const byKey = new Map(controls.map((control) => [control.key, control]));
  const endsRound = new Set(kind.endsRound ?? []);
  const readsAlike = new Set(kind.readsAlike ?? []);
  const lists = [
    ["endsRound", endsRound],
    ["readsAlike", readsAlike],
  ] as const;
  for (const [list, keys] of lists) {
    for (const key of keys) {
      const control = byKey.get(key);
      if (control === undefined) {
        throw new Error(
          `The ${kind.id} kind names "${key}" in ${list}, which its form does not have.`,
        );
      }
      if (control.kind === "secret") {
        throw new Error(
          `The ${kind.id} kind names the secret "${key}" in ${list}: a replaced secret always ends the round, and is named nowhere.`,
        );
      }
    }
  }
  for (const key of endsRound) {
    if (readsAlike.has(key)) {
      throw new Error(
        `The ${kind.id} kind names "${key}" both as ending a round and as reading alike.`,
      );
    }
  }
  const bases = basesOf(controls);
  for (const control of controls) {
    const values = samples(control);
    const changes = shownIn(control, bases, byKey).some((base) => {
      const scopes = values.map((value) =>
        canonical(kind.scope({ ...base, [control.key]: value })),
      );
      return scopes.some((scope) => scope !== scopes[0]);
    });
    if (control.kind === "secret") {
      if (changes) {
        throw new Error(
          `The ${kind.id} kind's scope changes with the secret "${control.key}": replacing a credential must keep the copy.`,
        );
      }
      continue;
    }
    if (changes && readsAlike.has(control.key)) {
      throw new Error(
        `The ${kind.id} kind names "${control.key}" as reading alike, but its scope changes with it.`,
      );
    }
    if (!changes && !endsRound.has(control.key) && !readsAlike.has(control.key)) {
      throw new Error(
        `The ${kind.id} kind's scope does not change with "${control.key}". Add it to the scope if it changes what is read; name it in endsRound if it is how the source signs in or whose access it reads with; or in readsAlike if it changes nothing read.`,
      );
    }
  }
}

/**
 * What a round of a source's sync is begun with, as text: every setting and
 * secret of `config` but those the kind declares as reading alike, in one
 * order whatever order they were saved in. A pass begun with other text
 * ends the round (a working copy goes on only with the sign-in and settings
 * it was begun with). It holds the secrets: keep only a keyed digest of it.
 */
export function roundSettings(kind: SyncedKind, config: FormValue): string {
  const alike = new Set(kind.readsAlike ?? []);
  const kept: Record<string, Json> = {};
  for (const [key, value] of Object.entries(config)) {
    if (!alike.has(key) && value !== undefined) kept[key] = value as Json;
  }
  return canonical(kept);
}

/** The form's defaults, then each option of each choice and toggle on them. */
function basesOf(controls: readonly FormControl[]): FormValue[] {
  const defaults: FormValue = {};
  for (const control of controls) {
    const first = samples(control)[0];
    if (first !== undefined) defaults[control.key] = first;
  }
  const bases: FormValue[] = [defaults];
  for (const control of controls) {
    if (control.kind !== "choice" && control.kind !== "toggle") continue;
    for (const value of samples(control)) bases.push({ ...defaults, [control.key]: value });
  }
  return bases;
}

/** The bases with what `control`'s `visibleWhen` (and theirs, in turn) asks for set. */
function shownIn(
  control: FormControl,
  bases: readonly FormValue[],
  byKey: ReadonlyMap<string, FormControl>,
): FormValue[] {
  const conditions: { key: string; value: string | number | boolean }[] = [];
  const seen = new Set<string>();
  for (let at: FormControl | undefined = control; at?.visibleWhen; ) {
    const { key, in: values } = at.visibleWhen;
    const value = values[0];
    if (seen.has(key) || value === undefined) break;
    seen.add(key);
    conditions.push({ key, value });
    at = byKey.get(key);
  }
  return bases.map((base) => {
    const shown = { ...base };
    for (const { key, value } of conditions) shown[key] = value;
    return shown;
  });
}

/** Values to try a control with, of the kinds its form takes. */
function samples(control: FormControl): (string | number | boolean)[] {
  switch (control.kind) {
    case "choice":
      return control.options.map((option) => option.value);
    case "toggle":
      return [control.default ?? false, !(control.default ?? false)];
    case "number": {
      const low = control.min ?? 1;
      const high = control.max ?? low + 100;
      return [control.default ?? low, low, Math.min(high, low + 1), high];
    }
    case "listed":
    case "text":
    case "secret":
      return [
        ...(control.kind === "text" && control.default !== undefined ? [control.default] : []),
        "sample-one",
        "Sample-Two, sample-three",
        "https://one.example.com/first",
        "https://two.example.com/second",
      ];
  }
}

/** JSON with object keys in order, so two scopes compare by what they hold. */
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, Json>)[key] ?? null)}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
