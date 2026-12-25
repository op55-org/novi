import { setTimeout as wait } from "node:timers/promises";
import {
  type ChannelSettings,
  type FormValue,
  NoviError,
  REPORT_LIMITS,
  secretKeys,
  subscriptionRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { deliveryPerson } from "../access/subscriptions.ts";
import { noteLeftOut } from "../content/unreadable.ts";
import { isUnreadableDocument } from "../db/documents.ts";
import { channelConfigs } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { Router } from "../http/router.ts";
import { takeAttempt } from "../identity/rate-limit.ts";
import { audit } from "../services/audit.ts";
import type { Services } from "../services.ts";
import type { Channel } from "./registry.ts";

type Config = typeof channelConfigs.$inferSelect;
function describe(channel: Channel, row?: Config): ChannelSettings {
  return {
    id: channel.id,
    name: channel.name,
    form: channel.form,
    resetOn: channel.resetOn,
    ready: !!row,
    revision: row?.revision ?? 0,
    value: row?.settings.value ?? {},
    secrets: Object.keys(row?.settings.secrets ?? {}),
  };
}
function open(
  services: Services,
  channel: Channel,
  row: Config,
  changes: FormValue = row.settings.value,
) {
  const value = { ...changes };
  for (const [field, sealed] of Object.entries(row.settings.secrets)) {
    if (Object.hasOwn(changes, field)) {
      if (changes[field] === null) delete value[field];
      continue;
    }
    if (channel.resetOn.some((key) => value[key] !== row.settings.value[key]))
      throw new NoviError(
        "invalid-request",
        "The connection changed. Enter the password again or clear it.",
      );
    value[field] = services.secrets.open(sealed, { entity: "channel", id: channel.id, field });
  }
  return value;
}

/**
 * The saved configurations this release can read. One it cannot (saved by
 * a newer release, or damaged) is left out and logged once; what sends
 * through it, or replaces it, reads it by itself and is refused.
 */
export async function savedChannels(services: Pick<Services, "db" | "logger">): Promise<Config[]> {
  const { db, logger } = services;
  const saved = await db
    .select({ id: channelConfigs.id })
    .from(channelConfigs)
    .orderBy(channelConfigs.id);
  const rows: Config[] = [];
  for (const { id } of saved) {
    try {
      rows.push(...(await db.select().from(channelConfigs).where(eq(channelConfigs.id, id))));
    } catch (error) {
      if (!isUnreadableDocument(error)) throw error;
      noteLeftOut(logger, "delivery channel", id);
    }
  }
  return rows;
}

/** The tested configuration is read on each sending, without a per-server copy. */
export async function configured(services: Services, id: string) {
  const channel = services.channels.get(id);
  const [row] = await services.db.select().from(channelConfigs).where(eq(channelConfigs.id, id));
  if (!channel || !row)
    throw new NoviError("invalid-request", "Ask an administrator to set up delivery in Admin.");
  return { channel, value: channel.check(open(services, channel, row)) };
}

/** Tests and reports count against the same installation-wide minute. */
export async function messagePlace(services: Services, signal?: AbortSignal) {
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await takeAttempt(
        services,
        { name: "outgoing-message", max: REPORT_LIMITS.perMinute, windowMs: 60000 },
        "installation",
      );
    } catch (e) {
      if (e instanceof NoviError && e.code === "rate-limited") {
        if (signal) {
          await wait(Number(e.details?.retryAfterSeconds ?? 1) * 1000, undefined, { signal });
          continue;
        }
        throw new NoviError(
          "rate-limited",
          `Novi can send ${REPORT_LIMITS.perMinute} messages a minute. Try again in a minute or stagger the schedules.`,
        );
      }
      throw e;
    }
  }
}

/** Admin routes test exactly what they commit, without holding a database lock over the network. */
export function registerChannels(router: Router, services: Services) {
  const { db } = services;
  router.route(subscriptionRoutes.channels, async () => {
    const rows = await savedChannels(services);
    return Array.from(services.channels.values(), (c) =>
      describe(
        c,
        rows.find((r) => r.id === c.id),
      ),
    );
  });
  router.route(subscriptionRoutes.test, async ({ body, subject, actor, c }) => {
    const { id, revision } = body;
    const channel = services.channels.get(id);
    if (!channel) throw new NoviError("not-found", "Choose an available channel.");
    const person = await deliveryPerson(db, subject);
    if (!person) throw new NoviError("forbidden", "Sign in again before sending a test.");
    const [before] = await db.select().from(channelConfigs).where(eq(channelConfigs.id, id));
    const conflict = () =>
      new NoviError(
        "conflict",
        "Someone changed these settings. Reload them before testing again.",
      );
    if ((before?.revision ?? 0) !== revision) throw conflict();
    const checked = channel.check(
      before ? open(services, channel, before, body.value) : body.value,
    );
    const value = { ...checked },
      secrets: Record<string, string> = {};
    for (const field of secretKeys(channel.form)) {
      const secret = checked[field];
      delete value[field];
      if (typeof secret === "string" && secret)
        secrets[field] = services.secrets.seal(secret, { entity: "channel", id, field });
    }
    await messagePlace(services);
    try {
      await channel.test(checked, person, c.req.raw.signal);
    } catch (error) {
      services.logger.warn("A delivery test failed.", {
        kind: error instanceof NoviError ? (error.details?.kind ?? error.code) : "channel",
      });
      throw error;
    }
    return transaction(db, async (tx) => {
      const [saved] = await tx
        .insert(channelConfigs)
        .values({ id, revision: revision + 1, settings: { version: 1, value, secrets } })
        .onConflictDoUpdate({
          target: channelConfigs.id,
          set: { revision: revision + 1, settings: { version: 1, value, secrets } },
          setWhere: eq(channelConfigs.revision, revision),
        })
        .returning();
      if (!saved) throw conflict();
      await audit(services, tx, actor, {
        action: "channel.update",
        entityType: "channel",
        entityId: id,
      });
      return describe(channel, saved);
    });
  });
}
