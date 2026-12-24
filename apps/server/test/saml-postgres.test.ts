import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPostgresDatabase, rowsOf } from "../src/db/database.ts";
import { POSTGRES_URL } from "./support/cluster.ts";
import { CALLBACK, formIn, type SamlWorld, samlPerson, samlWorld } from "./support/saml.ts";
import type { TestServer } from "./support/server.ts";

/**
 * One SAML answer brought to two Novi servers at once, each with pools of
 * its own on one PostgreSQL database, where their transactions really
 * interleave. Skipped where the tests have no PostgreSQL.
 */

const TITLE =
  POSTGRES_URL === null
    ? "SAML answers on a PostgreSQL server (skipped: set NOVI_TEST_POSTGRES_URL to run)"
    : "SAML answers on a PostgreSQL server";

describe.skipIf(POSTGRES_URL === null)(TITLE, () => {
  let world: SamlWorld;
  let other: TestServer;
  let name = "";

  const onServer = async (statement: string) => {
    const server = new pg.Client({ connectionString: POSTGRES_URL as string });
    await server.connect();
    await server.query(statement);
    await server.end();
  };

  beforeAll(async () => {
    name = `novi_test_${randomBytes(6).toString("hex")}`;
    // Made here of letters and digits; quoted as an identifier all the same.
    await onServer(`create database "${name}"`);
    const url = new URL(POSTGRES_URL as string);
    url.pathname = `/${name}`;
    const open = (label: string) =>
      openPostgresDatabase(url.toString(), { poolSize: 8, name: `${name}-${label}` });
    world = await samlWorld({
      admission: { newPeople: "anyone" },
      settings: { startsThere: true },
      database: await open("a"),
    });
    other = await world.another(await open("b"));
  }, 120_000);

  afterAll(async () => {
    await world?.stop();
    if (name !== "") await onServer(`drop database if exists "${name}" with (force)`);
  });

  it("signs in once with an answer nobody asked for, brought to both at once", async () => {
    for (let round = 0; round < 10; round++) {
      world.idp.approveAs(samlPerson(`race-${round}`, { email: `race-${round}@example.com` }));
      const { fields } = formIn((await world.browser().visit(world.idp.startUrl)).body);
      const browsers = [
        world.browser(),
        world.browser(other),
        world.browser(),
        world.browser(other),
      ];
      const visits = await Promise.all(browsers.map((browser) => browser.post(CALLBACK, fields)));
      const signedIn = browsers.filter(
        (browser) => browser.cookies("__Host-novi_session").length > 0,
      );
      expect(signedIn).toHaveLength(1);
      expect(visits.map((visit) => visit.location).sort()).toEqual([
        "/",
        ...Array.from({ length: 3 }, () => expect.stringMatching(/failed=used/)),
      ]);
      const [row] = rowsOf<{ sessions: number }>(
        await world.server.services.db.execute(sql`
          select count(*)::int as sessions from sessions s
          join identities i on i.user_id = s.user_id
          where i.subject = ${`race-${round}`}`),
      );
      expect(row?.sessions).toBe(1);
    }
  });
});
