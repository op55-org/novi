import { type Json, NoviError } from "@novi/core";
import type { StoredSettings, VisualizationImplementation } from "./contracts.ts";

/**
 * The versions of a visualization's stored settings. An implementation
 * declares the version it reads (`settingsVersion`, 1 where it says
 * nothing); settings are stored with the version they were written at,
 * left out for 1, so settings saved before there were versions read as 1.
 * Older settings are brought up through the implementation's steps
 * (`upgrades`) before they are read; newer ones are not read at all.
 */

/** What a drawing of settings from a newer version says, in English. */
export const NEWER_SETTINGS =
  "This chart was made by a newer version of Novi. Update Novi to draw it.";

/** The version of the settings an implementation reads: 1 where it says nothing. */
export function settingsVersionOf(
  implementation: Pick<VisualizationImplementation, "settingsVersion">,
): number {
  return implementation.settingsVersion ?? 1;
}

/** The version to store settings at for an implementation: undefined for 1, which is not stored. */
export function storedVersionOf(
  implementation: Pick<VisualizationImplementation, "settingsVersion">,
): number | undefined {
  const version = settingsVersionOf(implementation);
  return version === 1 ? undefined : version;
}

/** Whether settings stored at `version` were written by a newer version than `implementation` reads. */
export function isNewerThan(
  implementation: Pick<VisualizationImplementation, "settingsVersion">,
  version: number | undefined,
): boolean {
  return (version ?? 1) > settingsVersionOf(implementation);
}

/**
 * Stored settings as the implementation reads them: brought up from the
 * version they were stored at (1 where none is given), one step at a
 * time. Refuses with `unsupported` settings of a newer version than the
 * implementation reads (`newerSettings` tells such an error), and with
 * `internal` an implementation missing a step.
 */
export function upgradeSettings(
  implementation: Pick<VisualizationImplementation, "settingsVersion" | "upgrades">,
  stored: StoredSettings,
  version: number | undefined,
): StoredSettings {
  const from = version ?? 1;
  const reads = settingsVersionOf(implementation);
  if (from > reads) {
    throw new NoviError("unsupported", NEWER_SETTINGS, {
      details: { newerSettings: { version: from, reads } },
    });
  }
  let settings = stored;
  for (let at = from; at < reads; at++) {
    const upgrade = implementation.upgrades?.[at];
    if (upgrade === undefined) {
      throw new NoviError(
        "internal",
        `This visualization cannot read settings stored at version ${at}: it has no step from it.`,
      );
    }
    settings = upgrade.step(settings);
  }
  return settings;
}

/** Whether an error is the refusal of settings from a newer version (`upgradeSettings`). */
export function newerSettings(error: unknown): boolean {
  if (!(error instanceof NoviError) || error.code !== "unsupported") return false;
  const newer: Json | undefined = error.details?.newerSettings;
  return newer !== null && typeof newer === "object" && !Array.isArray(newer);
}
