import {
  type ConfirmedDeletion,
  type CountedThings,
  DELETION_NAMES,
  type DeletionAccount,
  type DeletionPreview,
  linkReference,
  NoviError,
  someUnseen,
} from "@novi/core";
import { eq, type SQL, sql } from "drizzle-orm";
import { type ContentFacts, requireAction } from "../access/actions.ts";
import {
  type AccessChecker,
  accessFor,
  type ContentKind,
  contentAllows,
  unseen,
} from "../access/checker.ts";
import { mayManageLinks, today } from "../access/public-links.ts";
import { maySubscribe } from "../access/subscriptions.ts";
import { countedDrafts } from "../agents/drafts.ts";
import { inIds, inWrittenIds } from "../db/arrays.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import {
  byBytes,
  collections,
  contentGrants,
  dashboards,
  drafts,
  publicLinks,
  questions,
  recentViews,
  revisions,
  subscriptions,
  users,
} from "../db/schema.ts";
import { treeChange } from "../db/transactions.ts";
import {
  type LimitedTokens,
  takeCollectionsFromTokens,
  tokensLimitedTo,
} from "../identity/access-tokens.ts";
import { systemSubject } from "../identity/subject.ts";
import { type AuditActor, type AuditEntry, auditAll } from "../services/audit.ts";
import {
  bumpCounter,
  CONTENT_GRANTS_REVISION,
  holdTrashKeptDays,
  leaveTrashPlace,
  readCounter,
} from "../services/settings.ts";
import type { Actor, Services } from "../services.ts";
import { endLinks } from "../sharing/manage.ts";
import { endSubscriptions } from "../subscriptions/schedule.ts";
import { HISTORY_JOB } from "./history.ts";
import { listedColumns, visibleItems } from "./items.ts";
import { collectionFacts, dashboardFacts, ownerDashboards, questionFacts } from "./placement.ts";
import { takeCardsOff } from "./revisions.ts";

/**
 * Deleting for good, which nothing takes back: a question, dashboard, or
 * collection in the trash, by a person who confirmed it or by the trash
 * emptying itself (`jobs/trash.ts`), and what a removed person's own
 * collection holds (`identity/removal.ts`).
 *
 * What goes is worked out in one place (`planDeletion`), from what is
 * stored: the thing, everything in it at any depth, and what of the rest
 * names it. For each kind outside it that does, the plan either takes it
 * along or lets it hold the deletion, which is then refused:
 *
 * | Names what goes | What becomes of it |
 * | --- | --- |
 * | A question built on it, in the trash or not | Holds: it is someone's work, and could never run again |
 * | A question so built that its dashboard no longer shows | Goes: it is kept for its dashboard's history alone, and nobody could open it to change it |
 * | An open public link to something else, whose published copy shows it | Holds: strangers are reading it |
 * | A card on a dashboard that stays | Goes: the dashboard is saved without it, at a new revision |
 * | A subscription to it, a public link to it, a draft that would replace, show, or read it | Goes: there is nothing left to send, show, or change |
 * | A stopped or ended link whose copy shows it; its history, recent views, and kept results | Goes: nothing opens it any more |
 * | An agent's token limited to a collection | Loses that limit's entry; with none left it is revoked, never widened. Making one waits for a deletion of its collections, or a deletion for it (`identity/access-tokens.ts`, `holdLimit`) |
 * | An event in Activity, and an older version of a dashboard that stays | Stays: a record of what was |
 *
 * A deletion holds the collection tree's lock alone, so no save of content
 * is under way beside it, then locks every row it deletes or changes, so
 * what refers to them without that lock (`db/held-content.ts`, a
 * publication) either is found or finds them gone. The plan is made under
 * those locks, compared with the one confirmed (`seal`), and carried out in
 * that same transaction. Every column that can hold an id, where no foreign
 * key deletes its row or lets go, is accounted for in
 * `test/support/stored-ids.ts`; a new one is added there with what a deletion
 * does to it.
 */

