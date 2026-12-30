import { isDeepStrictEqual } from "node:util";
import {
  type BaseMap,
  baseMapSchema,
  DEFAULT_INSTANCE_SETTINGS,
  INSTANCE_SETTING_SECRETS,
  type InstanceLimits,
  type InstanceSettings,
  idSchema,
  instanceSettingsSchema,
  type Json,
  NoviError,
  type SettingChange,
  type SettingsAdministered,
  tileAddressIssues,
  timeZoneSchema,
  trashKeptDaysSchema,
} from "@novi/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Config } from "../config.ts";
import { inWrittenIds } from "../db/arrays.ts";
import type { Database, Executor } from "../db/database.ts";
import { settings } from "../db/schema.ts";

/**
 * Instance settings, stored by key in `settings`. A key that is absent has
 * its default, so a new installation needs no rows.
 */

/** The keys of the settings an administrator changes, by their name in `InstanceSettings`. */
const KEYS: Record<keyof InstanceSettings, string> = {
  baseMap: "base-map",
  siteName: "site-name",
  reportTimeZone: "report-time-zone",
  weekStart: "week-start",
  runsKeptDays: "runs-kept-days",
  auditKeptDays: "audit-kept-days",
  trashKeptDays: "trash-kept-days",
  largeTableRows: "large-table-rows",
  largeTablePeriod: "large-table-period",
};

/** Bumped each time the content grants are replaced (see the permissions screens). */
export const CONTENT_GRANTS_REVISION = "content-grants-revision";

/** Bumped each time an administrator changes the instance settings. */
const SETTINGS_REVISION = "settings-revision";

/** The map available without sign-in, read together with its image policy. */
export async function readBaseMap(db: Executor, config: Config): Promise<BaseMap | null> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, KEYS.baseMap));
  if (row?.value == null) return null;
  const parsed = baseMapSchema.safeParse(row.value);
  return parsed.success &&
    tileAddressIssues(parsed.data, [], config.baseMapLoopbackHttp).length === 0
    ? parsed.data
    : null;
}

// An unreadable tile source must not change retention or the reporting zone.
const storedSettings = instanceSettingsSchema.extend({
  baseMap: baseMapSchema.nullable().catch(null),
});

/** Recover the effective instant when a server starts with outstanding calendar changes. */
export async function savedReportZone(db: Executor) {
  const [row] = await db
    .select({ zone: settings.value, at: settings.updatedAt })
    .from(settings)
    .where(eq(settings.key, KEYS.reportTimeZone));
  return row && { zone: timeZoneSchema.parse(row.zone), at: row.at };
}

/** The instance's settings with defaults for absent keys. */
export async function readInstanceSettings(executor: Executor): Promise<InstanceSettings> {
  const rows = await executor
    .select()
    .from(settings)
    .where(inArray(settings.key, Object.values(KEYS)));
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const merged: Record<string, Json> = { ...DEFAULT_INSTANCE_SETTINGS };
  for (const [name, key] of Object.entries(KEYS)) {
    const value = byKey.get(key);
    if (value !== undefined) merged[name] = value;
  }
  const parsed = storedSettings.safeParse(merged);
  return parsed.success ? parsed.data : DEFAULT_INSTANCE_SETTINGS;
}

/**
 * How many days the trash keeps things now, null for as long as nobody
 * deletes them, held until the transaction ends: a save that changes it
 * waits, so once it is answered nothing is deleted by the days before it.
 */
export async function holdTrashKeptDays(tx: Executor): Promise<number | null> {
  const [row] = await tx
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, KEYS.trashKeptDays))
    .for("share");
  const read = trashKeptDaysSchema.safeParse(row?.value);
  return read.success ? read.data : null;
}

/**
 * The settings with the revision they are at, read as of one moment (a
 * read-only transaction at repeatable read), so an update naming that
 * revision cannot undo a change its reader never saw; with `limits`, the
 * server's, as it holds work to them. Every one of them, which only an
 * administrator is given (`settingsForEveryone` for anyone else).
 */
