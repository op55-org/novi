import { rm } from "node:fs/promises";
import { datasourceRoutes, questionRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  databases,
  endSurroundings,
  expectAnswered,
  expectWhole,
  expectWithoutSecrets,
  type Filled,
  fill,
  Installation,
  newKey,
  restoreSendingNothing,
  saveLater,
  shown,
  startSurroundings,
  until,
  WAREHOUSE,
} from "./support/backup.ts";
import { POSTGRES_PROGRAMS, POSTGRES_URL } from "./support/cluster.ts";
import { freshDatabase } from "./support/postgres.ts";

/**
 * A backup with PostgreSQL restores: `backup.test.ts`, where the
 * application database is a server's. Each test goes on from the one
 * before it, so none is run without those before.
 */

const canDump = POSTGRES_URL !== null && POSTGRES_PROGRAMS !== null;

describe.skipIf(!canDump)(
  `a backup with PostgreSQL${canDump ? "" : " (skipped: it needs a PostgreSQL server, and pg_dump and pg_restore)"}`,
  () => {
    let on: Installation;
    let made: Filled;
    let before: Awaited<ReturnType<typeof shown>>;
    let key: string | null;
    /** A question saved once the backup was made. */
    let later: string;

    beforeAll(async () => {
      await startSurroundings();
      const database = await freshDatabase();
      databases.push(database);
      on = await Installation.at("several", database);
      key = on.key;
      await on.start();
      made = await fill(on);
      before = await shown(await on.signIn(), made);
      expectAnswered(before);
    });
    afterAll(endSurroundings);

    it("leaves the server as it was", async () => {
      await on.makeReportsDue();
      await on.follow("Backing up with PostgreSQL");
      later = await saveLater(await expectWhole(on, made, before), made);
    });

    it("restores over a database that is still there and has more in it, sending nothing", async () => {
      await restoreSendingNothing(on, made, "Restoring with PostgreSQL");
      const restored = await expectWhole(on, made, before);
      await restored.fails(questionRoutes.get, { params: { id: later } }, "not-found");
    });

    it("says what is lost on a machine that has nothing, with another key", async () => {
      await on.lose();
      on.key = newKey();
      await on.follow("Restoring with PostgreSQL");
      await on.follow("Opening a restored server");
      await expectWithoutSecrets(on, made, before);
    });

    it("is whole again with its key after the new one", async () => {
      await on.stop();
      on.key = `${on.key},${key}`;
      await on.start();
      await expectWhole(on, made, before);
    });

    it("says without its files that copies and uploads are not there, and makes a service's copy again", async () => {
      await on.stop();
      await rm(on.data, { recursive: true, force: true });
      await on.start();
      const client = await on.signIn();
      const now = await shown(client, made);
      expect(now.Fares).toContain("copy");
      expect(now["Work items"]).toContain("copy");
      if (WAREHOUSE) expect(now.Stock).toBe(before.Stock);
      await client.ok(datasourceRoutes.startCopyOver, {
        params: { id: made.sources.Boards ?? "" },
      });
      await until("Making the copy again", async () => {
        const again = await shown(client, made);
        return again["Work items"] === before["Work items"] || null;
      });
      expect((await shown(client, made)).Fares).toContain("copy");
      await on.stop();
    });
  },
);
