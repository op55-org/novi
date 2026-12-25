import { isDeepStrictEqual } from "node:util";
import type { FileChoices, FileReading, UploadImpact } from "@novi/core";
import { and, eq } from "drizzle-orm";
import { namedColumns, uploadRelation } from "../access/upload-uses.ts";
import { managedTable, queryableUploads, uploadAudience, uploadImpact } from "../access/uploads.ts";
import type { Executor } from "../db/database.ts";
import { dataSources, uploads } from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { changed, type Upload } from "./files.ts";
import { ImpactChanged, receiptRevision } from "./receipt.ts";

/** Columns the person chose to keep. */
export const kept = (reading: FileReading) => reading.columns.filter((c) => !c.omit);
function sameType(a: FileReading["columns"][number], b: FileReading["columns"][number]) {
  const type = (c: typeof a) =>
    c.type === "month-first" || c.type === "day-first" ? "date" : c.type;
  return type(a) === type(b) && a.scale === b.scale;
}

/** What will change, read under the same rules at preview, confirmation and publication. */
export async function account(
  services: Services,
  db: Executor,
  user: UserSubject,
  row: Upload,
  reading: FileReading,
  choices: FileChoices = row.plan.choices,
) {
  const [source] = await db
    .select({ zone: dataSources.timeZone })
    .from(dataSources)
    .where(eq(dataSources.id, row.source));
  const timeZone = source?.zone ?? (await readInstanceSettings(db)).reportTimeZone;
  let problem: string | null = null;
  let columnOrder: string[] | undefined;
  const changedColumns: string[] = [];
  if (row.mode !== "create") {
    const table = await managedTable(db, user, row.tableId);
    if (!table) throw changed();
    if (row.revision !== table.uploadRevision) throw changed();
    const [first] = await db
      .select({ plan: uploads.plan })
      .from(uploads)
      .where(and(eq(uploads.tableId, row.tableId), eq(uploads.stage, "done")))
      .orderBy(uploads.generation)
      .limit(1);
    if (!first?.plan.reading) throw changed();
    const incoming = kept(reading);
    const next = new Map(incoming.map((c) => [c.name, c]));
    const existing = kept(first.plan.reading);
    for (const prior of existing) {
      const match = next.get(prior.name);
      if (!match || !sameType(prior, match)) {
        if (row.mode === "replace") changedColumns.push(prior.name);
        if (row.mode === "append")
          problem ??= match
            ? `Give “${prior.name}” the same type and decimal places as the table.`
            : `The file needs a column called “${prior.name}”.`;
      }
      next.delete(prior.name);
    }
    if (row.mode === "replace") changedColumns.push(...next.keys());
    if (row.mode === "replace" && !changedColumns.length) {
      // Positional SQL sees the table's order, even after several replacements.
      const order = first.plan.columnOrder ?? existing.map((c) => c.name);
      if (order.some((name, i) => incoming[i]?.name !== name)) columnOrder = order;
    }
    if (row.mode === "append" && next.size)
      problem ??= `Leave out “${next.keys().next().value}”. The table has no such column.`;
  }
  const proposed = changedColumns.length
    ? await uploadRelation(db, row.tableId, row.physical, reading)
    : undefined;
  const groups = await uploadAudience(services, db, row.source, row.tableId, proposed);
  const allowed = await queryableUploads(
    services,
    db,
    user,
    [{ id: row.tableId, source: row.source }],
    proposed,
  );
  return {
    columnOrder,
    groups,
    canQuery: allowed.has(row.tableId),
    problem,
    timeZone,
    impact: await uploadImpact(
      services,
      db,
      user,
      row.source,
      row.physical,
      changedColumns,
      proposed,
      row.mode,
      row.mode === "replace" ? namedColumns(choices, reading) : [],
    ),
  };
}

/** A refusal carries the fresh, visibility-limited account of affected uses. */
export function checkImpact(
  prior: UploadImpact | undefined,
  impact: UploadImpact,
  receipt?: { row: Upload; revision: string },
) {
  if (!isDeepStrictEqual(prior, impact)) throw new ImpactChanged(impact, receipt);
}

/** Recompute every decision the preview described, even for the same table revision. */
export async function checkReview(
  services: Services,
  tx: Executor,
  user: UserSubject,
  row: Upload,
) {
  const plan = row.plan;
  const receipt =
    row.stage === "reading" && row.mode !== "create"
      ? { row, revision: await receiptRevision(services, tx, user) }
      : undefined;
  if (row.mode === "remove") {
    checkImpact(
      plan.impact,
      await uploadImpact(services, tx, user, row.source, row.physical, [], null),
      receipt,
    );
    return;
  }
  if (!plan.reading) throw changed();
  const check = await account(services, tx, user, row, plan.reading);
  checkImpact(plan.impact, check.impact, receipt);
  if (
    check.problem ||
    !isDeepStrictEqual(check.columnOrder, plan.columnOrder) ||
    check.timeZone !== plan.timeZone ||
    check.canQuery !== plan.canQuery ||
    !isDeepStrictEqual(check.groups, plan.groups)
  )
    throw changed();
}
