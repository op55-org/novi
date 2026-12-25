import {
  type ConfirmedDeletion,
  type CountedThings,
  DELETION_NAMES,
  NoviError,
  newId,
  type RemovalPreview,
  type RemovedItems,
} from "@novi/core";
import { eq, inArray, sql } from "drizzle-orm";
import { type AccessChecker, accessFor } from "../access/checker.ts";
import { today } from "../access/public-links.ts";
import { decideRemoval } from "../access/removal.ts";
import { moveContents } from "../content/collections.ts";
import {
  carryOut,
  countedLinks,
  type DeletionPlan,
  heldRefusal,
  housekeptOf,
  isHeld,
  planDeletion,
  revisionsOf,
  sealOf,
  type Told,
  toldOf,
} from "../content/deletion.ts";
import { listedColumns, visibleItems } from "../content/items.ts";
import { inIds, inWrittenIds } from "../db/arrays.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import {
  accessTokens,
  agentUsage,
  collections,
  dashboards,
  questions,
  sendings,
  tables,
  uploads,
  users,
} from "../db/schema.ts";
import { takeTree, transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { endLinks } from "../sharing/manage.ts";
import { endSubscriptions } from "../subscriptions/schedule.ts";
import { type LimitedTokens, tokensLimitedTo } from "./access-tokens.ts";
import type { UserSubject } from "./subject.ts";

/**
 * Removing a deactivated person for good, by an administrator: everything
 * that identifies them is erased, in one transaction, all of it or none.
 *
 * | Of theirs | What becomes of it |
 * | --- | --- |
 * | Name, address, password, attributes, groups, identities, sessions, one-time links, tokens, drafts, recent items | Erased with their row |
 * | Their personal collection's contents | Moved into a collection the administrator names, or deleted as content is (`content/deletion.ts`) |
 * | Their personal collection itself | Goes, whatever becomes of its contents, and with it any other person's agent's token limited to it alone |
 * | Subscriptions they made, public links published as them | End: they run with the person's access, and there is none |
 * | What others send them | They are taken off its recipients |
 * | What they made in shared collections, and its history | Stays, made by nobody any more |
 * | Tables they uploaded | Stay; administrators manage them |
 * | Records of the queries they ran | Stay, with nobody's name |
 * | Events in Activity | Stay, with a marker in their place, and without the network addresses they came from |
 *
 * The marker is a random id made for this removal and written nowhere else,
 * so their events are still seen to be one person's, and say of whom to
 * nobody. Every column that can hold a person's id, or say who someone is,
 * is accounted for in `test/support/stored-ids.ts`, but for foreign keys that
 * delete their row or let go; a table that comes to keep something of a
 * person says there what this does with it.
 */

interface Person {
  id: string;
  name: string;
  active: boolean;
  revision: number;
  personalCollectionId: string;
}

async function readPerson(executor: Executor, id: string, lock = false): Promise<Person> {
  const select = executor
    .select({ id: users.id, name: users.name, active: users.active, revision: users.revision })
    .from(users)
    .where(eq(users.id, id));
  const [person] = lock ? await select.for("update") : await select;
  if (!person) throw new NoviError("not-found", "There is no such person.");
  const [own] = await executor
    .select({ id: collections.id })
    .from(collections)
    .where(eq(collections.ownerId, person.id));
  if (!own) throw new Error("A person has no personal collection.");
  return { ...person, personalCollectionId: own.id };
}

/** What runs as a person: their subscriptions, and the public links published as them. */
interface RunningAs {
  subscriptions: string[];
  openLinks: string[];
  closedLinks: string[];
  /** The subscriptions and the open links, each at its revision. */
  asFound: string[];
}

/** With `lock`, no other change to one of them is under way until the transaction ends. */
async function readRunningAs(executor: Executor, id: string, lock = false): Promise<RunningAs> {
  const held = lock ? sql`for update` : sql``;
  const made = rowsOf(
    await executor.execute(
      sql`select id::text as id from subscriptions where owner_id = ${id}::uuid order by id ${held}`,
    ),
  );
  const links = rowsOf(
    await executor.execute(sql`
      select id::text as id, stopped_at is null and (ends is null or ends > ${today}) as open
      from public_links where maker_id = ${id}::uuid order by id ${held}`),
  );
  const linksThat = (open: boolean) =>
    links.filter((row) => (row.open === true) === open).map((row) => String(row.id));
  const subscriptions = made.map((row) => String(row.id));
  const openLinks = linksThat(true);
  return {
    subscriptions,
    openLinks,
    closedLinks: linksThat(false),
    asFound: [
      ...(await revisionsOf(executor, "subscriptions", subscriptions)),
      ...(await revisionsOf(executor, "public_links", openLinks)),
    ],
  };
}

/** What goes of a person's own collection. */
interface TheirItems {
  /** What goes if its contents are deleted. */
  plan: DeletionPlan;
  /** Other people's tokens limited to the collection itself alone: they end if its contents are moved too. */
  tokens: string[];
}

/** Tokens but the person's own, which are erased with them and are in no account. */
async function ofOthers(
  executor: Executor,
  person: Person,
  tokens: LimitedTokens,
): Promise<LimitedTokens> {
  const own = await executor
    .select({ id: accessTokens.id })
    .from(accessTokens)
    .where(eq(accessTokens.userId, person.id));
  const theirs = new Set(own.map((token) => token.id));
  const others = (ids: string[]) => ids.filter((id) => !theirs.has(id));
  return {
    ended: others(tokens.ended),
    closed: others(tokens.closed),
    narrowed: others(tokens.narrowed),
  };
}

/**
 * What deleting a person's own items would take, but for what goes with the
 * person however their items are dealt with: their links hold nothing, and
 * their tokens are not counted.
 */
async function planItems(
  executor: Executor,
  person: Person,
  theirs: RunningAs,
  now: Date,
  lock = false,
): Promise<TheirItems> {
  const own = person.personalCollectionId;
  const plan = await planDeletion(executor, "collection", own, now, lock);
  const ending = new Set(theirs.openLinks);
  const alone = await tokensLimitedTo(executor, [own], now, lock);
  return {
    plan: {
      ...plan,
      tokens: await ofOthers(executor, person, plan.tokens),
      heldBy: { ...plan.heldBy, links: plan.heldBy.links.filter((id) => !ending.has(id)) },
    },
    tokens: (await ofOthers(executor, person, alone)).ended,
  };
}

/**
 * What goes with a person's own collection once its contents are elsewhere:
 * the collection, and the tokens the preview said end with it. Nothing else
 * can be left in it; were anything, or were a token there that was not
 * shown, nobody is removed.
 */
async function planEmptied(
  tx: Executor,
  person: Person,
  confirmed: readonly string[],
  now: Date,
): Promise<DeletionPlan> {
  const own = person.personalCollectionId;
  const plan = await planDeletion(tx, "collection", own, now, true);
  const { collections: gone, dashboards: boards, questions: asked, tokens } = plan;
  if (
    gone.length !== 1 ||
    boards.length + asked.length > 0 ||
    tokens.ended.join() !== confirmed.join()
  ) {
    throw changed(person.name);
  }
  return plan;
}

/** What an administrator is told of a removal, but for what housekeeping alone changes. */
interface RemovalTold {
  items: Told;
  tokens: number;
  subscriptions: CountedThings;
  publicLinks: CountedThings;
}

async function toldOfRemoval(
  services: Pick<Services, "db" | "logger">,
  checker: AccessChecker,
  theirs: RunningAs,
  { plan, tokens }: TheirItems,
): Promise<RemovalTold> {
  const items = await toldOf(services, checker, "collection", plan);
  return {
    items: { ...items, tokens: items.tokens - tokens.length },
    tokens: tokens.length,
    subscriptions: await countedSubscriptions(services, checker, theirs.subscriptions),
    publicLinks: await countedLinks(services.db, checker, theirs.openLinks),
  };
}

const sealFor = (
  services: Services,
  checker: AccessChecker,
  person: Person,
  theirs: RunningAs,
  { plan, tokens }: TheirItems,
  told: RemovalTold,
): string =>
  sealOf(
    services,
    checker,
    ["person", person.id, person.revision, ...theirs.asFound, "alone", ...tokens],
    plan,
    told,
  );

/** Subscriptions counted, and the first by the name of what each sends, where the reader may see it. */
async function countedSubscriptions(
  services: Pick<Services, "db" | "logger">,
  checker: AccessChecker,
  ids: readonly string[],
): Promise<CountedThings> {
  if (ids.length === 0) return { count: 0, named: [] };
  const rows = rowsOf(
    await services.db.execute(sql`
      select id::text as id, lower(spec->'item'->>'id') as item from subscriptions
      where id = any(${sql.param([...ids])}::uuid[]) order by id limit 200`),
  );
  const items = rows.map((row) => String(row.item));
  const seen = await visibleItems(services, checker, {
    dashboards: await services.db
      .select(listedColumns.dashboard)
      .from(dashboards)
      .where(inIds(dashboards.id, items)),
    questions: await services.db
      .select(listedColumns.question)
      .from(questions)
      .where(inIds(questions.id, items)),
  });
  const names = new Map(seen.map((item) => [item.id, item.name]));
  return {
    count: ids.length,
    named: rows
      .flatMap((row) => {
        const name = names.get(String(row.item));
        return name === undefined ? [] : [{ id: String(row.id), name }];
      })
      .slice(0, DELETION_NAMES),
  };
}

/** What removing a person would end and how much they have, with the seal the removal names. */
export function previewRemoval(
  services: Services,
  subject: UserSubject,
  id: string,
): Promise<RemovalPreview> {
  return services.db.transaction(
    async (tx) => {
      const snapshot = { ...services, db: tx };
      const checker = accessFor(snapshot, subject);
      const person = await readPerson(tx, id);
      const refused = decideRemoval(subject, person);
      if (refused) throw refused;
      const theirs = await readRunningAs(tx, person.id);
      const items = await planItems(tx, person, theirs, services.clock.now());
      const told = await toldOfRemoval(snapshot, checker, theirs, items);
      return {
        ...told,
        items: { ...told.items, ...(await housekeptOf(snapshot, items.plan)) },
        revision: person.revision,
        seal: sealFor(services, checker, person, theirs, items, told),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * Removes a deactivated person for good, as confirmed. Their events are
 * rewritten first, under the lock on their row and before the collection
 * tree's: on an installation with a long Activity that takes a while, and
 * nobody else's save waits for it.
 */
export async function removePerson(
  services: Services,
  actor: Actor & { subject: UserSubject },
  asked: string,
  input: ConfirmedDeletion & { items: RemovedItems },
): Promise<void> {
  const { subject } = actor;
  const gone = await transaction(services.db, async (tx) => {
    const person = await readPerson(tx, asked, true);
    // As the database writes it, which is how it is looked for in what is kept as text.
    const { id } = person;
    const refused = decideRemoval(subject, person);
    if (refused) throw refused;
    if (person.revision !== input.revision) throw changed(person.name);
    const marker = newId(services.clock.now().getTime());
    await markEvents(tx, id, marker);

    await takeTree(tx, "exclusive");
    const within = { ...services, db: tx };
    const decide = accessFor(within, subject);
    const now = services.clock.now();
    const theirs = await readRunningAs(tx, id, true);
    const items = await planItems(tx, person, theirs, now, true);
    const told = await toldOfRemoval(within, decide, theirs, items);
    if (sealFor(services, decide, person, theirs, items, told) !== input.seal) {
      throw changed(person.name);
    }
    const { plan } = items;
    // Compared first: from here on nothing is as the preview found it.
    const tokens = await tx
      .delete(accessTokens)
      .where(eq(accessTokens.userId, id))
      .returning({ id: accessTokens.id });
    // Before any is ended: what is recorded of a sending names whoever asked for it.
    await tx.update(sendings).set({ requestedBy: marker }).where(eq(sendings.requestedBy, id));
    await endSubscriptions(services, tx, actor, theirs.subscriptions);
    await endLinks(services, tx, actor, [...theirs.openLinks, ...theirs.closedLinks]);

    const own = person.personalCollectionId;
    const held = { within: null, unsaid: [own] };
    if (input.items.do === "delete") {
      if (isHeld(plan)) {
        throw await heldRefusal(
          within,
          decide,
          `What is in ${person.name}'s personal collection`,
          "something in it",
          plan,
        );
      }
      await carryOut(services, tx, actor, plan, held);
    } else {
      await moveContents(services, tx, decide, actor, own, input.items.collectionId);
      const emptied = await planEmptied(tx, person, items.tokens, now);
      await carryOut(services, tx, actor, emptied, held);
    }

    const named = inWrittenIds(sql`p.id`, [id]);
    await tx.execute(sql`
      update subscriptions
      set spec = jsonb_set(spec, '{people}', (
          select coalesce(jsonb_agg(p.id order by p.at) filter (where not ${named}), '[]'::jsonb)
          from jsonb_array_elements_text(spec->'people') with ordinality as p(id, at))),
        revision = revision + 1
      where exists (
        select 1 from jsonb_array_elements_text(spec->'people') as p(id) where ${named})`);
    // Columns that take nobody hold the marker: a table with no uploader is not an uploaded one.
    await tx.update(tables).set({ uploadedBy: marker }).where(eq(tables.uploadedBy, id));
    await tx
      .update(uploads)
      .set({
        userId: marker,
        // What they had begun to send is cleared away, files and all, as one that expired.
        expiresAt: sql`case when ${uploads.stage} in ('sending', 'ready', 'failed') then least(${uploads.expiresAt}, now()) else ${uploads.expiresAt} end`,
      })
      .where(eq(uploads.userId, id));
    await tx
      .delete(agentUsage)
      .where(
        inArray(agentUsage.key, [`person:${id}`, ...tokens.map((token) => `token:${token.id}`)]),
      );
    await tx.delete(users).where(eq(users.id, id));

    await audit(services, tx, actor, {
      action: "user.remove",
      entityType: "user",
      entityId: marker,
      details: {
        items: input.items.do === "move" ? "moved" : "deleted",
        ...(input.items.do === "move" ? { to: input.items.collectionId } : {}),
        collections: plan.collections.length - 1,
        dashboards: plan.dashboards.length,
        questions: plan.questions.length,
        subscriptions: theirs.subscriptions.length,
        publicLinks: theirs.openLinks.length,
      },
    });
    return input.items.do === "delete" ? plan.questions : [];
  });
  services.pipeline.cache.forgetQuestions(gone);
}

const changed = (name: string): NoviError =>
  new NoviError(
    "conflict",
    `${name} or what is theirs changed since you looked, so nobody was removed. Look at it again.`,
  );

/**
 * Puts the marker where Activity's events name a person, as who acted, as
 * whom it was done to, and inside their details, and takes out where they
 * came from and what they called their tokens. Events keep everything else.
 * An event may spell their id as the request it records did.
 */
async function markEvents(tx: Executor, id: string, marker: string): Promise<void> {
  const aboutThem = sql`entity_type = 'user' and ${inWrittenIds(sql`entity_id`, [id])}`;
  // About them, by the server: an address someone tried to sign in as them from.
  await tx.execute(sql`
    update audit_events set ip_address = null, details = details - 'address'
    where ${aboutThem} and actor_type = 'system'`);
  await tx.execute(sql`
    update audit_events set details = details - 'name'
    where entity_type = 'access-token'
      and (actor_id = ${id}::uuid or ${inWrittenIds(sql`details->>'owner'`, [id])})`);
  await tx.execute(sql`
    update audit_events set actor_id = ${marker}::uuid, ip_address = null
    where actor_id = ${id}::uuid`);
  await tx.execute(sql`
    update audit_events set entity_id = ${marker}
    where ${aboutThem}`);
  await tx.execute(sql`
    update audit_events
    set details = regexp_replace(details::text, ${id}, ${marker}, 'gi')::jsonb
    where details::text ilike ${`%${id}%`}`);
}
