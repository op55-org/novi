import { z } from "zod";
import { defineRoute } from "../route.ts";
import { jsonSchema, timeUnitSchema, timeZoneSchema, weekStartSchema } from "../types.ts";
import { baseMapSchema } from "./base-map.ts";
import { entityNameSchema } from "./common.ts";

/** Instance settings an administrator may change while the server runs. */

/** The longest any record is kept for, in days, short of keeping all of it. */
export const MAX_KEPT_DAYS = 36_500;
/** The shortest the audit trail is kept for, in days. */
export const MIN_AUDIT_KEPT_DAYS = 30;

/** How many days the record of each run of a question is kept; null keeps every one. */
export const runsKeptDaysSchema = z.number().int().min(1).max(MAX_KEPT_DAYS).nullable();
/** How many days the audit trail is kept, at least 30; null keeps all of it. */
export const auditKeptDaysSchema = z
  .number()
  .int()
  .min(MIN_AUDIT_KEPT_DAYS)
  .max(MAX_KEPT_DAYS)
  .nullable();

/** What the trash is offered to keep things for when an administrator has it empty itself. */
export const SUGGESTED_TRASH_KEPT_DAYS = 30;
/**
 * How many days something stays in the trash before Novi deletes it for
 * good; null, as a new installation starts, for as long as nobody deletes it.
 */
export const trashKeptDaysSchema = z.number().int().min(1).max(MAX_KEPT_DAYS).nullable();

/** The units of the period a large table opens on: the builder's own, of a day or longer. */
const largeTableUnitSchema = timeUnitSchema.exclude(["minute", "hour"]);

/**
 * The most of each unit a large table opens on: about a hundred years, and
 * of days as many as a relative period may hold. A period of any of them
 * starts after 1900, the first year every engine holds a date and time of
 * (ClickHouse's begin there), so a question that opens on it runs.
 */
export const LARGE_TABLE_PERIOD_LIMITS: {
  readonly [U in z.infer<typeof largeTableUnitSchema>]: number;
} = { day: 10_000, week: 5_200, month: 1_200, quarter: 400, year: 100 };

/**
 * How many rows a table has, by its engine's estimate, before Novi counts
 * it as large; null counts none.
 */
export const largeTableRowsSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable();

/**
 * The period a question started on a large table opens on: this many whole
 * units before the current one, and the current one, so it stays recent.
 * Each unit has its own limit (`LARGE_TABLE_PERIOD_LIMITS`).
 */
export const largeTablePeriodSchema = z
  .strictObject({ amount: z.number().int().min(1), unit: largeTableUnitSchema })
  .superRefine(({ amount, unit }, context) => {
    const limit = LARGE_TABLE_PERIOD_LIMITS[unit];
    if (amount <= limit) return;
    context.addIssue({
      code: "custom",
      path: ["amount"],
      message: `At most ${limit} ${unit}s.`,
    });
  });
export type LargeTablePeriod = z.infer<typeof largeTablePeriodSchema>;

export const instanceSettingsSchema = z.strictObject({
  /** The base map offered to every viewer, off when null. */
  baseMap: baseMapSchema.nullable(),
  /** The name in the browser's title and on the sign-in page. */
  siteName: z.string(),
  /** The zone reports are computed in when neither the query nor its data source names one. */
  reportTimeZone: z.string(),
  /** The day weeks start on, 0 for Sunday to 6 for Saturday. */
  weekStart: weekStartSchema,
  /** Days a run's record (`query_executions`) is kept; null keeps every one. */
  runsKeptDays: runsKeptDaysSchema,
  /** Days an event of the audit trail is kept; null keeps all of it. */
  auditKeptDays: auditKeptDaysSchema,
  /** Days something stays in the trash before it is deleted for good; null keeps everything. */
  trashKeptDays: trashKeptDaysSchema,
  /**
   * The rows from which a table is large; null when none is (see `newQuery`
   * in `@novi/query`). Only administrators read it (`settingsReadSchema`).
   */
  largeTableRows: largeTableRowsSchema,
  /** The period a question started on a large table opens on. */
  largeTablePeriod: largeTablePeriodSchema,
});
export type InstanceSettings = z.infer<typeof instanceSettingsSchema>;

/**
 * Whether each instance setting holds a secret. The audit trail records a
 * secret one as changed and never its value, old or new; any other with
 * the value it had and the one it was given. Every setting is named here,
 * so one added to the schema is declared one or the other.
 */
export const INSTANCE_SETTING_SECRETS: { readonly [K in keyof InstanceSettings]: boolean } = {
  baseMap: false,
  siteName: false,
  reportTimeZone: false,
  weekStart: false,
  runsKeptDays: false,
  auditKeptDays: false,
  trashKeptDays: false,
  largeTableRows: false,
  largeTablePeriod: false,
};

/**
 * One setting of `names` an update changed, as the audit trail records it
 * (each of an event's `changed`): what it was and what it became, or, for
 * one its settings declare a secret, that it changed. Every group of
 * settings whose changes are recorded (the instance's, the agents') is
 * recorded so, each with its own declaration of secrets.
 */
