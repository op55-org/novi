import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { READS_JOB, readsKey } from "../src/content/reads.ts";
import { advanceMetadataGeneration } from "../src/datasources/metadata.ts";
import { dataSources, jobs } from "../src/db/schema.ts";
import { transaction } from "../src/db/transactions.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";

/**
 * Raising a source's metadata generation makes what its questions read
 * through keys due, and a list hides a due question from everyone but its
 * own person. So the raise itself queues the job that works them out again,
 * in the raise's transaction: whatever raises it (an edit, a sync, a synced
 * copy published or started over), no question waits for the schedule.
 */
describe("a source's metadata generation", () => {
  let world: SampleWorld;

  beforeAll(async () => {
    world = await buildSampleWorld();
  });

  afterAll(async () => {
    await world?.stop();
  });

  const generation = async (): Promise<number> => {
    const [row] = await world.server.services.db
      .select({ generation: dataSources.metadataGeneration })
      .from(dataSources)
      .where(eq(dataSources.id, world.ids.source));
    return Number(row?.generation);
  };

  /** The source's jobs of the kind that are waiting or running. */
  const waiting = async () =>
    world.server.services.db
      .select({ kind: jobs.kind, payload: jobs.payload })
      .from(jobs)
      .where(
        and(
          eq(jobs.dedupeKey, readsKey(world.ids.source)),
          inArray(jobs.status, ["queued", "running"]),
        ),
      );

  it("queues the working out of what questions read with every raise, and undoes both together", async () => {
    const { services } = world.server;
    const source = world.ids.source;
    // Whatever building the world queued is out of the way.
    await services.db.delete(jobs).where(eq(jobs.dedupeKey, readsKey(source)));
    const before = await generation();

    await transaction(services.db, (tx) => advanceMetadataGeneration(services, tx, source));
    expect(await generation()).toBe(before + 1);
    expect(await waiting()).toEqual([{ kind: READS_JOB, payload: { datasourceId: source } }]);

    // A second raise while the job waits needs no second job: the one waiting works out all that is due.
    await transaction(services.db, (tx) => advanceMetadataGeneration(services, tx, source));
    expect(await generation()).toBe(before + 2);
    expect(await waiting()).toHaveLength(1);

    // A raise that is undone leaves no job for it.
    await services.db.delete(jobs).where(eq(jobs.dedupeKey, readsKey(source)));
    await expect(
      transaction(services.db, async (tx) => {
        await advanceMetadataGeneration(services, tx, source);
        throw new Error("undone");
      }),
    ).rejects.toThrow("undone");
    expect(await generation()).toBe(before + 2);
    expect(await waiting()).toEqual([]);
  });
});
