import {
  type AgentSettings,
  type AgentSettingsRead,
  agentSettingsSchema,
  DEFAULT_AGENT_SETTINGS,
  NoviError,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../db/database.ts";
import { settings } from "../db/schema.ts";
import { bumpCounter, readCounter } from "../services/settings.ts";

/**
 * The administrator's choices about agents, kept as one versioned document
 * in `settings`. An installation that never chose has the defaults: agents
 * off, results of metadata only. A document this release cannot read is
 * the defaults too, so it fails closed.
 */

const KEY = "agents";
/** Raised by every change, which names the revision it read. */
const REVISION_KEY = "agents-settings-revision";

const storedSchema = z.strictObject({ version: z.literal(1), settings: agentSettingsSchema });

/** The settings as stored, or the defaults. */
export async function readAgentSettings(executor: Executor): Promise<AgentSettings> {
  const [row] = await executor.select().from(settings).where(eq(settings.key, KEY));
  if (!row) return DEFAULT_AGENT_SETTINGS;
  const parsed = storedSchema.safeParse(row.value);
  return parsed.success ? parsed.data.settings : DEFAULT_AGENT_SETTINGS;
}

/** The settings with the revision they are at, read as of one moment. */
export function readAgentSettingsAt(db: Database): Promise<AgentSettingsRead> {
  return db.transaction(
    async (tx) => ({
      settings: await readAgentSettings(tx),
      revision: await readCounter(tx, REVISION_KEY),
    }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** Replaces the settings, naming the revision read; refused with `conflict` when they changed since. */
export async function writeAgentSettings(
  executor: Executor,
  input: { revision: number; settings: AgentSettings },
  by: { userId: string; at: Date },
): Promise<void> {
  if (!(await bumpCounter(executor, REVISION_KEY, input.revision, by.at))) {
    throw new NoviError(
      "conflict",
      "Someone changed the settings for agents while you were editing. Reload them and make your changes again.",
    );
  }
  const value = { version: 1 as const, settings: input.settings };
  await executor
    .insert(settings)
    .values({ key: KEY, value, updatedAt: by.at, updatedBy: by.userId })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value, updatedAt: by.at, updatedBy: by.userId },
    });
}