export function settingChangeSchemaOf<const K extends string>(names: readonly [K, ...K[]]) {
  const setting = z.enum(names);
  return z.union([
    z.strictObject({ setting, from: jsonSchema, to: jsonSchema }),
    z.strictObject({ setting, secret: z.literal(true) }),
  ]);
}

/** One instance setting an update changed (the `changed` of a `settings.update` event). */
export const settingChangeSchema = settingChangeSchemaOf(
  Object.keys(INSTANCE_SETTING_SECRETS) as [keyof InstanceSettings, ...(keyof InstanceSettings)[]],
);
export type SettingChange = z.infer<typeof settingChangeSchema>;

/** What a new installation starts with. */
export const DEFAULT_INSTANCE_SETTINGS: InstanceSettings = {
  baseMap: null,
  siteName: "Novi",
  reportTimeZone: "UTC",
  weekStart: 1,
  runsKeptDays: 90,
  auditKeptDays: 730,
  trashKeptDays: null,
  // Reading ten million rows whole takes the slowest engine measured a second or two
  // (docs/architecture.md, "Proving it"); past that, opening a table is worth a period.
  largeTableRows: 10_000_000,
  // Long enough to show weeks and a month-end. Its 31 days are in one to three of the partitions
  // of a table kept by month: all in July on the 31st, and from 30 January on 1 March.
  largeTablePeriod: { amount: 30, unit: "day" },
};

/**
 * What the server holds people's work to, which pages say: set where the
 * server is started (`docs/running.md`), not changed here.
 */
export const instanceLimitsSchema = z.strictObject({
  /** The most rows a download writes. */
  downloadRows: z.number().int().min(1),
  /** About the most bytes a download reads of its answer. */
  downloadBytes: z.number().int().min(1),
  /** About the most bytes one row of a download holds: its file ends before a larger one. */
  downloadRowBytes: z.number().int().min(1),
  /** How long a download may take, in milliseconds: past it, its file breaks. */
  downloadMs: z.number().int().min(1),
  /**
   * The most values (rows times columns) the inputs of one question over
   * several data sources hand, together, to the step that combines them.
   */
  combineValues: z.number().int().min(1),
});
export type InstanceLimits = z.infer<typeof instanceLimitsSchema>;

/**
 * The settings with the revision an update must name, and the server's
 * limits. Every update raises the revision; an update naming an older one
 * is refused with `conflict`, so two administrators cannot silently undo
 * each other's changes. An administrator's to read: anyone else reads
 * `settingsReadSchema`.
 */
export const settingsAdministeredSchema = z.strictObject({
  ...instanceSettingsSchema.shape,
  revision: z.number().int().min(0),
  limits: instanceLimitsSchema,
});
export type SettingsAdministered = z.infer<typeof settingsAdministeredSchema>;

/**
 * The settings as everyone who is signed in reads them: without the rows
 * from which a table is large, which would say how many rows a table has
 * to people who are told only that it is large (`TableMetadata.large`).
 */
export const settingsReadSchema = settingsAdministeredSchema.omit({ largeTableRows: true });
export type SettingsRead = z.infer<typeof settingsReadSchema>;

/** What everyone reads of the settings an administrator reads. */
export function settingsForEveryone({
  largeTableRows: _administrators,
  ...read
}: SettingsAdministered): SettingsRead {
  return read;
}

export const settingsRoutes = {
  baseMap: defineRoute({
    method: "GET",
    path: "/api/v1/settings/base-map",
    access: "public",
    response: instanceSettingsSchema.pick({ baseMap: true }),
    summary: "The base map available to viewers, including those without a session.",
  }),
  get: defineRoute({
    method: "GET",
    path: "/api/v1/settings",
    response: settingsReadSchema,
    summary:
      "The instance's settings, but those only administrators read, with the revision they are at, and the limits the server holds work to.",
  }),
  administer: defineRoute({
    method: "GET",
    path: "/api/v1/settings/all",
    access: "admin",
    response: settingsAdministeredSchema,
    summary:
      "Every setting of the instance, for changing them, with the revision they are at, and the limits the server holds work to.",
  }),
  release: defineRoute({
    method: "GET",
    path: "/api/v1/settings/release",
    access: "admin",
    response: z.strictObject({ release: z.string() }),
    summary: "Which release of Novi the server that answers is.",
  }),
  update: defineRoute({
    method: "PATCH",
    path: "/api/v1/settings",
    access: "admin",
    body: z.strictObject({
      /** The revision read; refused with `conflict` when someone changed the settings since. */
      revision: z.number().int().min(0),
      baseMap: baseMapSchema.nullable().optional(),
      siteName: entityNameSchema.optional(),
      reportTimeZone: timeZoneSchema.optional(),
      weekStart: weekStartSchema.optional(),
      runsKeptDays: runsKeptDaysSchema.optional(),
      auditKeptDays: auditKeptDaysSchema.optional(),
      trashKeptDays: trashKeptDaysSchema.optional(),
      largeTableRows: largeTableRowsSchema.optional(),
      largeTablePeriod: largeTablePeriodSchema.optional(),
    }),
    response: settingsAdministeredSchema,
    summary:
      "Changes the settings given, leaving the others. Refused with `conflict` when someone changed them since `revision`.",
  }),
};
