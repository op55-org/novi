import { NoviError, querySchema, type SourceQuestion } from "@novi/core";
import { and, eq, ilike, isNull, or, type SQL, sql } from "drizzle-orm";
import { isTrashed } from "../access/actions.ts";
import { type AccessChecker, contentAllows } from "../access/checker.ts";
import { canChangeQuery, queryAccess } from "../access/query-access.ts";
import { cursorSeal, judgedPart, type KeyPart, likeLiteral, readKeyed } from "../db/pages.ts";
import { byBytes, dataSources, questions } from "../db/schema.ts";
import type { Services } from "../services.ts";
import { DEFAULT_PART, inReadersTrees } from "./items.ts";
import { questionFacts } from "./placement.ts";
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
  // Read as it is stored and checked per row, so one this version cannot read is left out alone.
  query: sql<unknown>`${questions.query}`,
  columnCount: sql<number>`jsonb_array_length(${questions.resultColumns})`,
  archivedAt: questions.archivedAt,
};

type Row = {
  id: string;
  collectionId: string | null;
  dashboardId: string | null;
  name: string;
  description: string | null;
  query: unknown;
  columnCount: number;
  archivedAt: Date | null;
};

/**
 * The questions of `datasourceId` the subject may build on, by name as
 * people read names, a part at a time: in a collection they may see, in
 * their own trees, not in the trash (neither they nor where they are),
 * with `query` on everything they read and SQL on the source for one that
 * reads SQL, as a question the client composes on them would be decided.
 * Judged in bounded batches, as search is.
 */
export async function questionSources(
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  datasourceId: string,
  input: { q?: string | undefined; cursor?: string | undefined; limit?: number | undefined },
): Promise<{ questions: SourceQuestion[]; nextCursor: string | null }> {
  const [source] = await services.db
    .select({ id: dataSources.id })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) throw new NoviError("not-found", "There is no such data source.");
  const parts: KeyPart[] = [
    { expr: byBytes(questions.sortKey), kind: "text", direction: "asc" },
    { expr: sql`${questions.id}`, kind: "text", direction: "asc" },
  ];
  const pattern = input.q === undefined ? undefined : `%${likeLiteral(input.q)}%`;
  const where: SQL | undefined = and(
    eq(questions.datasourceId, datasourceId),
    isNull(questions.archivedAt),
    inReadersTrees("question", checker.subject),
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
      return Promise.all(
        rows.map(async (row): Promise<SourceQuestion | null> => {
          const facts = await questionFacts(checker, row, null);
          if (!contentAllows(facts.level, "view") || isTrashed(facts.trash)) return null;
          const query = querySchema.safeParse(row.query);
          if (!query.success) {
            noteLeftOut(services.logger, "question", row.id);
            return null;
          }
          if (!canChangeQuery(await queryAccess(services, checker, query.data))) return null;
          const native = query.data.type === "native";
          return {
            id: row.id,
            name: row.name,
            description: row.description,
            native,
            columnsKnown: !native || row.columnCount > 0,
          };
        }),
      );
    },
  });
  return { questions: part.items, nextCursor: part.nextCursor };
}
