import {
  NoviError,
  newId,
  nextOccurrence,
  REPORT_LIMITS,
  type SubscriptionRow,
  subscriptionRoutes,
} from "@novi/core";
import { and, desc, eq, gt } from "drizzle-orm";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deliveryAccess, maySubscribe, ownOrAddressed } from "../access/subscriptions.ts";
import type { Executor } from "../db/database.ts";
import {
  channelConfigs,
  deliveries,
  groups,
  subscriptionStops,
  subscriptions,
  users,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { AppEnv, Router } from "../http/router.ts";
import type { UserSubject } from "../identity/subject.ts";
import { audit } from "../services/audit.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import {
  itemFacts,
  pauseReason,
  recipients,
  requireItem,
  type Subscription,
  validateSpec,
} from "./items.ts";
import { queueSending } from "./schedule.ts";

const missing = () =>
  new NoviError("not-found", "This subscription is unavailable. Check your account.");
const notReady = () =>
  new NoviError("invalid-request", "Ask an administrator to set up and test delivery in Admin.");
function checkRevision(row: Subscription, revision: number) {
  if (row.revision !== revision)
    throw new NoviError("conflict", "The subscription changed. Reload it and try again.");
}
function target(row: Subscription) {
  return {
    entityType: row.spec.item.kind,
    entityId: row.spec.item.id,
    details: { subscriptionId: row.id },
  };
}
async function channels(services: Services, db: Executor) {
  const ready = await db.select({ id: channelConfigs.id }).from(channelConfigs);
  return ready.flatMap(({ id }) => {
    const channel = services.channels.get(id);
    return channel ? [{ id, name: channel.name }] : [];
  });
}
async function optOut(
  services: Services,
  db: Executor,
  row: Subscription,
  userId: string,
  undo: boolean,
) {
  const key = { subscriptionId: row.id, userId };
  const changed = undo
    ? await db
        .delete(subscriptionStops)
        .where(
          and(eq(subscriptionStops.userId, userId), eq(subscriptionStops.subscriptionId, row.id)),
        )
        .returning()
    : await db.insert(subscriptionStops).values(key).onConflictDoNothing().returning();
  if (changed.length)
    await audit(
      services,
      db,
      { subject: { type: "user", userId }, request: null },
      { ...target(row), action: undo ? "subscription.update" : "subscription.leave" },
    );
}
async function byLink(
  services: Services,
  token: string,
  subject: UserSubject | null,
  undo: boolean,
) {
  return transaction(services.db, async (db) => {
    const access = await deliveryAccess(db, token, subject, undo);
    const [row] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.id, access.row.subscriptionId))
      .for("update");
    if (!row) throw missing();
    await optOut(services, db, row, access.row.userId, undo);
    return { name: row.spec.item.kind, canUndo: access.canUndo };
  });
}

/** Mail clients send a form without a session or origin. Only the bearer grants this single operation. */
export function mountOneClick(app: Hono<AppEnv>, services: Services) {
  app.post("/unsubscribe", bodyLimit({ maxSize: 4096 }), async (c) => {
    const token = c.req.query("token");
    if (token?.length !== 43) throw missing();
    const fields = await c.req.formData().catch(() => null);
    if (fields?.get("List-Unsubscribe") !== "One-Click") throw missing();
    await byLink(services, token, null, false);
    return c.body(null, 204);
  });
}

async function list(services: Services, subject: UserSubject, all: boolean) {
  if (!maySubscribe(subject, all ? "admin" : "list")) throw missing();
  const db = services.db;
  const ready = await channels(services, db);
  const rows = await db
    .select({ row: subscriptions, owner: { id: users.id, name: users.name } })
    .from(subscriptions)
    .innerJoin(users, eq(users.id, subscriptions.ownerId))
    .where(all ? undefined : ownOrAddressed(subject))
    .orderBy(subscriptions.id);
  const output: SubscriptionRow[] = [];
  for (const { row, owner } of rows) {
    const { spec, id } = row;
    const manage = maySubscribe(subject, "manage", row) && (all || owner.id === subject.userId);
    const audience = await recipients(db, spec, id, manage ? undefined : subject.userId);
    const receiving = audience.some((person) => person.id === subject.userId);
    const stopped =
      !receiving && (await recipients(db, spec, undefined, subject.userId)).length > 0;
    if (!manage && !receiving && !stopped) continue;
    const facts = await itemFacts(db, subject, spec.item);
    const visible = facts && maySubscribe(subject, "self", facts);
    if (!visible && !manage) continue;
    const [receipt] = manage
      ? []
      : await db
          .select({
            started: deliveries.startedAt,
            finished: deliveries.finishedAt,
            outcome: deliveries.outcome,
          })
          .from(deliveries)
          .where(and(eq(deliveries.subscriptionId, id), eq(deliveries.userId, subject.userId)))
          .orderBy(desc(deliveries.startedAt))
          .limit(1);
    output.push({
      id,
      revision: row.revision,
      item: spec.item,
      owner,
      name: visible ? facts.name : "Unavailable item",
      manage,
      receiving,
      stopped,
      schedule: spec.schedule,
      recipients: manage ? audience.length : 1,
      lastAt:
        (manage ? row.lastAt : (receipt?.finished ?? receipt?.started))?.toISOString() ?? null,
      result: manage
        ? all
          ? row.result
          : row.ownerResult
        : receipt
          ? receipt.outcome === "sent"
            ? "Sent"
            : "Delivery could not be confirmed."
          : null,
      canResume: row.paused,
      paused: await pauseReason(db, row),
      running: !!row.jobId,
      spec: manage && visible ? spec : null,
      ready: ready.some((c) => c.id === spec.channel),
    });
  }
  return output;
}

