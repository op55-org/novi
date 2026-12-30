import { setTimeout as wait } from "node:timers/promises";
import { secretsOf } from "@novi/connectors";
import {
  type ChannelSettings,
  type FormValue,
  NoviError,
  REPORT_LIMITS,
  type SecretStates,
  secretKeys,
  subscriptionRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { deliveryPerson } from "../access/subscriptions.ts";
import { noteLeftOut } from "../content/unreadable.ts";
import { refuseLostSecrets, savedSecrets } from "../datasources/forms.ts";
import type { Executor } from "../db/database.ts";
import { isUnreadableDocument } from "../db/documents.ts";
import { channelConfigs } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { Router } from "../http/router.ts";
import { takeAttempt } from "../identity/rate-limit.ts";
import { audit } from "../services/audit.ts";
import { callPart, type PartCall } from "../services/parts.ts";
import type { Services } from "../services.ts";
import type { Channel } from "./registry.ts";

type Config = typeof channelConfigs.$inferSelect;

/** What is saved for a channel, as this server can use it: every use of a channel asks this. */
export type SavedChannel =
  | { state: "none" }
  /** Saved by a newer release, or damaged: `error` says so. */
  | { state: "unreadable"; error: unknown }
  | { state: "saved"; row: Config; secrets: SecretStates };

const binding = (id: string) => (field: string) => ({ entity: "channel", id, field });

/**
 * What is saved for `channel`, and which of its secrets this server cannot
 * read; one that `given`, new settings, replaces is not looked at. A record
 * the server cannot read is logged once.
 */
export async function savedChannel(
  services: Pick<Services, "secrets" | "logger">,
  db: Executor,
  channel: Channel,
  given?: FormValue,
): Promise<SavedChannel> {
  const { id } = channel;
  try {
    const [row] = await db.select().from(channelConfigs).where(eq(channelConfigs.id, id));
    if (row === undefined) return { state: "none" };
    const secrets = savedSecrets(services.secrets, row.settings.secrets, binding(id), given);
    return { state: "saved", row, secrets };
  } catch (error) {
    if (!isUnreadableDocument(error)) throw error;
    noteLeftOut(services.logger, "delivery channel", id);
    return { state: "unreadable", error };
  }
}

/** Whether reports can go out by it: tested settings are saved, and the server can read them all. */
const isReady = (saved: SavedChannel): boolean =>
  saved.state === "saved" && !Object.values(saved.secrets).some(({ lost }) => lost === true);

/** The channels that may be chosen, and that reports are sent by. */
export async function readyChannels(
  services: Pick<Services, "channels" | "secrets" | "logger">,
  db: Executor,
): Promise<Channel[]> {
  const ready: Channel[] = [];
  for (const channel of services.channels.values()) {
    if (isReady(await savedChannel(services, db, channel))) ready.push(channel);
  }
  return ready;
}

function describe(channel: Channel, saved: SavedChannel): ChannelSettings {
  const row = saved.state === "saved" ? saved.row : undefined;
  return {
    id: channel.id,
    name: channel.name,
    form: channel.form,
    resetOn: channel.resetOn,
    ready: isReady(saved),
    revision: row?.revision ?? 0,
    value: row?.settings.value ?? {},
    secrets: saved.state === "saved" ? saved.secrets : {},
  };
}
/** A field by the name its channel's own form gives it. */
function labelOf({ form }: Channel, key: string) {
  const controls = form.sections.flatMap((section) => section.controls);
  return controls.find((control) => control.key === key)?.label ?? key;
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
        `The connection changed. Enter “${labelOf(channel, field)}” again or clear it.`,
      );
    value[field] = services.secrets.open(sealed, binding(channel.id)(field));
  }
  return value;
}

/** How a channel is called with `value`, its settings with their secrets opened. */
const callOf = (channel: Channel, value: FormValue, failed: string): PartCall => ({
  failed,
  secrets: secretsOf(channel.form, value),
  about: { channel: channel.id },
});

/** Settings as the channel reads them, or its refusal of them. */
const checked = (services: Services, channel: Channel, value: FormValue) =>
  callPart(
    services,
    callOf(channel, value, "These settings could not be checked. Look them over and try again."),
    () => channel.check(value),
  );

/**
 * The tested configuration, read on each sending without a per-server copy,
 * and how the channel is called with it (`callPart`).
 */
export async function configured(services: Services, id: string) {
  const channel = services.channels.get(id);
  const saved = channel && (await savedChannel(services, services.db, channel));
  if (!channel || !saved || saved.state === "none")
    throw new NoviError("invalid-request", "Ask an administrator to set up delivery in Admin.");
  if (saved.state === "unreadable") throw saved.error;
  refuseLostSecrets(channel.form, saved.row.settings.value, saved.secrets);
  const value = checked(services, channel, open(services, channel, saved.row));
  return { channel, value, call: callOf(channel, value, "Delivery failed.") };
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
    const all: ChannelSettings[] = [];
    for (const channel of services.channels.values())
      all.push(describe(channel, await savedChannel(services, db, channel)));
    return all;
  });
  router.route(subscriptionRoutes.test, async ({ body, subject, actor, c }) => {
    const { id, revision } = body;
    const channel = services.channels.get(id);
    if (!channel) throw new NoviError("not-found", "Choose an available channel.");
    const person = await deliveryPerson(db, subject);
    if (!person) throw new NoviError("forbidden", "Sign in again before sending a test.");
    const saved = await savedChannel(services, db, channel, body.value);
    if (saved.state === "unreadable") throw saved.error;
    const before = saved.state === "saved" ? saved.row : undefined;
    const conflict = () =>
      new NoviError(
        "conflict",
        "Someone changed these settings. Reload them before testing again.",
      );
    if ((before?.revision ?? 0) !== revision) throw conflict();
    if (saved.state === "saved") refuseLostSecrets(channel.form, body.value, saved.secrets);
    const settings = checked(
      services,
      channel,
      before ? open(services, channel, before, body.value) : body.value,
    );
    const value = { ...settings },
      secrets: Record<string, string> = {};
    for (const field of secretKeys(channel.form)) {
      const secret = settings[field];
      delete value[field];
      if (typeof secret === "string" && secret)
        secrets[field] = services.secrets.seal(secret, binding(id)(field));
    }
    await messagePlace(services);
    try {
      const call = callOf(
        channel,
        settings,
        "The test could not be sent. Check the settings and try again. If it goes on, ask whoever runs Novi to look at its log.",
      );
      await callPart(services, call, () => channel.test(settings, person, c.req.raw.signal));
    } catch (error) {
      services.logger.warn("A delivery test failed.", {
        kind: error instanceof NoviError ? (error.details?.kind ?? error.code) : "channel",
      });
      throw error;
    }
    return transaction(db, async (tx) => {
      const [row] = await tx
        .insert(channelConfigs)
        .values({ id, revision: revision + 1, settings: { version: 1, value, secrets } })
        .onConflictDoUpdate({
          target: channelConfigs.id,
          set: { revision: revision + 1, settings: { version: 1, value, secrets } },
          setWhere: eq(channelConfigs.revision, revision),
        })
        .returning();
      if (!row) throw conflict();
      await audit(services, tx, actor, {
        action: "channel.update",
        entityType: "channel",
        entityId: id,
      });
      return describe(channel, await savedChannel(services, tx, channel));
    });
  });
}
