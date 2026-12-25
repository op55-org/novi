import { type DownloadOutcome, downloadCutSchema, errorCodeSchema, NoviError } from "@novi/core";
import { and, eq, isNull } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { CUT_CODES, queryExecutions } from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";

/**
 * How a download ended, for the person who downloaded it and nobody else:
 * not an administrator, not an agent acting for them, and not a public
 * link's visitor, who runs as its publisher. It says no more than the file they hold: how many rows
 * are in it, and whether they are all. One of another person's, one that
 * was never made, and one still under way are refused in the same words,
 * so an id tells nobody of a download that is not theirs.
 *
 * It is read from the download's record, which every server writes before
 * the last of a file that ended is sent (`pipeline/download.ts`), and which
 * is kept as long as the installation keeps its runs.
 */
export async function downloadOutcome(
  db: Executor,
  subject: UserSubject,
  id: string,
): Promise<DownloadOutcome> {
  const [run] =
    subject.link || subject.invocation !== null
      ? []
      : await db
          .select({ rowCount: queryExecutions.rowCount, code: queryExecutions.errorCode })
          .from(queryExecutions)
          .where(
            and(
              eq(queryExecutions.id, id),
              eq(queryExecutions.userId, subject.userId),
              eq(queryExecutions.context, "download"),
              isNull(queryExecutions.publicLinkId),
            ),
          );
  if (!run) {
    throw new NoviError("not-found", "There is no such download of yours, or it has not ended.");
  }
  const rows = run.rowCount ?? 0;
  if (run.code === null) return { state: "whole", rows };
  const cut = downloadCutSchema.options.find((each) => CUT_CODES[each] === run.code);
  if (cut !== undefined) return { state: "cut", rows, cut };
  return { state: "failed", rows, code: errorCodeSchema.catch("internal").parse(run.code) };
}