/** What a deletion takes, by id, and what would hold it. */
export interface DeletionPlan {
  collections: string[];
  dashboards: string[];
  questions: string[];
  /** Among `questions`, those of a dashboard that goes which it no longer shows. */
  takenOff: number;
  /** Among `questions`, those no longer shown by a dashboard that stays. */
  leftOff: number;
  /** Dashboards that stay and lose cards. */
  losing: string[];
  /** The cards they lose. */
  cards: string[];
  subscriptions: string[];
  openLinks: string[];
  /** Stopped and ended links to what goes, or whose copy shows it. */
  closedLinks: string[];
  /** Drafts that may still be opened. */
  openDrafts: string[];
  /** Drafts published or expired, kept until they are pruned. */
  closedDrafts: string[];
  /** Agents' tokens limited to collections that go. */
  tokens: LimitedTokens;
  heldBy: { questions: string[]; links: string[] };
  /**
   * Everything it deletes or changes as it is now: each thing, dashboard
   * that loses cards, subscription, and open link at its revision. A plan
   * made of the same ids after one of them changed is another plan.
   */
  asFound: string[];
}

const uuids = (ids: readonly string[]): SQL => sql`${sql.param([...ids])}::uuid[]`;

async function idsOf(executor: Executor, statement: SQL): Promise<string[]> {
  return rowsOf(await executor.execute(statement)).map((row) => String(row.id));
}

/**
 * Works out what deleting one thing takes and what holds it, as `executor`
 * sees it. With `lock`, in a transaction that holds the tree's lock alone,
 * the rows deleted or changed are locked before what refers to them is read,
 * and before their revisions are.
 */
