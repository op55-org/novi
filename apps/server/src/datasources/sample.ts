import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createSampleDatabase } from "@novi/connectors";
import { eq } from "drizzle-orm";
import { accessFor } from "../access/checker.ts";
import { dataSources, settings } from "../db/schema.ts";
import { systemSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { createDatasource } from "./datasources.ts";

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
 */
export async function ensureSampleDatasource(services: Services): Promise<void> {
  const { config, db, logger } = services;
  if (!services.drivers.get("sqlite")) return;
  const path = join(config.filesDir, SAMPLE_FILE);
  await mkdir(config.filesDir, { recursive: true });

  const [offer] = await db.select().from(settings).where(eq(settings.key, SAMPLE_SETTING));
  if (offer) {
    const id = (offer.value as { datasourceId: string | null }).datasourceId;
    if (id === null) return;
    const [source] = await db
      .select({ id: dataSources.id })
      .from(dataSources)
      .where(eq(dataSources.id, id));
    if (source && !(await exists(path))) {
      await createSampleDatabase(path);
      logger.info("Wrote the sample database again; its file was missing.", { path });
    }
    return;
  }

  const record = (datasourceId: string | null) =>
    db
      .insert(settings)
      .values({ key: SAMPLE_SETTING, value: { datasourceId }, updatedAt: services.clock.now() })
      .onConflictDoNothing();

  const [existing] = await db.select({ id: dataSources.id }).from(dataSources).limit(1);
  if (existing) {
    await record(null);
    return;
  }

  await createSampleDatabase(path);
  const subject = systemSubject("sample-data");
  const source = await createDatasource(
    services,
    accessFor(services, subject),
    { subject, request: null },
    {
      name: SAMPLE_NAME,
      description:
        "Three years of a small online shop: customers, products, orders, reviews, and page views. Made up, and safe to explore.",
      engine: "sqlite",
      settings: { path },
      access: "query",
    },
  );
  await record(source.id);
  logger.info("Added the sample data source.", { path });
}
