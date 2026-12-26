import { isNoviError, NoviError, newId, REPORT_LIMITS, subscriptionRoutes } from "@novi/core";
import { and, eq, gt, ilike, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { deliveryAccess, maySubscribe, nameable } from "../access/subscriptions.ts";
import type { Executor } from "../db/database.ts";
import { holdContent } from "../db/held-content.ts";
import { cursorSeal, judgedPart, type KeyPart, likeLiteral, readKeyed } from "../db/pages.ts";
import { channelConfigs, groups, subscriptionStops, subscriptions, users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { bodyForm, checkBodyLength } from "../http/body.ts";
import type { AppEnv, Router } from "../http/router.ts";
import { addressKey, takeAttempt } from "../identity/rate-limit.ts";
import { holdPerson, type UserSubject } from "../identity/subject.ts";
import { audit } from "../services/audit.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import {
  chosenNames,
  pauseReason,
  recipients,
  requireItem,
  type Subscription,
  validateSpec,
} from "./items.ts";
import { listSubscriptions, targetItem } from "./list.ts";
import {
  asExpected,
  creatingSchedule,
  foreseen,
  queueSending,
  rescheduled,
  scheduled,
  stopping,
  switched,
} from "./schedule.ts";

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
    const row = access.row.subscription;
    await optOut(services, db, row, access.row.userId, undo);
    return { name: row.spec.item.kind, canUndo: access.canUndo };
  });
}

/** Mail clients send a form without a session or origin. Only the bearer grants this single operation. */
export function mountOneClick(app: Hono<AppEnv>, services: Services) {
  const limit = 4096;
  app.post("/unsubscribe", async (c) => {
    checkBodyLength(c.req.raw, limit);
    await limitStops(services, c.get("request").ipAddress);
    const token = c.req.query("token");
    if (token?.length !== 43) throw missing();
    // Check the bearer before waiting for a form, then again in the transaction.
    await deliveryAccess(services.db, token, null, false);
    const fields = await bodyForm(c, limit);
    if (fields?.get("List-Unsubscribe") !== "One-Click") throw missing();
    await byLink(services, token, null, false);
    return c.body(null, 204);
  });
}

function limitStops(services: Services, address: string | null) {
  return takeAttempt(
    services,
    { name: "subscription-stop", max: 60, windowMs: 60_000 },
    addressKey(address),
  );
}

/**
 * Counts a sending asked for by hand against the person who asks, or
 * refuses it. Taken in the transaction that queues the sending, so one
 * that is refused or undone for any other reason is not counted.
 */
async function countByHand(db: Executor, userId: string) {
  const max = REPORT_LIMITS.byHandPerHour;
  try {
    await takeAttempt({ db }, { name: "subscription-by-hand", max, windowMs: 60 * 60_000 }, userId);
  } catch (error) {
    if (!isNoviError(error) || error.code !== "rate-limited") throw error;
    const retryAfterSeconds = Number(error.details?.retryAfterSeconds ?? 3600);
    const minutes = Math.ceil(retryAfterSeconds / 60);
    throw new NoviError(
      "rate-limited",
      `You can send ${max} reports an hour with Send now. Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`,
      { details: { retryAfterSeconds } },
    );
  }
}

