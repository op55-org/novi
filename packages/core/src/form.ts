import { z } from "zod";
import { jsonSchema } from "./types.ts";

/**
 * Forms described as data. A driver describes its connection settings this
 * way, a sign-in provider its settings, and the web app renders them all with
 * one component. Visualization settings panels use the same controls and add
 * their own (see `@novi/viz`).
 */

const controlBase = {
  /** The setting's key in the form's value. */
  key: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  /** A sentence under the control. */
  help: z.string().max(500).optional(),
  required: z.boolean().optional(),
  /** Shown only while another control has one of these values. */
  visibleWhen: z
    .strictObject({ key: z.string(), in: z.array(z.union([z.string(), z.number(), z.boolean()])) })
    .optional(),
  /** Tucked under "Advanced" until asked for. */
  advanced: z.boolean().optional(),
};

/** What a form is told of a secret setting's saved value, which it is never given. */
export const secretStateSchema = z.strictObject({
  /** Whether a value is saved. */
  set: z.boolean(),
  /**
   * True where the server cannot read the saved value: it has not the
   * secret key it was saved with. The value has to be entered again.
   */
  lost: z.boolean().optional(),
});
export type SecretState = z.infer<typeof secretStateSchema>;
/** Each secret setting's state, by its key. */
export type SecretStates = Readonly<Record<string, SecretState>>;

/** A list named by the form's owner. Only visible prerequisites must be filled. */
export const formListSchema = z.strictObject({
  list: z.string().min(1).max(64),
  requires: z.array(z.string().min(1).max(64)).max(64),
});
export type FormList = z.infer<typeof formListSchema>;

/** Names can always be typed. Several are kept one per line, optionally with a detail after a colon. */
export const listedControlSchema = formListSchema.extend({
  ...controlBase,
  kind: z.literal("listed"),
  multiple: z.boolean(),
  /** Also accept commas between names, as in a pasted list. */
  commas: z.boolean().optional(),
  /** The service treats names differing only in case as the same name. */
  ignoreCase: z.boolean().optional(),
  /** Each name takes a second field, stored as "name: detail". */
  detailLabel: z.string().min(1).max(120).optional(),
});
export type ListedControl = z.infer<typeof listedControlSchema>;

/** How the form and its owner read names. An exact list, such as schemas, needs only multiple. */
export type ListedFormat = Pick<
  ListedControl,
  "multiple" | "commas" | "detailLabel" | "ignoreCase"
>;

/** One name and the text of its own extra field, if any. */
export interface ListedRow {
  name: string;
  detail: string;
}

/** The first colon and one optional space separate a name from its detail. */
export function listedRow(format: ListedFormat, line: string): ListedRow {
  const colon = format.detailLabel ? line.indexOf(":") : -1;
  const name = colon < 0 ? line : line.slice(0, colon);
  return {
    name: format.commas || format.detailLabel ? name.trim() : name,
    detail: colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, ""),
  };
}

/** Compare names as the service does, keeping the spelling of the first one entered. */
function listedKey(format: ListedFormat, name: string): string {
  return format.ignoreCase ? name.toLowerCase() : name;
}

