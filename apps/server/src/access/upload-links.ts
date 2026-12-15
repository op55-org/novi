import { linkReference, type RelationInfo, type UploadImpact } from "@novi/core";
import { and, gt, isNull, or, sql } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { publicLinks, type tables } from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { linkFacts, linkState, mayManageLinks, publicSettings, today } from "./public-links.ts";
import { mentionsTable, uploadUses } from "./upload-uses.ts";

type Summary = NonNullable<UploadImpact["links"]>;
const group = () => ({ count: 0, references: [] as string[] });

/** Count each live address once. Only a link manager sees even its
 * reference. No query, card title or label leaves the private graph. */
export async function uploadLinks(
  services: Services,
  db: Executor,
  subject: UserSubject,
  table: typeof tables.$inferSelect,
  proposed: RelationInfo | null | undefined,
) {
  const policy = await publicSettings(db);
  if (!policy.enabled) return;
  const identify = mayManageLinks(subject, "list", policy.enabled);
  const source = table.datasourceId;
  const rows = await db
    .select({ ...linkFacts, number: publicLinks.number, copy: publicLinks.copy })
    .from(publicLinks)
    .where(
      and(
        isNull(publicLinks.stoppedAt),
        or(isNull(publicLinks.ends), gt(publicLinks.ends, today)),
        sql`${publicLinks.copy}->>'version'='2'`,
        or(
          sql`${publicLinks.copy}->'tables' @> ${JSON.stringify([{ id: table.id }])}::jsonb`,
          sql`${publicLinks.copy}->'nativeSources' @> ${JSON.stringify([source])}::jsonb`,
        ),
      ),
    )
    .orderBy(publicLinks.number);
  const summary: Summary = { ...group(), broken: group(), filters: group(), uncertain: group() };
  const identities: unknown[] = [];
  for (const row of rows) {
    if ((await linkState(db, row)).state !== "works") continue;
    const { copy } = row;
    const add = (to: Summary["broken"]) => {
      to.count++;
      if (identify) to.references.push(linkReference(row.number));
    };
    add(summary);
    const direct =
      copy.tables.some((t) => t.id === table.id) ||
      copy.questions.some(
        ({ snapshot: { query } }) =>
          query.type === "native" &&
          query.datasourceId === source &&
          mentionsTable(query, table.name),
      );
    let broken = false,
      filters = false;
    if (!direct) add(summary.uncertain);
    else if (proposed !== undefined) {
      const comparison = await uploadUses(services, db, source, table.name, proposed, copy);
      const questions = new Map(copy.questions.map((q) => [q.id, q.snapshot.query]));
      const cards = copy.dashboard?.cards ?? [
        { kind: "question" as const, questionId: copy.target.id, wiring: [] },
      ];
      for (const card of cards) {
        if (card.kind !== "question") continue;
        const query = questions.get(card.questionId);
        if (!query) continue;
        broken ||= await comparison.breaks(query);
        for (const { parameterId, target } of card.wiring ?? []) {
          const parameter = copy.dashboard?.parameters.find((p) => p.id === parameterId);
          if (parameter)
            filters ||= await comparison.breaks(query, { type: parameter.type, target });
        }
      }
      if (broken) add(summary.broken);
      if (filters) add(summary.filters);
    }
    identities.push(["link", row.id, row.publicationId, direct, broken, filters]);
  }
  if (summary.count) return { summary, identities };
}
