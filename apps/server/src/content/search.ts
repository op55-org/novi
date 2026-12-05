import type { Item } from "@novi/core";
import { and, asc, desc, ilike, isNull, or } from "drizzle-orm";
import type { AccessChecker } from "../access/checker.ts";
import { collections, dashboards, questions } from "../db/schema.ts";
import type { Services } from "../services.ts";
import { type ItemType, visibleItems } from "./items.ts";

/**
 * Search over names and descriptions of what a person may see. Matching is
 * a case-insensitive substring match in the database; access is then judged
 * on a bounded set of candidates, so a search costs the same whatever the
 * size of the installation. A search without words lists the most recently
 * changed, judged the same way.
 */

/** Candidates read per type before access is judged. */
const CANDIDATES = 200;

/** `text` as a LIKE pattern that matches it literally anywhere. */
function containing(text: string): string {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

export async function search(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  input: { q?: string | undefined; type?: ItemType | undefined; limit?: number | undefined },
): Promise<Item[]> {
  const pattern = input.q === undefined ? undefined : containing(input.q);
  const wants = (type: ItemType) => input.type === undefined || input.type === type;
  // With words, candidates in name order; without, the most recently changed.
  const candidates = (table: typeof collections | typeof dashboards | typeof questions) => ({
    where: and(
      isNull(table.archivedAt),
      pattern === undefined
        ? undefined
        : or(ilike(table.name, pattern), ilike(table.description, pattern)),
    ),
    order: pattern === undefined ? desc(table.updatedAt) : asc(table.name),
  });
  const of = {
    collections: candidates(collections),
    dashboards: candidates(dashboards),
    questions: candidates(questions),
  };
  const [collectionRows, dashboardRows, questionRows] = await Promise.all([
    wants("collection")
      ? services.db
          .select()
          .from(collections)
          .where(of.collections.where)
          .orderBy(of.collections.order)
          .limit(CANDIDATES)
      : [],
    wants("dashboard")
      ? services.db
          .select()
          .from(dashboards)
          .where(of.dashboards.where)
          .orderBy(of.dashboards.order)
          .limit(CANDIDATES)
      : [],
    wants("question")
      ? services.db
          .select()
          .from(questions)
          .where(of.questions.where)
          .orderBy(of.questions.order)
          .limit(CANDIDATES)
      : [],
  ]);
  const items = (
    await visibleItems(services, checker, {
      collections: collectionRows,
      dashboards: dashboardRows,
      questions: questionRows,
    })
  ).filter((item) => !item.archived);
  const needle = input.q?.toLowerCase();
  if (needle === undefined) {
    return items
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name))
      .slice(0, input.limit ?? 50);
  }
  const rank = (item: Item) => {
    const name = item.name.toLowerCase();
    if (name === needle) return 0;
    if (name.startsWith(needle)) return 1;
    if (name.includes(needle)) return 2;
    return 3;
  };
  return items
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    .slice(0, input.limit ?? 50);
}
