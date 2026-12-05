import type { Item } from "@novi/core";
import { and, asc, ilike, isNull, or } from "drizzle-orm";
import type { AccessChecker } from "../access/checker.ts";
import { collections, dashboards, questions } from "../db/schema.ts";
import type { Services } from "../services.ts";
import { type ItemType, visibleItems } from "./items.ts";

/**
 * Search over names and descriptions of what a person may see. Matching is
 * a case-insensitive substring match in the database; access is then judged
 * on a bounded set of candidates, so a search costs the same whatever the
 * size of the installation.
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
  input: { q: string; type?: ItemType | undefined; limit?: number | undefined },
): Promise<Item[]> {
  const pattern = containing(input.q);
  const wants = (type: ItemType) => input.type === undefined || input.type === type;
  const [collectionRows, dashboardRows, questionRows] = await Promise.all([
    wants("collection")
      ? services.db
          .select()
          .from(collections)
          .where(
            and(
              isNull(collections.archivedAt),
              or(ilike(collections.name, pattern), ilike(collections.description, pattern)),
            ),
          )
          .orderBy(asc(collections.name))
          .limit(CANDIDATES)
      : [],
    wants("dashboard")
      ? services.db
          .select()
          .from(dashboards)
          .where(
            and(
              isNull(dashboards.archivedAt),
              or(ilike(dashboards.name, pattern), ilike(dashboards.description, pattern)),
            ),
          )
          .orderBy(asc(dashboards.name))
          .limit(CANDIDATES)
      : [],
    wants("question")
      ? services.db
          .select()
          .from(questions)
          .where(
            and(
              isNull(questions.archivedAt),
              or(ilike(questions.name, pattern), ilike(questions.description, pattern)),
            ),
          )
          .orderBy(asc(questions.name))
          .limit(CANDIDATES)
      : [],
  ]);
  const items = await visibleItems(services, checker, {
    collections: collectionRows,
    dashboards: dashboardRows,
    questions: questionRows,
  });
  const needle = input.q.toLowerCase();
  const rank = (item: Item) => {
    const name = item.name.toLowerCase();
    if (name === needle) return 0;
    if (name.startsWith(needle)) return 1;
    if (name.includes(needle)) return 2;
    return 3;
  };
  return items
    .filter((item) => !item.archived)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    .slice(0, input.limit ?? 50);
}
