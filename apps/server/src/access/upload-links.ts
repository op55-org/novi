import { linkReference, type RelationInfo, type UploadImpact } from "@novi/core";
import { and, gt, isNull, or, sql } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { publicLinks, type tables } from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { linkFacts, linkStates, mayManageLinks, publicSettings, today } from "./public-links.ts";
import { type namesTable, uploadUses } from "./upload-uses.ts";

type Summary = NonNullable<UploadImpact["links"]>;
const group = () => ({ count: 0, references: [] as string[] });

/** Count each live address once. Only a link manager sees even its
 * reference. No query, card title or label leaves the private graph. */
export async function uploadLinks(
  services: Services,
  db: Executor,
  subject: UserSubject,
  table: typeof tables.$inferSelect,
  current: RelationInfo,
  proposed: RelationInfo | null | undefined,
  changed: string[],
  renamed: string[],
  names: ReturnType<typeof namesTable>,
) {
  const policy = await publicSettings(db);
  if (!policy.enabled) return;
  const identify = mayManageLinks(subject, "list", policy.enabled);
  const source = table.datasourceId;
  const rows = await db
    .select({
      ...linkFacts,
      number: publicLinks.number,
      revision: publicLinks.revision,
      copy: publicLinks.copy,
    })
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
  const summary = {
    ...group(),
    direct: group(),
    broken: group(),
    filters: group(),
    uncertain: group(),
    fewer: group(),
    atRisk: group(),
  };
  const losses: NonNullable<Summary["losses"]> = [];
  const identities: unknown[] = [];
  const states = await linkStates(db, rows);
  const prior = new Set(current.columns.map((c) => c.name));
  const next = new Set((proposed === undefined ? current : proposed)?.columns.map((c) => c.name));
  const added = [...next].filter((name) => !prior.has(name));
  const lost = [...prior].filter((name) => !next.has(name));
  const shown = new Set<string>(),
    possible = new Set<string>(),
    possibleGone = new Set<string>(),
    gone = new Set<string>();
  const candidates = new Set([...added, ...renamed]);
  for (const row of rows) {
    if (states.get(row.id)?.state !== "works" || row.copy.version !== 2) continue;
    const { copy } = row;
    const add = (to: Summary["broken"]) => {
      to.count++;
      if (identify) to.references.push(linkReference(row.number));
    };
    add(summary);
    const sqlNames = new Set<string>();
    let direct = copy.tables.some((t) => t.id === table.id);
    let namedSql = false;
    for (const {
      id,
      snapshot: { query },
    } of copy.questions) {
      if (query.type !== "native" || query.datasourceId !== source) continue;
      if (names(query)) {
        namedSql = true;
        direct = true;
      }
      for (const name of copy.outputs[id] ?? []) sqlNames.add(name);
    }
    add(direct ? summary.direct : summary.uncertain);
    // A star can expand into an approved alias. The engine alone knows
    // whether the statement now returns the name twice or omits it.
    const collision = added.some((name) => sqlNames.has(name));
    const risk =
      collision || (namedSql && (proposed === null || changed.some((c) => prior.has(c))));
    if (risk) add(summary.atRisk);
    for (const name of candidates) if (sqlNames.has(name)) possible.add(name);
    for (const name of lost) if (sqlNames.has(name)) possibleGone.add(name);
    const missing = new Set<string>();
    const inputs = new Set(copy.inputs[table.id]?.map((c) => c.name));
    let broken = false,
      filters = false;
    if (direct && (proposed !== undefined || renamed.length)) {
      const comparison = await uploadUses(services, db, source, table.name, proposed, names, copy);
      const questions = new Map(copy.questions.map((q) => [q.id, q.snapshot.query]));
      const cards = copy.dashboard?.cards ?? [
        { kind: "question" as const, questionId: copy.target.id, wiring: [] },
      ];
      for (const card of cards) {
        if (card.kind !== "question") continue;
        const query = questions.get(card.questionId);
        if (!query) continue;
        const reading = await comparison.read(query, undefined, card.questionId);
        broken ||= reading.broken;
        const future = new Set(reading.future.columns);
        if (reading.prior.direct && reading.prior.valid && reading.future.valid)
          for (const name of reading.prior.columns) if (!future.has(name)) missing.add(name);
        if (reading.future.direct)
          for (const name of candidates) if (inputs.has(name) && future.has(name)) shown.add(name);
        if (reading.prior.direct)
          for (const name of lost)
            if (inputs.has(name) && reading.prior.columns.includes(name) && !future.has(name))
              gone.add(name);
        for (const { parameterId, target } of card.wiring ?? []) {
          const parameter = copy.dashboard?.parameters.find((p) => p.id === parameterId);
          if (parameter)
            filters ||= (await comparison.read(query, { type: parameter.type, target })).broken;
        }
      }
      if (broken) add(summary.broken);
      if (filters) add(summary.filters);
      if (missing.size) {
        add(summary.fewer);
        if (identify) losses.push({ reference: linkReference(row.number), columns: [...missing] });
      }
    }
    identities.push([
      "link",
      row.id,
      row.publicationId,
      row.revision,
      direct,
      broken,
      filters,
      [...missing],
      risk,
    ]);
  }
  if (!summary.count) return;
  const columns = {
    shown: [...candidates].filter((name) => shown.has(name)),
    possible: [...candidates].filter((name) => !shown.has(name) && possible.has(name)),
    private: added.filter((name) => !shown.has(name) && !possible.has(name)),
    gone: lost.filter((name) => gone.has(name)),
    possibleGone: lost.filter((name) => !gone.has(name) && possibleGone.has(name)),
  };
  return { summary: { ...summary, columns, losses }, identities };
}
