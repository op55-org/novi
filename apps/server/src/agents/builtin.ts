import { novisOwn } from "@novi/core";
import type { AnyTool } from "./registry.ts";
import { checkQuery } from "./tools/check-query.ts";
import { describeTable } from "./tools/describe-table.ts";
import { draftDashboard } from "./tools/draft-dashboard.ts";
import { draftQuestion } from "./tools/draft-question.ts";
import { findContent } from "./tools/find-content.ts";
import { listDataSources } from "./tools/list-data-sources.ts";
import { listTables } from "./tools/list-tables.ts";
import { publishDraft } from "./tools/publish-draft.ts";
import { readDashboard } from "./tools/read-dashboard.ts";
import { readHistory } from "./tools/read-history.ts";
import { readQuestion } from "./tools/read-question.ts";
import { readVersion } from "./tools/read-version.ts";
import { runQuery } from "./tools/run-query.ts";

/**
 * Novi's own tools, in the order clients list them: finding and reading
 * first, then queries, then drafts and publishing. A build adds its own by
 * giving `startNovi` these and more.
 */
export function builtinTools(): AnyTool[] {
  return novisOwn([
    findContent,
    readQuestion,
    readDashboard,
    readHistory,
    readVersion,
    listDataSources,
    listTables,
    describeTable,
    checkQuery,
    runQuery,
    draftQuestion,
    draftDashboard,
    publishDraft,
  ]);
}
