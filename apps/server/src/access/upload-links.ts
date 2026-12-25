import { nameInCopySql } from "@novi/connectors";
import { linkReference, type RelationInfo, storedName, type UploadImpact } from "@novi/core";
import { type Calculation, calculationWords, type InputField, listsTargets } from "@novi/query";
import { and, gt, isNull, or, sql } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { publicLinks, type tables } from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { publishedLayout } from "../sharing/visit.ts";
import { linkFacts, linkStates, mayManageLinks, publicSettings, today } from "./public-links.ts";
import { type namesTable, uploadUses } from "./upload-uses.ts";

type Summary = NonNullable<UploadImpact["links"]>;
const group = () => ({ count: 0, references: [] as string[] });

/** About how much of a calculation's words a mapping carries. A formula can be far longer. */
const CALCULATION_SHOWN = 200;

/** Count each live address once. Only a link manager, who may review the whole publication, sees
 * even its reference, or what an output calculates and from which rows. No card title or label
 * leaves the private graph. */
export async function uploadLinks(
  services: Services,
  db: Executor,
  subject: UserSubject,
  table: typeof tables.$inferSelect,
  current: RelationInfo,
  proposed: RelationInfo | null | undefined,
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
    collisions: group(),
    missingSql: group(),
    mayRead: false,
  };
  const exposures: NonNullable<Summary["exposures"]> = [];
  const losses: NonNullable<Summary["losses"]> = [];
  const identities: unknown[] = [];
  const states = await linkStates(db, rows);
  const prior = new Set(current.columns.map((c) => c.name));
  const next = new Set((proposed === undefined ? current : proposed)?.columns.map((c) => c.name));
  const added = [...next].filter((name) => !prior.has(name));
  const lost = [...prior].filter((name) => !next.has(name));
  // A statement names a column as the copy spells it, which can change under a field that stays.
  const spelled = new Set(
    (proposed === undefined ? current : proposed)?.columns.map((c) => nameInCopySql(storedName(c))),
  );
  const lostToSql = current.columns.filter((c) => !spelled.has(nameInCopySql(storedName(c))));
  const shown = new Set<string>(),
    choices = new Set<string>(),
    used = new Set<string>(),
    possible = new Set<string>(),
    possibleGone = new Set<string>(),
    gone = new Set<string>();
  // A name typed for a column can be a field's own in other letters.
  const inAnyCase = new Map([...next].map((name) => [name.toLowerCase(), name]));
  const candidates = new Set([
    ...added,
    ...renamed.map((name) => inAnyCase.get(name.toLowerCase()) ?? name),
  ]);
  const fromFile = (field: InputField) =>
    field.datasourceId === source && field.schema === table.schema && field.table === table.name;
  for (const row of rows) {
    if (states.get(row.id)?.state !== "works" || row.copy.version !== 2) continue;
    const { copy } = row;
    const add = (to: Summary["broken"]) => {
      to.count++;
      if (identify) to.references.push(linkReference(row.number));
    };
    add(summary);
    const sqlNames = new Set<string>();
    let bound = copy.tables.some((t) => t.id === table.id);
    let direct = bound;
    let missingName = false;
    const hasSql = copy.nativeSources.includes(source);
    for (const {
      id,
      snapshot: { query },
    } of copy.questions) {
      if (query.type !== "native" || query.datasourceId !== source) continue;
      const input = names(query);
      bound ||= input.kind === "field";
      direct ||= input.kind !== "possible";
      missingName ||= lostToSql.some((column) => input.names(storedName(column)));
      for (const name of copy.outputs[id] ?? []) sqlNames.add(name);
    }
    add(direct ? summary.direct : summary.uncertain);
    summary.mayRead ||= !bound;
    // Even an unrelated addition can make a join ambiguous or change
    // one side of a union. Only the engine could prove the outcome.
    const risk = hasSql && proposed !== undefined;
    if (risk) add(summary.atRisk);
    if (added.some((name) => sqlNames.has(name))) add(summary.collisions);
    if (missingName) add(summary.missingSql);
    // SQL can return a field under an unrelated alias or name its table dynamically.
    if (hasSql) {
      for (const name of candidates) possible.add(name);
      for (const { name } of lostToSql) possibleGone.add(name);
    }
    const missing = new Set<string>();
    const mappings = new Map<
      string,
      { field: string; outputs: string[]; used: boolean; calculation: Calculation | undefined }
    >();
    const definitions = new Map<string, number>();
    let broken = false,
      filters = false;
    if (direct && (proposed !== undefined || renamed.length)) {
      const comparison = await uploadUses(services, db, source, table.name, proposed, names, copy);
      const questions = new Map(copy.questions.map((q) => [q.id, q.snapshot.query]));
      const { cards, parameters } = publishedLayout(row);
      let unresolved = false;
      for (const card of cards) {
        if (card.kind !== "question") continue;
        const query = questions.get(card.questionId);
        if (!query) continue;
        const {
          prior,
          future,
          broken: failed,
        } = await comparison.read(query, undefined, card.questionId);
        broken ||= failed;
        unresolved ||= !future.valid;
        const kept = new Set(future.outputs.map((output) => output.name));
        for (const { name, fields } of prior.outputs) {
          if (name === null) continue;
          if (future.valid && !kept.has(name)) missing.add(name);
          for (const field of fields)
            if (fromFile(field) && !next.has(field.column)) gone.add(field.column);
        }
        for (const { name, fields, calculation } of future.outputs) {
          const reached = fields.filter((f) => fromFile(f) && candidates.has(f.column));
          const computed = identify && reached.length ? (calculation?.definition() ?? "") : "";
          if (!definitions.has(computed)) definitions.set(computed, definitions.size);
          for (const field of reached) {
            const onlyUsed = field.role !== "value";
            (onlyUsed ? used : shown).add(field.column);
            if (!identify || name === null) continue;
            // Outputs are listed together only where each computes the same, in the same words.
            const key = JSON.stringify([
              field.column,
              onlyUsed,
              calculation?.words,
              definitions.get(computed),
            ]);
            const mapping = mappings.get(key) ?? {
              field: field.column,
              outputs: [],
              used: onlyUsed,
              calculation,
            };
            if (!mapping.outputs.includes(name)) mapping.outputs.push(name);
            mappings.set(key, mapping);
          }
        }
        for (const { parameterId, target } of card.wiring ?? []) {
          const parameter = parameters.find((p) => p.id === parameterId);
          if (!parameter) continue;
          const wire = await comparison.read(query, { type: parameter.type, target });
          filters ||= wire.broken;
          if (!listsTargets(parameter)) continue;
          unresolved ||= !wire.future.valid;
          for (const { fields } of wire.future.outputs)
            for (const field of fields)
              if (fromFile(field) && candidates.has(field.column))
                (field.role === "value" ? choices : used).add(field.column);
        }
      }
      // A second missing field can prevent tracing this one until a later
      // upload. The same publication can then answer without a fresh review.
      if (unresolved && candidates.size)
        for (const { name } of copy.inputs[table.id] ?? [])
          if (candidates.has(name)) possible.add(name);
      const calculated = [...mappings.values()].flatMap((mapping) => mapping.calculation ?? []);
      const words = calculationWords(calculated, CALCULATION_SHOWN);
      for (const { field, outputs, used, calculation } of mappings.values())
        exposures.push({
          reference: linkReference(row.number),
          field,
          outputs,
          ...(calculation ? { calculated: true, calculation: words.get(calculation) } : {}),
          ...(used ? { used: true } : {}),
        });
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
    used: [...candidates].filter(
      (name) => used.has(name) && !shown.has(name) && !choices.has(name),
    ),
    choices: [...candidates].filter((name) => choices.has(name)),
    possible: [...candidates].filter(
      (name) => !shown.has(name) && !choices.has(name) && possible.has(name),
    ),
    private: added.filter(
      (name) => !shown.has(name) && !choices.has(name) && !used.has(name) && !possible.has(name),
    ),
    gone: lost.filter((name) => gone.has(name)),
    possibleGone: lostToSql
      .filter(({ name }) => !gone.has(name) && possibleGone.has(name))
      .map(storedName),
  };
  return { summary: { ...summary, columns, losses, exposures }, identities };
}