export function readSettings(db: Database, limits: InstanceLimits): Promise<SettingsAdministered> {
  return db.transaction(
    async (tx) => ({
      ...(await readInstanceSettings(tx)),
      revision: await readCounter(tx, SETTINGS_REVISION),
      limits,
    }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * Changes the settings given, naming the revision they were read at, and
 * raises it. Refused with `conflict` when someone changed them since.
 * Returns each setting whose value it changed, as the audit trail records
 * it (`changedSettings`).
 */
export async function updateSettings(
  executor: Executor,
  config: Config,
  request: URL,
  input: { revision: number } & Partial<InstanceSettings>,
  by: { userId: string | null; at: Date },
): Promise<SettingChange[]> {
  const { revision, ...changes } = input;
  if (changes.baseMap) {
    const sites = [request, new URL(config.site.origin)];
    const issues = tileAddressIssues(changes.baseMap, sites, config.baseMapLoopbackHttp).map(
      ({ field, message }) => ({ path: `body.baseMap.${field}`, message }),
    );
    if (issues[0]) {
      throw new NoviError("invalid-request", issues[0].message, { details: { issues } });
    }
  }
  if (!(await bumpCounter(executor, SETTINGS_REVISION, revision, by.at))) {
    throw new NoviError(
      "conflict",
      "Someone changed the settings while you were editing. Reload them and make your changes again.",
    );
  }
  // Read after raising the revision: whoever raises it next waits for this transaction.
  const before = await readInstanceSettings(executor);
  await writeInstanceSettings(executor, changes, by);
  return changedSettings(before, changes, INSTANCE_SETTING_SECRETS);
}

/** A setting's change: both values, or only its name, where it is a secret. */
type Changed<Name> = { setting: Name; from: Json; to: Json } | { setting: Name; secret: true };

/**
 * The rule every group of settings whose changes the audit trail records
 * follows: each setting `secrets` names that `changes` gives a value
 * other than the one it had (compared whole, so a budget changed in one
 * part is changed), with both values, or only its name where `secrets`
 * says it is one, so neither value of a secret is written anywhere this
 * is passed. The values are JSON: settings are stored as JSON.
 */
export function changedSettings<S extends { [K in keyof S]: Json }>(
  before: S,
  changes: Partial<S>,
  secrets: { readonly [K in keyof S]: boolean },
): Changed<keyof S & string>[] {
  const changed: Changed<keyof S & string>[] = [];
  for (const setting of Object.keys(secrets) as (keyof S & string)[]) {
    const to = changes[setting];
    const from = before[setting];
    if (to === undefined || isDeepStrictEqual(from, to)) continue;
    changed.push(secrets[setting] ? { setting, secret: true } : { setting, from, to });
  }
  return changed;
}

export async function writeInstanceSettings(
  executor: Executor,
  changes: Partial<InstanceSettings>,
  by: { userId: string | null; at: Date },
): Promise<void> {
  for (const [name, value] of Object.entries(changes)) {
    if (value !== undefined) {
      await writeSetting(executor, KEYS[name as keyof InstanceSettings], value, by);
    }
  }
}

/** Writes what `settings` holds under a key, whether it held anything before. */
export async function writeSetting(
  executor: Executor,
  key: string,
  given: Json,
  by: { userId: string | null; at: Date },
): Promise<void> {
  // A setting's null ("keep everything") is JSON's null; a parameter of null would be SQL's.
  const value = given === null ? sql`'null'::jsonb` : given;
  const set = { value, updatedAt: by.at, updatedBy: by.userId };
  await executor
    .insert(settings)
    .values({ key, ...set })
    .onConflictDoUpdate({ target: settings.key, set });
}

/** Where the trash emptying itself goes on from; not a setting anyone changes. */
const TRASH_PLACE = "trash-place";

/**
 * How far through the trash its emptying has come, so that what it cannot
 * delete never keeps it from what was put there later: the last thing it
 * looked at that is still there, by when it was put there (as the database
 * writes it, to the microsecond) and its id.
 */
const trashPlaceSchema = z.strictObject({ at: z.string(), id: idSchema });
export type TrashPlace = z.infer<typeof trashPlaceSchema>;

/** Null to begin with the oldest, as it does when it has been through everything. */
export async function readTrashPlace(executor: Executor): Promise<TrashPlace | null> {
  const [row] = await executor.select().from(settings).where(eq(settings.key, TRASH_PLACE));
  const read = trashPlaceSchema.safeParse(row?.value);
  return read.success ? read.data : null;
}

export async function writeTrashPlace(
  executor: Executor,
  place: TrashPlace | null,
  at: Date,
): Promise<void> {
  if (place === null) {
    await executor.delete(settings).where(eq(settings.key, TRASH_PLACE));
    return;
  }
  await executor
    .insert(settings)
    .values({ key: TRASH_PLACE, value: place, updatedAt: at })
    .onConflictDoUpdate({ target: settings.key, set: { value: place, updatedAt: at } });
}

/** Lets go of the place where it is one of these, which are being deleted. */
export async function leaveTrashPlace(tx: Executor, ids: readonly string[]): Promise<void> {
  await tx
    .delete(settings)
    .where(and(eq(settings.key, TRASH_PLACE), inWrittenIds(sql`${settings.value}->>'id'`, ids)));
}

/** A counter kept in `settings`; 0 when absent. */
export async function readCounter(executor: Executor, key: string): Promise<number> {
  const [row] = await executor.select().from(settings).where(eq(settings.key, key));
  return typeof row?.value === "number" ? row.value : 0;
}

/**
 * Raises a counter by one, whatever it is: for a change that names no
 * revision, such as a deletion. Changes at the same time each raise it by one of
 * their own, so no two states of what it counts share a number.
 */
export async function raiseCounter(executor: Executor, key: string, at: Date): Promise<void> {
  await executor
    .insert(settings)
    .values({ key, value: 1, updatedAt: at })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: sql`to_jsonb((${settings.value})::int + 1)`, updatedAt: at },
    });
}

