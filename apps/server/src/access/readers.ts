import {
  ADMIN_GROUP_ID,
  AUDIENCE_NAMES,
  compareSortKeys,
  type DataAudience,
  DataGrantIndex,
  dataLevels,
  EVERYONE_GROUP_ID,
  isNoviError,
  nameSortKey,
  type Query,
  resolveSourceAccess,
  resolveTableAccess,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { inIds } from "../db/arrays.ts";
import { dataGrants, groups } from "../db/schema.ts";
import { inspectAccess, lowestLevel } from "../pipeline/authorize.ts";
import { scopeFor } from "../pipeline/scope.ts";
import { graphTable, resolveSources, type SourceGraph } from "../pipeline/sources.ts";
import type { Services } from "../services.ts";
import { type AccessChecker, type Openers, type QuestionPlace, toDataGrant } from "./checker.ts";

/**
 * Who of those who can open a thing can also see its data: the account
 * behind "Everyone can open this question, but only Analysts can see its
 * data". It is decided by the rules the query pipeline uses for a run as
 * saved (`view` on every table a question reads, through joins and the
 * questions it is built on; on the whole data source for SQL; and `view`
 * where each question it is built on is), applied to each group as a
 * member of it alone would have them: that group's grants and Everyone's.
 * What a question reads is resolved once, as the person asking may see it;
 * each group is then judged in memory. Only what the person asking may see
 * is spoken of, decided here and nowhere else, so no caller can hand it
 * what they may not: a question is judged as a dashboard judges its cards
 * (shown, as available, only when it is there, not in the trash, where the
 * person may open it, and reading data they may see, as a run of it as
 * saved would decide); any other is left out, so the answer tells nobody of
 * a question they may not open, of grants on data they are denied, nor
 * whether a data source they may not use exists.
 */

/** What one question reads, as far as deciding who may see it goes. */
interface Reading {
  /** Each table it reads, at its own data source. */
  tables: { datasourceId: string; tableId: string; schema: string | null }[];
  /** The data sources a question in SQL of which it reads, which it then reads whole. */
  nativeSources: string[];
  /** Where each saved question it is built on is, and `seenByEveryone`'s thing itself: a collection, or null where it is nowhere. */
  places: (string | null)[];
}

/**
 * What a query reads, resolved as the person may see it; null when they
 * may not see its data, or it cannot be resolved for them.
 */
async function readingOf(
  services: Services,
  checker: AccessChecker,
  query: Query,
): Promise<Reading | null> {
  try {
    const graph = await resolveSources(scopeFor(services, checker), query, {
      rootScope: "all",
      resolve: ({ engine }) => ({ keyTypes: services.engines?.get(engine)?.dialect?.keyTypes }),
      trash: "read",
    });
    if (!dataLevels.allows(lowestLevel(await inspectAccess(checker, graph)), "view")) return null;
    return await readingIn(checker, graph);
  } catch (error) {
    if (isNoviError(error)) return null;
    throw error;
  }
}

/** What a query resolved with all it is built on reads; null where a part of it is not there. */
async function readingIn(checker: AccessChecker, graph: SourceGraph): Promise<Reading | null> {
  const reads = [graph.root.reads, ...[...graph.questions.values()].map((node) => node.reads)];
  if (reads.some((each) => !each.bound)) return null;
  const tables = new Map<string, Reading["tables"][number]>();
  for (const ref of reads.flatMap((each) => each.tables)) {
    const table = graphTable(graph, ref);
    if (!table) return null;
    tables.set(table.id, {
      datasourceId: ref.datasourceId,
      tableId: table.id,
      schema: table.schema,
    });
  }
  const nativeSources = new Set<string>();
  if (graph.root.query.type === "native") nativeSources.add(graph.datasourceId);
  for (const node of graph.questions.values()) {
    if (node.row.query.type === "native") nativeSources.add(node.row.query.datasourceId);
  }
  const places: (string | null)[] = [];
  for (const node of graph.questions.values()) {
    places.push(
      await checker.questionCollection({
        collectionId: node.row.collectionId,
        dashboardId: node.row.dashboardId,
      }),
    );
  }
  return { tables: [...tables.values()], nativeSources: [...nativeSources], places };
}

/** Every group's data grants on one data source. */
async function everyDataGrant(services: Services, datasourceId: string): Promise<DataGrantIndex> {
  const rows = await services.db
    .select()
    .from(dataGrants)
    .where(eq(dataGrants.datasourceId, datasourceId));
  return new DataGrantIndex(rows.map(toDataGrant));
}

/** Whether every member of a group can open what is in a place with `openers`. */
const opens = (openers: Openers | undefined, groupId: string): boolean =>
  openers !== undefined &&
  (openers.kind === "everyone" ||
    (openers.kind === "groups" &&
      (openers.groupIds.includes(groupId) || openers.groupIds.includes(EVERYONE_GROUP_ID))));

/**
 * The query of a question, when the person asking sees it as a dashboard
 * shows them a card as available: it is there and not in the trash, they
 * may open where it is, and they may see the data it reads (`readingOf`
 * decides that last). Null for any other.
 */
async function shownQuery(
  services: Services,
  checker: AccessChecker,
  questionId: string,
): Promise<Query | null> {
  const scope = scopeFor(services, checker);
  try {
    const row = await scope.question(questionId);
    return row && (await scope.canViewQuestion(row)) ? row.query : null;
  } catch (error) {
    // One this version cannot read is shown as unavailable, and said nothing of.
    if (isNoviError(error)) return null;
    throw error;
  }
}

/** The grants and places some readings are decided by, and how each group stands to a reading. */
async function judging(services: Services, checker: AccessChecker, readings: readonly Reading[]) {
  const grants = new Map<string, DataGrantIndex>();
  const places = new Map<string, Openers>();
  for (const reading of readings) {
    const sources = [
      ...reading.tables.map((table) => table.datasourceId),
      ...reading.nativeSources,
    ];
    for (const datasourceId of sources) {
      if (!grants.has(datasourceId)) {
        grants.set(datasourceId, await everyDataGrant(services, datasourceId));
      }
    }
    for (const place of reading.places) {
      if (place !== null && !places.has(place)) places.set(place, await checker.openers(place));
    }
  }

  /**
   * Whether a member of `groupId` alone (with Everyone's grants) may see what `reading` reads:
   * some of its rows, or, with `whole`, every one.
   */
  const sees = (groupId: string, reading: Reading, whole = false): boolean => {
    const ids = new Set([EVERYONE_GROUP_ID, groupId]);
    for (const table of reading.tables) {
      const held = grants.get(table.datasourceId) ?? [];
      const access = resolveTableAccess(held, ids, table.datasourceId, table);
      if (!dataLevels.allows(access.level, "view")) return false;
      if (whole && access.rows !== "all") return false;
    }
    for (const datasourceId of reading.nativeSources) {
      const held = grants.get(datasourceId) ?? [];
      if (!dataLevels.allows(resolveSourceAccess(held, ids, datasourceId).level, "view")) {
        return false;
      }
    }
    return reading.places.every((place) => place !== null && opens(places.get(place), groupId));
  };
  return { grants, places, sees };
}

/** Something about to be published, as far as who sees it in Novi goes. */
export interface Published {
  /** Where the thing itself is, where that decides who can open it. */
  place?: QuestionPlace | undefined;
  /** All it reads, resolved for whoever publishes it. */
  graphs: readonly SourceGraph[];
}

/**
 * Whether everyone who uses Novi may see all of each thing about to be
 * published: open it where it is, and see every row of what it reads. One
 * whose reading cannot be decided is said not to be.
 */
export async function seenByEveryone(
  services: Services,
  checker: AccessChecker,
  things: readonly Published[],
): Promise<boolean[]> {
  const read = new Map<SourceGraph, Reading | null>();
  for (const graph of new Set(things.flatMap(({ graphs }) => graphs)))
    read.set(graph, await readingIn(checker, graph));
  const all: (Reading | null)[][] = [];
  for (const { place, graphs } of things) {
    const own = graphs.map((graph) => read.get(graph) ?? null);
    if (place)
      own.push({
        tables: [],
        nativeSources: [],
        places: [await checker.questionCollection(place)],
      });
    all.push(own);
  }
  const known = all.flat().filter((reading) => reading !== null);
  const { sees } = await judging(services, checker, known);
  return all.map((own) =>
    own.every((reading) => reading !== null && sees(EVERYONE_GROUP_ID, reading, true)),
  );
}

/**
 * Of those who can open a thing in collection `collectionId`, which groups
 * can see the data its questions read (one question; the questions a
 * dashboard's cards show, by id): null where everyone who can open it can
 * see all of it, where it is in someone's own items, where administrators
 * alone can open it, or where the person asking sees none of its questions.
 * `checker` is the person asking: only the questions they see, as a
 * dashboard shows them its cards as available (`shownQuery`), are judged
 * and counted, and groups are named only where they may otherwise know
 * them by name (`DataAudience`).
 */
export async function dataAudience(
  services: Services,
  checker: AccessChecker,
  collectionId: string,
  questionIds: readonly string[],
): Promise<DataAudience | null> {
  const openers = await checker.openers(collectionId);
  if (openers.kind === "personal") return null;
  if (openers.kind === "groups" && openers.groupIds.length === 0) return null;
  if (questionIds.length === 0) return null;

  const ids = [...new Set(questionIds)];
  const scope = scopeFor(services, checker);
  await scope.loadQuestions(ids);
  await scope.decideViewable(ids);
  const queries: Query[] = [];
  for (const id of ids) {
    const query = await shownQuery(services, checker, id);
    if (query !== null) queries.push(query);
  }
  await scope.loadTablesOf(queries);
  const readings: Reading[] = [];
  for (const query of queries) {
    const reading = await readingOf(services, checker, query);
    if (reading !== null) readings.push(reading);
  }
  if (readings.length === 0) return null;
  const { grants, places, sees } = await judging(services, checker, readings);

  const everyone = openers.kind === "everyone";
  const asked = everyone ? [EVERYONE_GROUP_ID] : openers.groupIds;
  const unseen = readings.filter((reading) => asked.some((groupId) => !sees(groupId, reading)));
  if (unseen.length === 0) return null;

  // Where everyone can open it, a group can see more than Everyone only through a grant of its
  // own: on the data, or where a question it is built on is.
  const candidates = everyone
    ? [
        ...new Set([
          ...[...grants.values()].flatMap((held) => held.grants.map((grant) => grant.groupId)),
          ...[...places.values()].flatMap((each) => (each.kind === "groups" ? each.groupIds : [])),
        ]),
      ]
    : openers.groupIds;
  const seeing = candidates.filter(
    (groupId) =>
      groupId !== EVERYONE_GROUP_ID &&
      groupId !== ADMIN_GROUP_ID &&
      unseen.every((reading) => sees(groupId, reading)),
  );

  const named = await namesOf(services, seeing);
  const known = await knownByName(checker, collectionId);
  const nameable = named.filter((group) => known === "all" || known.has(group.id));
  const shown = nameable.slice(0, AUDIENCE_NAMES);
  return { groups: shown, others: seeing.length > shown.length, questions: unseen.length };
}

/** Groups by id with their names, by name as people read them. */
async function namesOf(
  services: Services,
  ids: readonly string[],
): Promise<{ id: string; name: string }[]> {
  if (ids.length === 0) return [];
  const rows = await services.db
    .select({ id: groups.id, name: groups.name })
    .from(groups)
    .where(inIds(groups.id, ids));
  return rows.sort(
    (a, b) =>
      compareSortKeys(nameSortKey(a.name), nameSortKey(b.name)) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/**
 * The groups the person may know by name: theirs, and those named as who
 * can open the collection (what the answers they already have say), or
 * every group for an administrator.
 */
export async function knownByName(
  checker: AccessChecker,
  collectionId: string,
): Promise<ReadonlySet<string> | "all"> {
  if (checker.isAdmin) return "all";
  const known = new Set<string>(checker.subject.type === "user" ? checker.subject.groupIds : []);
  const audience = await checker.collectionAudience(collectionId);
  if (audience.kind === "groups") for (const group of audience.groups) known.add(group.id);
  return known;
}