/** Read stored or typed text, or separate service choices. Keep each unchosen name once. */
export function listedRows(
  format: ListedFormat,
  text: string | readonly string[],
  chosen: readonly string[] = [],
): ListedRow[] {
  const seen = new Set(chosen.map((name) => listedKey(format, name)));
  const lines =
    typeof text !== "string"
      ? text
      : format.multiple
        ? text.split(format.commas ? /[\r\n,]/ : /[\r\n]/)
        : [text];
  const rows: ListedRow[] = [];
  for (const line of lines) {
    const row = listedRow(format, line);
    const key = listedKey(format, row.name);
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  return rows;
}

/** One bounded answer. A null count means the service has more but gave no total. */
export const FORM_CHOICE_LIMIT = 100;
export const FORM_CHOICE_LENGTH = 512;
export const formChoicesSchema = z.strictObject({
  choices: z
    .array(
      z
        .string()
        .min(1)
        .max(FORM_CHOICE_LENGTH)
        .refine((name) => !/[\r\n]/.test(name) && !name.includes("\0")),
    )
    .max(FORM_CHOICE_LIMIT),
  more: z.number().int().nonnegative().nullable(),
});
export type FormChoices = z.infer<typeof formChoicesSchema>;

export const formControlSchema = z.discriminatedUnion("kind", [
  listedControlSchema,
  z.strictObject({
    ...controlBase,
    kind: z.literal("text"),
    placeholder: z.string().max(200).optional(),
    default: z.string().optional(),
    multiline: z.boolean().optional(),
    /**
     * Paths of files on the server that runs Novi (one a line, when
     * `multiline`): the form shows, under it, the folders the server may
     * open files from, which the server sends with its engines.
     */
    serverPath: z.boolean().optional(),
  }),
  /**
   * A secret: a password, a key, a certificate. Stored encrypted, never sent
   * back; the form shows whether one is set and offers to replace it.
   */
  z.strictObject({
    ...controlBase,
    kind: z.literal("secret"),
    multiline: z.boolean().optional(),
    /**
     * Certificates in PEM, and nothing else: the server refuses any other
     * text, a private key above all, before it is stored.
     */
    certificates: z.boolean().optional(),
    /**
     * The fewest characters it has, blanks around it left out: the server
     * refuses fewer before they are stored.
     */
    minLength: z.number().int().positive().optional(),
  }),
  z.strictObject({
    ...controlBase,
    kind: z.literal("number"),
    min: z.number().optional(),
    max: z.number().optional(),
    integer: z.boolean().optional(),
    default: z.number().optional(),
    placeholder: z.string().max(200).optional(),
  }),
  z.strictObject({ ...controlBase, kind: z.literal("toggle"), default: z.boolean().optional() }),
  z.strictObject({
    ...controlBase,
    kind: z.literal("choice"),
    options: z
      .array(
        z.strictObject({
          value: z.union([z.string(), z.number(), z.boolean()]),
          label: z.string(),
          help: z.string().optional(),
        }),
      )
      .min(1),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  }),
]);
export type FormControl = z.infer<typeof formControlSchema>;

export const formSectionSchema = z.strictObject({
  title: z.string().max(120).optional(),
  description: z.string().max(500).optional(),
  controls: z.array(formControlSchema),
});
export type FormSection = z.infer<typeof formSectionSchema>;

export const formSpecSchema = z.strictObject({ sections: z.array(formSectionSchema) });
export type FormSpec = z.infer<typeof formSpecSchema>;

/** A form's value: settings by key. Secrets are absent from values the server sends. */
export const formValueSchema = z.record(z.string().max(64), jsonSchema);
export type FormValue = z.infer<typeof formValueSchema>;

/** The keys of a form's secret controls. */
export function secretKeys(spec: FormSpec): string[] {
  return spec.sections.flatMap((section) =>
    section.controls.filter((control) => control.kind === "secret").map((control) => control.key),
  );
}

/** Whether a control shows, taking the controlling setting's default into account. */
export function formControlShown(
  control: FormControl,
  value: FormValue,
  all: readonly FormControl[],
): boolean {
  const condition = control.visibleWhen;
  if (!condition) return true;
  const other = all.find((candidate) => candidate.key === condition.key);
  const current = value[condition.key] ?? (other && "default" in other ? other.default : undefined);
  return condition.in.some((allowed) => allowed === current);
}

/** The owner must have declared the list on a control the person can see. */
export function offeredFormList(
  spec: FormSpec,
  list: string,
  value: FormValue,
  schemas?: FormList,
): FormList | undefined {
  if (schemas?.list === list) return schemas;
  const controls = spec.sections.flatMap((section) => section.controls);
  for (const control of controls) {
    if (
      control.kind === "listed" &&
      control.list === list &&
      formControlShown(control, value, controls)
    )
      return control;
  }
  return undefined;
}

/** A stored secret counts only while the person has left it untouched, and the server can read it. */
export function canListChoices(
  spec: FormSpec,
  list: FormList,
  value: FormValue,
  stored: SecretStates = {},
): boolean {
  const controls = spec.sections.flatMap((section) => section.controls);
  return list.requires.every((key) => {
    const control = controls.find((candidate) => candidate.key === key);
    if (!control) return false;
    if (!formControlShown(control, value, controls)) return true;
    let current = value[key];
    if (current === undefined) {
      if (control.kind === "secret") return stored[key]?.set === true && !stored[key].lost;
      if ("default" in control) current = control.default;
    }
    return (
      current !== undefined &&
      current !== null &&
      (typeof current !== "string" || current.trim() !== "")
    );
  });
}