/**
 * Raises a counter from `expected` by one, or returns false when it is no
 * longer `expected` (someone else raised it first), which the caller must
 * refuse its change for: for a save, which names the revision it was
 * started from. Any other change uses `raiseCounter`.
 */
export async function bumpCounter(
  executor: Executor,
  key: string,
  expected: number,
  at: Date,
): Promise<boolean> {
  if (expected === 0) {
    const inserted = await executor
      .insert(settings)
      .values({ key, value: 1, updatedAt: at })
      .onConflictDoNothing()
      .returning({ key: settings.key });
    if (inserted.length > 0) return true;
  }
  const updated = await executor
    .update(settings)
    .set({ value: expected + 1, updatedAt: at })
    .where(sql`${settings.key} = ${key} and ${settings.value} = ${JSON.stringify(expected)}::jsonb`)
    .returning({ key: settings.key });
  return updated.length > 0;
}

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

/** Whether single sign-on is required: `true` stops passwords and their links for everyone. */
const SIGN_IN_REQUIRED = "sign-in-required";

/** Bumped each time an administrator changes the sign-in settings. */
export const SIGN_IN_SETTINGS_REVISION = "sign-in-settings-revision";

/** Whether single sign-on is required; false on an installation that never said. */
export async function readSignInRequired(executor: Executor): Promise<boolean> {
  const [row] = await executor.select().from(settings).where(eq(settings.key, SIGN_IN_REQUIRED));
  return row?.value === true;
}

/**
 * Requires single sign-on, or stops, naming the revision the settings were
 * read at. Refused with `conflict` when someone changed them since. The
 * caller decides first whether the change is allowed.
 */
export async function writeSignInRequired(
  executor: Executor,
  input: { revision: number; required: boolean },
  by: { userId: string; at: Date },
): Promise<void> {
  if (!(await bumpCounter(executor, SIGN_IN_SETTINGS_REVISION, input.revision, by.at))) {
    throw new NoviError(
      "conflict",
      "Someone changed the sign-in settings while you were looking. Reload them and try again.",
    );
  }
  await writeSetting(executor, SIGN_IN_REQUIRED, input.required, by);
}
