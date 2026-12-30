import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createSampleDatabase } from "@novi/connectors";
import { isNoviError } from "@novi/core";
import { and, eq, isNull, sql } from "drizzle-orm";
import { accessFor } from "../access/checker.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import { dataSources, settings } from "../db/schema.ts";
import { systemSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { createDatasource } from "./datasources.ts";
import { engineWarning } from "./engine-hosts.ts";

/**
 * The sample data source: a small online shop's database, added to a new
 * installation so that the first person in has something to explore.
 *
 * It is offered once. An administrator who deletes it does not get it back,
 * and an installation that already had data sources when this release first
 * started is left alone.
 */

/** The setting that records the offer: the sample source's id, or null when none was added. */
const SAMPLE_SETTING = "sample-data";
const SAMPLE_FILE = "sample.sqlite";
const SAMPLE_NAME = "Sample data";

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * Adds the sample data source on an installation's first start, and writes
 * its file again if the source is still there but the file is not (a
 * container started without the volume it was made on).
 *
 * Servers that start at the same moment on an empty installation all get
 * here. The data source's unique name lets one of them add it; the others
 * find it added, and each makes sure its own disk holds the file.
 */
export async function ensureSampleDatasource(services: Services): Promise<void> {
  const { config, db, logger } = services;
  if (!services.engines.get("sqlite")) return;
  const path = join(config.filesDir, SAMPLE_FILE);
  await mkdir(config.filesDir, { recursive: true });

  const write = () =>
    createSampleDatabase(path, { engineEnded: engineWarning(logger, "creating sample data") });
  const writeIfMissing = async () => {
    if (await exists(path)) return;
    await write();
    logger.info("Wrote the sample database; its file was missing.", { path });
  };

  const [offer] = await db.select().from(settings).where(eq(settings.key, SAMPLE_SETTING));
  if (offer) {
    const id = (offer.value as { datasourceId: string | null }).datasourceId;
    if (id === null) return;
    const [source] = await db
      .select({ id: dataSources.id })
      .from(dataSources)
      .where(eq(dataSources.id, id));
    if (source) await writeIfMissing();
    return;
  }

  const record = (datasourceId: string | null) =>
    db
      .insert(settings)
      .values({ key: SAMPLE_SETTING, value: { datasourceId }, updatedAt: services.clock.now() })
      .onConflictDoNothing();

  // The sample another server added a moment ago, or one whose offer was
  // never recorded because that server stopped in between: the source of
  // that name which no person made.
  const added = async (): Promise<{ id: string; path: unknown } | undefined> => {
    const [row] = await db
      .select({ id: dataSources.id, settings: dataSources.settings })
      .from(dataSources)
      .where(
        and(
          eq(dataSources.name, SAMPLE_NAME),
          eq(dataSources.engine, "sqlite"),
          isNull(dataSources.createdBy),
        ),
      );
    return row && { id: row.id, path: row.settings.path };
  };

  const [existing] = await db.select({ id: dataSources.id }).from(dataSources).limit(1);
  if (existing) {
    const sample = await added();
    if (sample?.path === path) await writeIfMissing();
    await record(sample?.id ?? null);
    return;
  }

  await write();
  const subject = systemSubject("sample-data");
  try {
    const source = await createDatasource(
      services,
      accessFor(services, subject),
      { subject, request: null },
      {
        name: SAMPLE_NAME,
        description:
          "About three years of a small online shop: customers, products, orders, reviews, and page views. Made up, and safe to explore.",
        engine: "sqlite",
        settings: { path },
        access: "query",
      },
    );
    await record(source.id);
    logger.info("Added the sample data source.", { path });
  } catch (error) {
    // Another server added it first. The file this one wrote is the same data.
    if (!isNoviError(error) || error.code !== "conflict" || (await added()) === undefined) {
      throw error;
    }
  }
}

/**
 * Whether an installation holds nothing but the sample data it came with,
 * or not even that: no other data source, and no uploaded table. Which
 * source is the sample is what was recorded when it was offered, whatever
 * it is called now.
 */
export async function onlySampleData(db: Executor): Promise<boolean> {
  const [row] = rowsOf(
    await db.execute(sql`
      select not exists (
          select 1 from data_sources d where d.id is distinct from (
            select (s.value ->> 'datasourceId')::uuid from settings s where s.key = ${SAMPLE_SETTING})
        ) and not exists (select 1 from tables t where t.uploaded_by is not null and t.active)
        as only_sample`),
  );
  return row?.only_sample === true;
}
