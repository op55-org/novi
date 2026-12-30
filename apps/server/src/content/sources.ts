import { querySchema, type SourceQuestion, SQL_LANGUAGE } from "@novi/core";
import { takesBuiltQuestions } from "@novi/query";
import { and, eq, ilike, isNull, or, type SQL, sql } from "drizzle-orm";
import { isTrashed } from "../access/actions.ts";
import { type AccessChecker, contentAllows, unseenSource } from "../access/checker.ts";
import { canChangeQuery, queryAccess } from "../access/query-access.ts";
import { onSteadyAccess } from "../access/steady.ts";
import { cursorSeal, judgedPart, type KeyPart, likeLiteral, readKeyed } from "../db/pages.ts";
import { storedColumnsSchema } from "../db/result-columns.ts";
import { byBytes, dataSources, questions } from "../db/schema.ts";
import { queryLanguage } from "../engines.ts";
import { offersColumns } from "../pipeline/native-names.ts";
import { scopeFor } from "../pipeline/scope.ts";
import type { Services } from "../services.ts";
import {
  DEFAULT_PART,
  inReadersTrees,
  placeAllows,
  type QuestionRow,
  readsAllow,
  trashedCollections,
} from "./items.ts";
import { collectionPlace, questionFacts } from "./placement.ts";
import { noteLeftOut } from "./unreadable.ts";

/**
 * The saved questions a person may build a new question on, as data beside
 * a data source's tables: what the builder's table lists offer to start
 * from, read from instead, or join.
 */

/** What a listing reads of each question: where it is, its query, and whether its columns are known. */
const COLUMNS = {
  id: questions.id,
  collectionId: questions.collectionId,
  dashboardId: questions.dashboardId,
  name: questions.name,
  description: questions.description,
  // Both read as stored and checked per row, so one this version cannot read is left out alone.
  query: sql<unknown>`${questions.query}`,
  resultColumns: sql<unknown>`${questions.resultColumns}`,
  archivedAt: questions.archivedAt,
};

type Row = {
  id: string;
  collectionId: string | null;
  dashboardId: string | null;
  name: string;
  description: string | null;
  query: unknown;
  resultColumns: unknown;
  archivedAt: Date | null;
};

/**
 * The questions of `datasourceId` the subject may build on, by name as
 * people read names, a part at a time: in a collection they may see, in
 * their own trees, not in the trash (neither they nor where they are),
 * with `query` on everything they read and SQL on the source for one that
 * reads SQL, as a question the client composes on them would be decided.
 * Only what a question can be built on is offered: none on a source whose
 * engine builds no questions (it has no dialect), and no question written
 * in a language other than the engine's SQL, which is not embedded in SQL.
 * What the person may not build on is left out in the statement, and what
 * is read is judged again, as search is. A source they may not use answers
 * as one that does not exist.
 */
export const questionSources = (
  services: Pick<Services, "db" | "secrets" | "logger" | "engines">,
  checker: AccessChecker,
  datasourceId: string,
  input: { q?: string | undefined; cursor?: string | undefined; limit?: number | undefined },
): Promise<{ questions: SourceQuestion[]; nextCursor: string | null }> =>
  onSteadyAccess(checker, () => questionSourcesOnce(services, checker, datasourceId, input));

async function questionSourcesOnce(
  services: Pick<Services, "db" | "secrets" | "logger" | "engines">,
  checker: AccessChecker,
  datasourceId: string,
  input: { q?: string | undefined; cursor?: string | undefined; limit?: number | undefined },
): Promise<{ questions: SourceQuestion[]; nextCursor: string | null }> {
  // A source the subject may not use answers as one that does not exist: access first.
  if (!(await checker.hasAnyDataAccess(datasourceId))) throw unseenSource();
  const [source] = await services.db
    .select({ id: dataSources.id, engine: dataSources.engine })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) throw unseenSource();
  const engine = services.engines.get(source.engine);
  if (!engine || !takesBuiltQuestions(engine.driver.capabilities)) {
    return { questions: [], nextCursor: null };
  }
  const parts: KeyPart[] = [
    { expr: byBytes(questions.sortKey), kind: "text", direction: "asc" },
    { expr: sql`${questions.id}`, kind: "text", direction: "asc" },
  ];
  const pattern = input.q === undefined ? undefined : `%${likeLiteral(input.q)}%`;
  // What the person may not build on, and what is in a collection in the trash, is not read.
  const where: SQL | undefined = and(
    eq(questions.datasourceId, datasourceId),
    isNull(questions.archivedAt),
    inReadersTrees("question", checker.subject),
    await placeAllows(checker, "question", "view", {
      trashed: await trashedCollections(services.db),
    }),
    await readsAllow(checker, "query"),
    pattern === undefined
      ? undefined
      : or(ilike(questions.name, pattern), ilike(questions.description, pattern)),
  );
  const part = await judgedPart<Row, SourceQuestion>({
    parts,
    sources: [
      (cursor, limit) =>
        readKeyed<Row>(services.db, questions, COLUMNS, parts, where, cursor, limit),
    ],
    cursor: input.cursor,
    limit: input.limit ?? DEFAULT_PART,
    seal: cursorSeal(
      services.secrets,
      checker.subject,
      `question-sources:${datasourceId}:${input.q ?? ""}`,
    ),
    judge: async (rows) => {
      if (rows.length > 0) {
        await checker.collectionLevels(rows.flatMap((row) => row.collectionId ?? []));
      }
      const read = await Promise.all(
        rows.map(async (row): Promise<Pick<QuestionRow, "query" | "resultColumns"> | null> => {
          const facts = await questionFacts(checker, row, null);
          if (!contentAllows(facts.level, "view") || isTrashed(facts.trash)) return null;
          const query = querySchema.safeParse(row.query);
          const stored = storedColumnsSchema.safeParse(row.resultColumns);
          if (!query.success || !stored.success) {
            noteLeftOut(services.logger, "question", row.id);
            return null;
          }
          return query.data.type === "native" &&
            queryLanguage(engine, query.data.language)?.id !== SQL_LANGUAGE
            ? null
            : { query: query.data, resultColumns: stored.data };
        }),
      );
      // Administrators' access reads no table (`queryAccess`).
      if (!checker.isAdmin) {
        await scopeFor(services, checker).loadTablesOf(read.flatMap((each) => each?.query ?? []));
      }
      return Promise.all(
        rows.map(async (row, index): Promise<SourceQuestion | null> => {
          const own = read[index] ?? null;
          if (own === null || row.collectionId === null) return null;
          if (!canChangeQuery(await queryAccess(services, checker, own.query))) return null;
          return {
            id: row.id,
            name: row.name,
            description: row.description,
            place: await collectionPlace(checker, row.collectionId),
            native: own.query.type === "native",
            columnsKnown: offersColumns({ id: row.id, ...own }),
          };
        }),
      );
    },
  });
  return { questions: part.items, nextCursor: part.nextCursor };
}
