import { NoviError, type UploadImpact } from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { today } from "../access/public-links.ts";
import { namedColumns, uploadRelation } from "../access/upload-uses.ts";
import { managedTable, uploadImpact } from "../access/uploads.ts";
import type { Executor } from "../db/database.ts";
import {
  collections,
  contentGrants,
  dashboards,
  dataSources,
  groups,
  memberships,
  publicLinks,
  questions,
  settings,
  uploads,
  users,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import type { Upload } from "./files.ts";

// Advance when the meaning of a cached upload decision changes independently of its inputs.
const RECEIPT_VERSION = 3;

/** Only for a receipt. A confirmation always resolves everything afresh.
 * Aggregate revisions in the database, without reading any documents.
 * Include the row version for changes without an edit revision, such as
 * remembered SQL columns. Last use of a link and sync progress do not
 * change its audience. */
export async function receiptRevision(services: Services, db: Executor, user: UserSubject) {
  const [revision] = await db
    .select({
      day: today,
      questions: sql<string>`(select md5(string_agg(concat_ws('/',id,revision,xmin),',' order by id)) from ${questions})`,
      dashboards: sql<string>`(select md5(string_agg(concat_ws('/',id,revision,xmin),',' order by id)) from ${dashboards})`,
      collections: sql<string>`(select md5(string_agg(concat_ws('/',id,xmin),',' order by id)) from ${collections})`,
      sources: sql<string>`(select md5(string_agg(concat_ws('/',id,metadata_generation,grants_revision),',' order by id)) from ${dataSources})`,
      grants: sql<string>`(select md5(string_agg(concat_ws('/',group_id,collection_id,level),',' order by group_id,collection_id)) from ${contentGrants})`,
      users: sql<string>`(select md5(string_agg(concat_ws('/',id,revision,active),',' order by id)) from ${users})`,
      groups: sql<string>`(select md5(string_agg(concat_ws('/',id,revision),',' order by id)) from ${groups})`,
      memberships: sql<string>`(select md5(string_agg(concat_ws('/',group_id,user_id),',' order by group_id,user_id)) from ${memberships})`,
      links: sql<string>`(select md5(string_agg(concat_ws('/',id,revision),',' order by id)) from ${publicLinks})`,
      settings: sql<string>`(select md5(string_agg(concat_ws('/',key,xmin),',' order by key)) from ${settings})`,
    })
    .from(uploads)
    .limit(1);
  const digest = services.secrets.digest(
    "upload-receipt",
    JSON.stringify([
      revision,
      user.userId,
      user.isAdmin,
      [...user.groupIds].sort(),
      user.attributes,
    ]),
  );
  return `${RECEIPT_VERSION}:${digest}`;
}

/** Carries the decision out of the rolled-back publication to its failure record. */
export class ImpactChanged extends NoviError {
  readonly receipt: { id: string; plan: Upload["plan"] } | undefined;
  constructor(impact: UploadImpact, receipt?: { row: Upload; revision: string }) {
    super(
      "conflict",
      "What uses this table changed. Check the affected items before trying again.",
      { details: { impact } },
    );
    if (receipt)
      this.receipt = {
        id: receipt.row.id,
        plan: { ...receipt.row.plan, impact, receiptRevision: receipt.revision },
      };
  }
}

/** Read a failure at the sender's current visibility. Refresh a moved
 * decision and its revision together, even when a different server reads it. */
export async function failedImpact(services: Services, user: UserSubject, row: Upload) {
  return transaction(
    services.db,
    async (tx) => {
      if (!(await managedTable(tx, user, row.tableId))) return;
      const revision = await receiptRevision(services, tx, user);
      if (row.plan.receiptRevision === revision) return row.plan.impact;
      const columns = row.plan.impact?.columns ?? [];
      const proposed =
        row.mode === "remove"
          ? null
          : columns.length && row.plan.reading
            ? await uploadRelation(tx, row.tableId, row.physical, row.plan.reading)
            : undefined;
      const impact = await uploadImpact(
        services,
        tx,
        user,
        row.source,
        row.physical,
        columns,
        proposed,
        row.mode,
        row.mode === "replace" && row.plan.reading
          ? namedColumns(row.plan.choices, row.plan.reading)
          : [],
      );
      await tx
        .update(uploads)
        .set({ plan: { ...row.plan, impact, receiptRevision: revision } })
        .where(and(eq(uploads.id, row.id), eq(uploads.stage, "failed")));
      return impact;
    },
    { isolationLevel: "repeatable read" },
  );
}