export async function planDeletion(
  executor: Executor,
  kind: ContentKind,
  id: string,
  now: Date,
  lock = false,
): Promise<DeletionPlan> {
  const held = lock ? sql`for update` : sql``;
  const collectionIds =
    kind !== "collection"
      ? []
      : await idsOf(
          executor,
          sql`with recursive inside as (
              select id from collections where id = ${id}::uuid
              union
              select c.id from collections c join inside i on c.parent_id = i.id
            )
            select id::text as id from inside order by id`,
        );
  // From here on every id is as the database writes it, however `id` is spelled.
  const dashboardIds = await idsOf(
    executor,
    sql`select id::text as id from dashboards
      where ${
        kind === "dashboard"
          ? sql`id = ${id}::uuid`
          : sql`collection_id = any(${uuids(collectionIds)})`
      }
      order by id`,
  );
  const inside = rowsOf(
    await executor.execute(sql`
      select id::text as id, dashboard_id is not null and archived_at is not null as off
      from questions
      where ${
        kind === "question"
          ? sql`id = ${id}::uuid`
          : sql`collection_id = any(${uuids(collectionIds)}) or dashboard_id = any(${uuids(dashboardIds)})`
      }
      order by id`),
  );
  const own = inside.map((row) => String(row.id));
  // Each built on what goes, or on one of these already, and on no dashboard's cards.
  const leftOff = await idsOf(
    executor,
    sql`with recursive off as (
        select q.id from questions q
        where q.built_on && ${uuids(own)} and q.dashboard_id is not null
          and q.archived_at is not null and not (q.id = any(${uuids(own)}))
        union
        select q.id from off o join questions q on q.built_on @> array[o.id]
        where q.dashboard_id is not null and q.archived_at is not null
          and not (q.id = any(${uuids(own)}))
      )
      select id::text as id from off order by id`,
  );
  const questionIds = [...own, ...leftOff].sort();

  const losing = await idsOf(
    executor,
    sql`select id::text as id from dashboards
      where id in (select dashboard_id from dashboard_cards where question_id = any(${uuids(questionIds)}))
        and not (id = any(${uuids(dashboardIds)}))
      order by id`,
  );
  if (lock) {
    // In the one order of locks (`db/transactions.ts`).
    const boards = [...dashboardIds, ...losing];
    await executor.execute(
      sql`select 1 from dashboards where id = any(${uuids(boards)}) order by id ${held}`,
    );
    await executor.execute(
      sql`select 1 from questions where id = any(${uuids(questionIds)}) order by id ${held}`,
    );
    await executor.execute(
      sql`select 1 from collections where id = any(${uuids(collectionIds)}) order by id ${held}`,
    );
  }

  const items = [...questionIds, ...dashboardIds];
  const subscriptionIds = await idsOf(
    executor,
    sql`select id::text as id from subscriptions
      where ${inWrittenIds(sql`spec->'item'->>'id'`, items)} order by id ${held}`,
  );
  const links = rowsOf(
    await executor.execute(sql`
      select l.id::text as id, l.target_id = any(${uuids(items)}) as own,
        l.stopped_at is null and (l.ends is null or l.ends > ${today}) as open
      from public_links l
      where l.target_id = any(${uuids(items)}) or exists (
        select 1 from jsonb_array_elements(l.copy->'questions') as c(question)
        where ${inWrittenIds(sql`c.question->>'id'`, questionIds)})
      order by l.id ${lock ? sql`for update of l` : sql``}`),
  );
  const linksThat = (test: (row: Record<string, unknown>) => boolean) =>
    links.filter(test).map((row) => String(row.id));
  const draftRows = rowsOf(
    await executor.execute(sql`
      select id::text as id, published_at is null and expires_at > ${now}::timestamptz as open
      from drafts
      where uses && ${uuids(questionIds)} or replaces_id = any(${uuids(items)})
        or published_id = any(${uuids(items)})
      order by id`),
  );
  const openLinks = linksThat((row) => row.own === true && row.open === true);
  return {
    collections: collectionIds,
    dashboards: dashboardIds,
    questions: questionIds,
    takenOff: inside.filter((row) => row.off === true).length,
    leftOff: leftOff.length,
    losing,
    cards: await idsOf(
      executor,
      sql`select id::text as id from dashboard_cards
        where question_id = any(${uuids(questionIds)})
          and not (dashboard_id = any(${uuids(dashboardIds)}))
        order by id`,
    ),
    subscriptions: subscriptionIds,
    openLinks,
    closedLinks: linksThat((row) => row.open !== true),
    openDrafts: draftRows.filter((row) => row.open === true).map((row) => String(row.id)),
    closedDrafts: draftRows.filter((row) => row.open !== true).map((row) => String(row.id)),
    tokens: await tokensLimitedTo(executor, collectionIds, now, lock),
    heldBy: {
      questions: await idsOf(
        executor,
        sql`select id::text as id from questions
          where built_on && ${uuids(questionIds)} and not (id = any(${uuids(questionIds)}))
          order by id`,
      ),
      links: linksThat((row) => row.own !== true && row.open === true),
    },
    asFound: [
      ...(await revisionsOf(executor, "collections", collectionIds)),
      ...(await revisionsOf(executor, "dashboards", [...dashboardIds, ...losing])),
      ...(await revisionsOf(executor, "questions", questionIds)),
      ...(await revisionsOf(executor, "subscriptions", subscriptionIds)),
      ...(await revisionsOf(executor, "public_links", openLinks)),
    ],
  };
}