/** Signed-in routes decide management independently of the recipient's right to opt out. */
export function registerSubscriptions(router: Router, services: Services) {
  const { db } = services;
  router.route(subscriptionRoutes.all, ({ subject }) => list(services, subject, true));
  router.route(subscriptionRoutes.list, ({ subject }) => list(services, subject, false));
  router.publicRoute(subscriptionRoutes.unsubscribe, ({ body, subject }) =>
    byLink(services, body.token, subject, body.undo),
  );
  router.route(subscriptionRoutes.status, async ({ subject }) => {
    if (!maySubscribe(subject, "list")) throw missing();
    const failed = await db
      .select({ spec: subscriptions.spec })
      .from(subscriptions)
      .where(and(eq(subscriptions.ownerId, subject.userId), gt(subscriptions.failures, 0)));
    return {
      ready: (await channels(services, db)).length > 0,
      failed: failed.map(({ spec }) => spec.item),
    };
  });
  router.route(subscriptionRoutes.options, async ({ body, subject }) => {
    const facts = await requireItem(db, subject, body);
    const available = await channels(services, db);
    const others = available.length > 0 && maySubscribe(subject, "others", facts);
    const own = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.ownerId, subject.userId));
    const failed = own.find(
      (r) => r.spec.item.id === body.id && r.spec.item.kind === body.kind && r.failures > 0,
    );
    return {
      channels: available,
      failure: failed?.ownerResult ?? null,
      zone: (await readInstanceSettings(db)).reportTimeZone,
      people: others
        ? await db
            .select({ id: users.id, name: users.name })
            .from(users)
            .where(and(eq(users.active, true), eq(users.emailVerified, true)))
            .orderBy(users.sortKey)
        : [],
      groups: others
        ? await db.select({ id: groups.id, name: groups.name }).from(groups).orderBy(groups.name)
        : [],
    };
  });
  router.route(subscriptionRoutes.save, ({ actor, body, subject }) =>
    transaction(db, async (tx) => {
      const { edit, spec } = body;
      const [before] = edit
        ? await tx.select().from(subscriptions).where(eq(subscriptions.id, edit.id)).for("update")
        : [];
      if (edit) {
        if (
          !before ||
          !maySubscribe(subject, "manage", before) ||
          spec.item.id !== before.spec.item.id ||
          spec.item.kind !== before.spec.item.kind
        )
          throw missing();
        checkRevision(before, edit.revision);
      } else {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, subject.userId))
          .for("no key update");
        const mine = await tx
          .select({ id: subscriptions.id })
          .from(subscriptions)
          .where(eq(subscriptions.ownerId, subject.userId));
        if (mine.length >= REPORT_LIMITS.subscriptions)
          throw new NoviError(
            "invalid-request",
            `You can have ${REPORT_LIMITS.subscriptions} subscriptions. Stop one in your account first.`,
          );
      }
      const ownerId = before?.ownerId ?? subject.userId;
      await validateSpec(tx, subject, spec, ownerId);
      if (!(await channels(services, tx)).some((c) => c.id === spec.channel)) throw notReady();
      const zone = (await readInstanceSettings(tx)).reportTimeZone;
      const nextAt = new Date(nextOccurrence(spec.schedule, zone, services.clock.now().getTime()));
      const id = edit?.id ?? newId();
      const change = { spec, zone, nextAt, revision: (before?.revision ?? 0) + 1 };
      if (before) await tx.update(subscriptions).set(change).where(eq(subscriptions.id, id));
      else await tx.insert(subscriptions).values({ ...change, id, ownerId });
      await audit(services, tx, actor, {
        action: before ? "subscription.update" : "subscription.create",
        entityType: spec.item.kind,
        entityId: spec.item.id,
        details: { subscriptionId: id, people: spec.people, groups: spec.groups },
      });
      return { id };
    }),
  );
  router.route(
    subscriptionRoutes.change,
    ({ actor, subject, params: { id }, body: { action, revision } }) =>
      transaction(db, async (tx) => {
        const [row] = await tx
          .select()
          .from(subscriptions)
          .where(eq(subscriptions.id, id))
          .for("update");
        if (!row) throw missing();
        const personal = action === "leave" || action === "join";
        if (personal) {
          const audience = await recipients(tx, row.spec, undefined, subject.userId);
          if (
            !maySubscribe(subject, "receive", {
              recipient: audience.some((p) => p.id === subject.userId),
            })
          )
            throw missing();
        } else if (!maySubscribe(subject, "manage", row)) throw missing();
        checkRevision(row, revision);
        if (personal) await optOut(services, tx, row, subject.userId, action === "join");
        else if (action === "send") {
          if (!(await channels(services, tx)).some((c) => c.id === row.spec.channel))
            throw notReady();
          const reason = await pauseReason(tx, row);
          if (reason || row.jobId)
            throw new NoviError("conflict", reason ?? "This subscription is already sending.");
          await queueSending(services, tx, row, services.clock.now(), subject.userId);
        } else {
          if (action === "stop") await tx.delete(subscriptions).where(eq(subscriptions.id, id));
          else {
            const zone = (await readInstanceSettings(tx)).reportTimeZone;
            await tx
              .update(subscriptions)
              .set({
                paused: action === "pause",
                revision: revision + 1,
                failures: 0,
                zone,
                nextAt: new Date(
                  nextOccurrence(row.spec.schedule, zone, services.clock.now().getTime()),
                ),
              })
              .where(eq(subscriptions.id, id));
          }
          await audit(services, tx, actor, {
            ...target(row),
            action:
              action === "stop"
                ? "subscription.stop"
                : action === "pause"
                  ? "subscription.pause"
                  : "subscription.update",
          });
        }
        return { ok: true as const };
      }),
  );
}