/** Signed-in routes decide management independently of the recipient's right to opt out. */
export function registerSubscriptions(router: Router, services: Services) {
  const { db } = services;
  for (const route of [subscriptionRoutes.all, subscriptionRoutes.list]) {
    router.route(route, async ({ subject, query }) =>
      listSubscriptions(
        services,
        subject,
        route === subscriptionRoutes.all,
        query,
        (await channels(services, db)).map((c) => c.id),
      ),
    );
  }
  router.publicRoute(subscriptionRoutes.unsubscribe, async ({ body, subject, request }) => {
    await limitStops(services, request.ipAddress);
    return byLink(services, body.token, subject, body.undo);
  });
  router.route(subscriptionRoutes.preview, async ({ subject, body }) => {
    if (!maySubscribe(subject, "list")) throw missing();
    const now = services.clock.now();
    if (!body.edit) return foreseen(db, null, body.schedule, now);
    const [row] = await db.select().from(subscriptions).where(eq(subscriptions.id, body.edit));
    if (!row || !maySubscribe(subject, "manage", row)) throw missing();
    return foreseen(db, row, body.schedule, now);
  });
  router.route(subscriptionRoutes.definition, async ({ subject, params }) => {
    const [row] = await db.select().from(subscriptions).where(eq(subscriptions.id, params.id));
    if (!row || !maySubscribe(subject, "manage", row)) throw missing();
    const facts = await requireItem(db, subject, row.spec.item);
    return {
      spec: row.spec,
      revision: row.revision,
      ...(await chosenNames(db, subject, facts, row.spec)),
    };
  });
  router.route(subscriptionRoutes.choices, async ({ body, subject }) => {
    const { item, type, q, cursor, limit } = body;
    const facts = await requireItem(db, subject, item);
    if (!maySubscribe(subject, "others", facts))
      throw new NoviError("forbidden", "You need edit access to subscribe other people.");
    const allowed = await nameable(db, subject, facts);
    const table = type === "people" ? users : groups;
    const parts: KeyPart[] = [
      { expr: sql`lower(${table.name}) collate "C"`, kind: "text", direction: "asc" },
      { expr: sql`${table.id}`, kind: "text", direction: "asc" },
    ];
    return judgedPart<{ id: string; name: string }, { id: string; name: string }>({
      parts,
      cursor,
      limit: limit ?? 20,
      seal: cursorSeal(
        services.secrets,
        subject,
        `subscription:${item.kind}:${item.id}:${type}:${q}`,
      ),
      sources: [
        (after, size) =>
          readKeyed(
            db,
            table,
            { id: table.id, name: table.name },
            parts,
            and(allowed[type], ilike(table.name, `${likeLiteral(q)}%`)),
            after,
            size,
          ),
      ],
      judge: async (rows) => [...rows],
    });
  });
  router.route(subscriptionRoutes.status, async ({ subject }) => {
    if (!maySubscribe(subject, "list")) throw missing();
    const failed = await db
      .select({ item: targetItem })
      .from(subscriptions)
      .where(and(eq(subscriptions.ownerId, subject.userId), gt(subscriptions.failures, 0)));
    return {
      ready: (await channels(services, db)).length > 0,
      failed: failed.map(({ item }) => item),
    };
  });
  router.route(subscriptionRoutes.options, async ({ body, subject }) => {
    const facts = await requireItem(db, subject, body);
    const available = await channels(services, db);
    const others = available.length > 0 && maySubscribe(subject, "others", facts);
    const [failed] = await db
      .select({ ownerResult: subscriptions.ownerResult })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.ownerId, subject.userId),
          gt(subscriptions.failures, 0),
          sql`${targetItem} = ${JSON.stringify(body)}::jsonb`,
        ),
      )
      .limit(1);
    return {
      channels: available,
      others,
      failure: failed?.ownerResult ?? null,
      zone: (await readInstanceSettings(db)).reportTimeZone,
    };
  });
  router.route(subscriptionRoutes.save, ({ actor, body, subject }) =>
    transaction(db, async (tx) => {
      const { edit, spec, expected } = body;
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
        await creatingSchedule(tx);
        await holdPerson(tx, subject.userId, "no key update");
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
      // The item stays while the subscription is written; one gone is refused by the check below.
      const { kind, id: itemId } = spec.item;
      await holdContent(
        tx,
        kind === "question" ? { questions: [itemId] } : { dashboards: [itemId] },
      );
      await validateSpec(tx, subject, spec, ownerId);
      if (!(await channels(services, tx)).some((c) => c.id === spec.channel)) throw notReady();
      const revision = (before?.revision ?? 0) + 1;
      // One instant decides what is due and what is done about it.
      const now = services.clock.now();
      await asExpected(tx, before ?? null, spec.schedule, now, expected);
      const cursor = before
        ? await rescheduled(services, tx, before, spec.schedule, revision, now)
        : await scheduled(tx, spec.schedule, now);
      const id = edit?.id ?? newId();
      const change = { spec, revision, ...cursor };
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
          await countByHand(tx, subject.userId);
          await queueSending(services, tx, row, services.clock.now(), subject.userId);
        } else {
          if (action === "stop") {
            await stopping(services, tx, row);
            await tx.delete(subscriptions).where(eq(subscriptions.id, id));
          } else
            await tx
              .update(subscriptions)
              .set({
                paused: action === "pause",
                revision: revision + 1,
                failures: 0,
                ...(await switched(services, tx, row, action === "pause")),
              })
              .where(eq(subscriptions.id, id));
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
