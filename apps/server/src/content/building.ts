import { takesBuiltQuestions } from "@novi/query";
import type { AccessChecker } from "../access/checker.ts";
import { onSteadyAccess } from "../access/steady.ts";
import { queriesSource } from "../datasources/datasources.ts";
import { hasBuildableTable } from "../datasources/metadata.ts";
import { dataSources } from "../db/schema.ts";
import type { EngineDefinition } from "../engines.ts";
import type { Services } from "../services.ts";
import { hasQuestionToBuildOn } from "./sources.ts";

/**
 * Whether there is any data the subject may build a question on, which is
 * when a page offers a new one: a table or a saved question that the
 * builder's own lists would give them on a data source, or a source of
 * theirs whose first sync has not ended. Each list is read to the first
 * thing in it, the next only where the one before holds nothing.
 */
export const anyToAsk = (
  services: Pick<Services, "db" | "secrets" | "logger" | "engines">,
  checker: AccessChecker,
): Promise<boolean> =>
  onSteadyAccess(checker, async () => {
    const sources = await services.db
      .select({
        id: dataSources.id,
        engine: dataSources.engine,
        status: dataSources.syncStatus,
        lastSyncedAt: dataSources.lastSyncedAt,
      })
      .from(dataSources);
    await checker.loadDataGrants(sources.map((source) => source.id));
    const engines = new Map<string, EngineDefinition>();
    let coming = false;
    for (const source of sources) {
      const engine = services.engines.get(source.engine);
      if (!engine || !takesBuiltQuestions(engine.driver.capabilities)) continue;
      if (!(await queriesSource(checker, source.id))) continue;
      engines.set(source.id, engine);
      const syncing = source.status === "pending" || source.status === "running";
      if (syncing && source.lastSyncedAt === null) coming = true;
    }
    if (engines.size === 0) return false;
    return (
      coming ||
      (await hasBuildableTable(services, checker, [...engines.keys()])) ||
      (await hasQuestionToBuildOn(services, checker, engines))
    );
  });