/** Rows of one table by id and revision, as they are now, for a seal. */
export async function revisionsOf(
  executor: Executor,
  table: "collections" | "dashboards" | "questions" | "subscriptions" | "public_links",
  ids: readonly string[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  return idsOf(
    executor,
    sql`select id::text || ' ' || revision as id from ${sql.identifier(table)}
      where id = any(${uuids(ids)}) order by ${sql.identifier(table)}.id`,
  );
}

/** Whether something that stays needs what the plan would delete. */
export const isHeld = (plan: DeletionPlan): boolean =>
  plan.heldBy.questions.length > 0 || plan.heldBy.links.length > 0;

/**
 * What a plan takes and what the person was told of it, as a seal: a keyed
 * digest of everything it would delete or change, each as it is now, of
 * what holds it, and of every number and name in `told`, for this person
 * and this thing at this revision. So a confirmation holds only while the
 * plan is the one shown, and says of it what was shown.
 */
export function sealOf(
  services: Pick<Services, "secrets">,
  checker: AccessChecker,
  about: readonly (string | number)[],
  plan: DeletionPlan,
  told: object,
): string {
  const { subject } = checker;
  return services.secrets.digest(
    "deletion",
    JSON.stringify([
      subject.type === "user" ? subject.userId : null,
      about,
      plan.collections,
      plan.dashboards,
      plan.questions,
      plan.losing,
      plan.cards,
      plan.subscriptions,
      plan.openLinks,
      plan.openDrafts,
      plan.tokens.ended,
      plan.heldBy.questions,
      plan.heldBy.links,
      plan.asFound,
      told,
    ]),
  );
}

/** Rows read to find the few that are named: past them, one the person may see goes unnamed. */
const LOOKED_AT = 200;

/** These questions or dashboards, counted, and the first the person may see by name. */
async function countedItems(
  services: Pick<Services, "db" | "logger">,
  checker: AccessChecker,
  kind: "dashboard" | "question",
  ids: readonly string[],
): Promise<CountedThings> {
  if (ids.length === 0) return { count: 0, named: [] };
  const seen =
    kind === "dashboard"
      ? await visibleItems(services, checker, {
          dashboards: await services.db
            .select(listedColumns.dashboard)
            .from(dashboards)
            .where(inIds(dashboards.id, ids))
            .orderBy(byBytes(dashboards.sortKey), dashboards.id)
            .limit(LOOKED_AT),
        })
      : await visibleItems(services, checker, {
          questions: await services.db
            .select(listedColumns.question)
            .from(questions)
            .where(inIds(questions.id, ids))
            .orderBy(byBytes(questions.sortKey), questions.id)
            .limit(LOOKED_AT),
        });
  return {
    count: ids.length,
    named: seen.slice(0, DELETION_NAMES).map((item) => ({ id: item.id, name: item.name })),
  };
}

/**
 * These public links, counted, and the first by label and reference for
 * someone who manages links, whether or not sharing is on now: a link that
 * stands in the way is one they can stop.
 */
export async function countedLinks(
  executor: Executor,
  checker: AccessChecker,
  ids: readonly string[],
): Promise<CountedThings> {
  if (ids.length === 0 || !mayManageLinks(checker.subject, "list", true)) {
    return { count: ids.length, named: [] };
  }
  const rows = await executor
    .select({ id: publicLinks.id, label: publicLinks.label, number: publicLinks.number })
    .from(publicLinks)
    .where(inIds(publicLinks.id, ids))
    .orderBy(publicLinks.number)
    .limit(DELETION_NAMES);
  return {
    count: ids.length,
    named: rows.map((row) => ({
      id: row.id,
      name: `${row.label} (${linkReference(row.number)})`,
    })),
  };
}

/** These subscriptions, counted, and the first the person may stop, by whose each is. */
async function countedSubscriptions(
  executor: Executor,
  checker: AccessChecker,
  ids: readonly string[],
): Promise<CountedThings> {
  if (ids.length === 0) return { count: 0, named: [] };
  const rows = await executor
    .select({ id: subscriptions.id, ownerId: users.id, name: users.name })
    .from(subscriptions)
    .innerJoin(users, eq(users.id, subscriptions.ownerId))
    .where(inIds(subscriptions.id, ids))
    .orderBy(byBytes(users.sortKey), users.id, subscriptions.id)
    .limit(LOOKED_AT);
  return {
    count: ids.length,
    named: rows
      .filter(({ ownerId }) => maySubscribe(checker.subject, "manage", { ownerId }))
      .slice(0, DELETION_NAMES)
      .map(({ id, name }) => ({ id, name })),
  };
}

/** What the housekeeping of the server alone changes in an account: no seal is about these. */
type Housekept = Pick<DeletionAccount, "versions" | "results">;

/** What of an account its seal holds. */
export type Told = Omit<DeletionAccount, keyof Housekept>;

/**
 * How much history and how many results are kept of what a plan takes. Both
 * grow with a save or a run, whose change the seal sees by the revisions
 * where it matters, and are thinned by themselves.
 */
export async function housekeptOf(
  services: Pick<Services, "db" | "clock" | "pipeline">,
  plan: DeletionPlan,
): Promise<Housekept> {
  const { db } = services;
  const [versions] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(revisions)
    .where(historyOf(plan));
  return {
    versions: Number(versions?.count ?? 0),
    results: await services.pipeline.cache.keptFor(
      plan.questions,
      services.clock.now().getTime(),
      db,
    ),
  };
}

/** What a plan takes and what holds it, as the person asking may be told. */
export async function toldOf(
  services: Pick<Services, "db" | "logger">,
  checker: AccessChecker,
  kind: ContentKind,
  plan: DeletionPlan,
): Promise<Told> {
  const { db } = services;
  const itself = (of: ContentKind) => (of === kind ? 1 : 0);
  return {
    inside: {
      collections: plan.collections.length - itself("collection"),
      dashboards: plan.dashboards.length - itself("dashboard"),
      questions: plan.questions.length - plan.takenOff - plan.leftOff - itself("question"),
    },
    leftOff: plan.leftOff,
    dashboards: await countedItems(services, checker, "dashboard", plan.losing),
    cards: plan.cards.length,
    subscriptions: await countedSubscriptions(db, checker, plan.subscriptions),
    publicLinks: await countedLinks(db, checker, plan.openLinks),
    drafts: await countedDrafts(db, checker.subject, plan.openDrafts),
    tokens: plan.tokens.ended.length,
    heldBy: {
      questions: await countedItems(services, checker, "question", plan.heldBy.questions),
      publicLinks: await countedLinks(db, checker, plan.heldBy.links),
    },
  };
}

/** The snapshots of what a plan deletes. */
const historyOf = (plan: DeletionPlan): SQL => sql`(
  (${revisions.entityType} = 'question' and ${inIds(revisions.entityId, plan.questions)})
  or (${revisions.entityType} = 'dashboard' and ${inIds(revisions.entityId, plan.dashboards)}))`;

/** “A”, “B”, and 3 more, or only how many, where the person may see none of them. */
function listed(things: CountedThings, one: string, many: string): string {
  const { count, named } = things;
  if (named.length === 0) return count === 1 ? `a ${one}` : `${count} ${many}`;
  const names = named.map((thing) => `“${thing.name}”`);
  const more = count - named.length;
  if (more > 0) names.push(`${more} more`);
  const last = names.pop();
  const all =
    names.length === 0
      ? last
      : `${names.join(", ")}${names.length > 1 ? "," : ""} and ${String(last)}`;
  return `${count === 1 ? one : many} ${all}`;
}

/**
 * Why a deletion is refused: what stays and needs what would go, named
 * where the person may see it, and what to do about it; nobody is told to
 * change what they cannot find, but who can.
 */
export async function heldRefusal(
  services: Pick<Services, "db" | "logger">,
  checker: AccessChecker,
  what: string,
  needed: string,
  plan: DeletionPlan,
): Promise<NoviError> {
  const built = await countedItems(services, checker, "question", plan.heldBy.questions);
  const shown = await countedLinks(services.db, checker, plan.heldBy.links);
  const reasons = [
    ...(built.count > 0
      ? [
          `${listed(built, "question", "questions")} ${built.count === 1 ? "is" : "are"} built on ${needed}`,
        ]
      : []),
    ...(shown.count > 0
      ? [
          `${listed(shown, "public link", "public links")} to something else ${shown.count === 1 ? "shows" : "show"} ${needed}`,
        ]
      : []),
  ];
  const remedies = [
    ...(built.count > 0 && !someUnseen(built) ? ["change or delete what is built on it"] : []),
    ...(shown.count > 0 && !someUnseen(shown)
      ? ["stop the links or publish them again without it"]
      : []),
  ];
  const sentences = [
    `${what} cannot be deleted: ${reasons.join(", and ")}.`,
    ...(remedies.length > 0 ? [`First ${remedies.join(", and ")}.`] : []),
    ...(someUnseen(built) || someUnseen(shown) ? ["An administrator can see what holds it."] : []),
  ];
  return new NoviError("conflict", sentences.join(" "), {
    details: {
      heldBy: { questions: built.count, publicLinks: shown.count },
    },
  });
}

/** What of a deletion does not come from its plan. */
export interface Carrying {
  /** The thing deleted, which the events of what went with it name; null where nothing says so. */
  within: { id: string; name: string } | null;
  /** Collections deleted without an event of their own: a removed person's personal collection. */
  unsaid?: readonly string[];
}

/**
 * Carries out a plan made in `tx` under its locks: deletes what it takes,
 * takes the cards, limits, and records that name it out of what stays, and
 * writes an event for each thing gone, with its name as it was. A null user
 * is Novi itself.
 */
export async function carryOut(
  services: Services,
  tx: Executor,
  actor: AuditActor,
  plan: DeletionPlan,
  how: Carrying,
): Promise<void> {
  const now = services.clock.now();
  const userId = actor.subject.type === "user" ? actor.subject.userId : null;
  const items = [...plan.questions, ...plan.dashboards];
  const events = await deletionEvents(tx, plan, how);

  const lost = await takeCardsOff(services, tx, plan.losing, plan.questions, userId);
  await auditAll(
    services,
    tx,
    actor,
    lost.map(({ id, revision, cards }) => ({
      action: "dashboard.update",
      entityType: "dashboard",
      entityId: id,
      details: { revision, cardsDeleted: cards },
    })),
  );
  await endSubscriptions(services, tx, actor, plan.subscriptions, items);
  await endLinks(services, tx, actor, [...plan.openLinks, ...plan.closedLinks]);
  await tx.delete(drafts).where(inIds(drafts.id, [...plan.openDrafts, ...plan.closedDrafts]));
  // A draft that would have gone into a collection that goes is saved in its person's own.
  await tx
    .update(drafts)
    .set({ collectionId: null })
    .where(inIds(drafts.collectionId, plan.collections));
  await takeCollectionsFromTokens(services, tx, actor, plan.collections, plan.tokens);
  await tx.delete(recentViews).where(inIds(recentViews.entityId, [...items, ...plan.collections]));
  await tx.delete(revisions).where(historyOf(plan));
  await tx.execute(sql`
    delete from jobs where kind = ${HISTORY_JOB} and status <> 'running'
      and ${inWrittenIds(sql`payload->>'entityId'`, items)}`);

  await leaveTrashPlace(tx, [...items, ...plan.collections]);

  // Their cards, tabs, and kept results go with them, and the records of runs let go of them.
  await tx.delete(questions).where(inIds(questions.id, plan.questions));
  await tx.delete(dashboards).where(inIds(dashboards.id, plan.dashboards));
  if (plan.collections.length > 0) {
    const granted = await tx
      .delete(contentGrants)
      .where(inIds(contentGrants.collectionId, plan.collections))
      .returning({ id: contentGrants.collectionId });
    if (granted.length > 0) {
      // An editor of the permissions that still shows them meets a conflict, not a refusal.
      await bumpCounter(
        tx,
        CONTENT_GRANTS_REVISION,
        await readCounter(tx, CONTENT_GRANTS_REVISION),
        now,
      );
    }
    await tx.delete(collections).where(inIds(collections.id, plan.collections));
  }
  await auditAll(services, tx, actor, events);
}

/** An event for each thing a plan deletes, with its name as it is now, the thing asked for last. */
async function deletionEvents(
  tx: Executor,
  plan: DeletionPlan,
  how: Carrying,
): Promise<AuditEntry[]> {
  const kinds = [
    ["question", "question.delete", questions, plan.questions],
    ["dashboard", "dashboard.delete", dashboards, plan.dashboards],
    ["collection", "collection.delete", collections, plan.collections],
  ] as const;
  const unsaid = new Set(how.unsaid ?? []);
  const events: AuditEntry[] = [];
  let itself: AuditEntry | null = null;
  for (const [entityType, action, table, ids] of kinds) {
    if (ids.length === 0) continue;
    const rows = await tx
      .select({ id: table.id, name: table.name })
      .from(table)
      .where(inIds(table.id, ids))
      .orderBy(table.id);
    for (const { id, name } of rows) {
      if (unsaid.has(id)) continue;
      const base = { action, entityType, entityId: id };
      if (id === how.within?.id) itself = { ...base, details: { name } };
      else {
        const details: AuditEntry["details"] = { name };
        if (how.within !== null) details.with = how.within.name;
        events.push({ ...base, details });
      }
    }
  }
  return itself === null ? events : [...events, itself];
}

/** A thing in the trash, as a deletion decides on it. */
interface Trashed {
  id: string;
  name: string;
  revision: number;
  archivedAt: Date | null;
}

/** Reads a thing and the facts that decide what the subject may do to it; refuses one that is gone. */
async function readTrashed(
  executor: Executor,
  decide: AccessChecker,
  kind: ContentKind,
  id: string,
): Promise<{ thing: Trashed; facts: ContentFacts }> {
  if (kind === "collection") {
    const [thing] = await executor
      .select({
        id: collections.id,
        name: collections.name,
        revision: collections.revision,
        archivedAt: collections.archivedAt,
      })
      .from(collections)
      .where(inIds(collections.id, [id]));
    if (!thing) throw unseen(kind);
    return { thing, facts: await collectionFacts(decide, thing.id) };
  }
  if (kind === "dashboard") {
    const [thing] = await executor
      .select({
        id: dashboards.id,
        name: dashboards.name,
        revision: dashboards.revision,
        collectionId: dashboards.collectionId,
        archivedAt: dashboards.archivedAt,
      })
      .from(dashboards)
      .where(inIds(dashboards.id, [id]));
    if (!thing) throw unseen(kind);
    return { thing, facts: await dashboardFacts(decide, thing) };
  }
  const [thing] = await executor
    .select({
      id: questions.id,
      name: questions.name,
      revision: questions.revision,
      collectionId: questions.collectionId,
      dashboardId: questions.dashboardId,
      archivedAt: questions.archivedAt,
    })
    .from(questions)
    .where(inIds(questions.id, [id]));
  if (!thing) throw unseen(kind);
  const owner = (await ownerDashboards(executor, [thing])).get(thing.dashboardId ?? "");
  return { thing, facts: await questionFacts(decide, thing, owner) };
}

/** That what was confirmed is no longer what would be deleted. */
export const changedSince = (what: string): NoviError =>
  new NoviError(
    "conflict",
    `${what} or what would be deleted with it changed since you looked, so nothing was deleted. Look at it again.`,
  );

const WHAT = {
  collection: ["This collection", "a question in it"],
  dashboard: ["This dashboard", "a question of it"],
  question: ["This question", "it"],
} as const;

/**
 * What deleting a thing in the trash for good would take, told to who may
 * delete it, with the seal its deletion names. Read as of one moment, and
 * nothing is locked or written.
 */
export function previewDeletion(
  services: Services,
  checker: AccessChecker,
  kind: ContentKind,
  id: string,
): Promise<DeletionPreview> {
  return services.db.transaction(
    async (tx) => {
      const snapshot = { ...services, db: tx };
      const decide = accessFor(snapshot, checker.subject);
      const { thing, facts } = await readTrashed(tx, decide, kind, id);
      requireAction(facts, "delete");
      const plan = await planDeletion(tx, kind, thing.id, services.clock.now());
      const told = await toldOf(snapshot, decide, kind, plan);
      return {
        ...told,
        ...(await housekeptOf(snapshot, plan)),
        revision: thing.revision,
        seal: sealOf(services, decide, [kind, thing.id, thing.revision], plan, told),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * Deletes a thing in the trash for good, with what its preview said, in one
 * transaction: all of it or none. Who may is decided first; then that it is
 * the thing confirmed, at the revision and with the plan shown.
 */
export async function deleteForGood(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  kind: ContentKind,
  id: string,
  confirmed: ConfirmedDeletion,
): Promise<void> {
  const [what, needed] = WHAT[kind];
  const gone = await treeChange(services.db, "exclusive", async (tx) => {
    const within = { ...services, db: tx };
    const decide = accessFor(within, checker.subject);
    const { thing, facts } = await readTrashed(tx, decide, kind, id);
    if (!contentAllows(facts.level, "edit")) requireAction(facts, "delete");
    if (thing.revision !== confirmed.revision) throw changedSince(what);
    requireAction(facts, "delete");
    const plan = await planDeletion(tx, kind, thing.id, services.clock.now(), true);
    if (isHeld(plan)) {
      throw await heldRefusal(within, decide, what, needed, plan);
    }
    const told = await toldOf(within, decide, kind, plan);
    const about = [kind, thing.id, thing.revision];
    if (sealOf(services, decide, about, plan, told) !== confirmed.seal) {
      throw changedSince(what);
    }
    await carryOut(services, tx, actor, plan, { within: thing });
    return plan.questions;
  });
  services.pipeline.cache.forgetQuestions(gone);
}

/** What became of one thing the trash was to let go of. */
export type Emptied = "deleted" | "held" | "kept" | "off";

/** The time before which something in the trash has outlived it. */
export const outlivedBefore = (services: Pick<Services, "clock">, keptDays: number): Date =>
  new Date(services.clock.now().getTime() - keptDays * 24 * 60 * 60_000);

/**
 * Deletes one thing for good because it has been in the trash longer than
 * the settings say, as Novi itself. How long that is, is read in the
 * deletion's own transaction, whatever it was when the thing was found:
 * `off` when the trash is to keep everything now, and `kept` when the
 * thing is not old enough or no longer there to delete (restored, put
 * there again since, or gone). `held` when something that stays needs it,
 * which is looked for first without a lock, so a thing held for months
 * costs each sweep a read.
 */
export async function deleteOutlived(
  services: Services,
  kind: ContentKind,
  id: string,
): Promise<Emptied> {
  if (isHeld(await planDeletion(services.db, kind, id, services.clock.now()))) return "held";
  const system = systemSubject("empty the trash");
  let gone: string[] = [];
  const outcome = await treeChange(services.db, "exclusive", async (tx): Promise<Emptied> => {
    gone = [];
    const keptDays = await holdTrashKeptDays(tx);
    if (keptDays === null) return "off";
    const decide = accessFor({ db: tx }, system);
    const table =
      kind === "collection" ? collections : kind === "dashboard" ? dashboards : questions;
    const [there] = await tx
      .select({ archivedAt: table.archivedAt })
      .from(table)
      .where(inIds(table.id, [id]));
    if (!there?.archivedAt || there.archivedAt >= outlivedBefore(services, keptDays)) return "kept";
    const { thing, facts } = await readTrashed(tx, decide, kind, id);
    requireAction(facts, "delete");
    const plan = await planDeletion(tx, kind, thing.id, services.clock.now(), true);
    if (isHeld(plan)) return "held";
    await carryOut(services, tx, { subject: system, request: null }, plan, { within: thing });
    gone = plan.questions;
    return "deleted";
  });
  services.pipeline.cache.forgetQuestions(gone);
  return outcome;
}
