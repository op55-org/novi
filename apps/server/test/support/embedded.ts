import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { inject } from "vitest";
import type { DatabaseHandle } from "../../src/db/database.ts";
import { embeddedDatabase } from "../../src/db/embedded.ts";
import { type EmbeddedClient, keepingStatements } from "../../src/db/kept-statements.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /**
     * The migrated databases made for the run (`template.ts`): a PGlite's
     * files, and the name of one on the PostgreSQL server where there is one.
     */
    template: { file: string; postgres: string | null };
  }
}

/** The run's template, read once by each test file. */
let template: Promise<Blob> | null = null;

/** A PGlite of its own in memory, migrated and otherwise empty, asked as the server asks its own. */
export const migratedPglite = async (): Promise<EmbeddedClient> =>
  keepingStatements(await plainPglite());

/** The same, whose `query` is PGlite's own. */
export async function plainPglite(): Promise<PGlite> {
  // `pnpm fixtures` asks a test server from Node itself, where no run made a template.
  if (process.env.VITEST === undefined) {
    const client = await PGlite.create();
    await embeddedDatabase(client).migrate();
    return client;
  }
  template ??= readFile(inject("template").file).then((files) => new Blob([files]));
  return PGlite.create({ loadDataDir: await template });
}

/** An embedded application database in memory, which copies are made of. */
export interface TestDatabase extends DatabaseHandle {
  /**
   * Keeps what the database holds now, and returns what opens a database of
   * its own with it, as often as it is called. No transaction may be open.
   */
  copies(): Promise<() => Promise<TestDatabase>>;
}

/** An application database of a test's own, migrated and otherwise empty. */
export async function testDatabase(): Promise<TestDatabase> {
  return over(await plainPglite());
}

async function over(client: PGlite): Promise<TestDatabase> {
  return {
    ...embeddedDatabase(await keepingStatements(client)),
    async copies() {
      const files = await client.dumpDataDir("none");
      return async () => over(await PGlite.create({ loadDataDir: files }));
    },
  };
}
