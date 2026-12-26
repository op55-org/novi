import { randomBytes } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPostgresDatabase, rowsOf } from "../src/db/database.ts";
import { POSTGRES_URL } from "./support/cluster.ts";
import { CALLBACK, formIn, type SamlWorld, samlPerson, samlWorld } from "./support/saml.ts";
import type { TestServer } from "./support/server.ts";

/**
 * One SAML answer brought to two Novi servers, at once, or to one that is
 * held up by a lock, each with pools of its own on one PostgreSQL
 * database, where their transactions really interleave. Skipped where the
 * tests have no PostgreSQL.
 */

const TITLE =
  POSTGRES_URL === null
    ? "SAML answers on a PostgreSQL server (skipped: set NOVI_TEST_POSTGRES_URL to run)"
    : "SAML answers on a PostgreSQL server";

describe.skipIf(POSTGRES_URL === null)(TITLE, () => {
  let world: SamlWorld;
  let other: TestServer;
  let name = "";
  let databaseUrl = "";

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
    databaseUrl = url.toString();
    const open = (label: string) =>
      openPostgresDatabase(databaseUrl, { poolSize: 8, name: `${name}-${label}` });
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
      const [row] = rowsOf(
        await world.server.services.db.execute(sql`
          select count(*)::int as sessions from sessions s
          join identities i on i.user_id = s.user_id
          where i.subject = ${`race-${round}`}`),
      );
      expect(row?.sessions).toBe(1);
    }
  });

  it("does not sign in twice with one held by a lock until its time is over", async () => {
    // How long an answer is good for: doubled where the machine is too slow to use one in time.
    for (let lasts = 4_000; ; lasts *= 2) {
      const who = samlPerson(`held-${lasts}`, { email: `held-${lasts}@example.com` });
      world.idp.approveAs(who);
      const until = Date.now() + lasts;
      // Its end, less the minute the clocks are allowed.
      const end = until - 60_000;
      const { confirmations } = world.idp.truth(who, null);
      world.idp.say = {
        notOnOrAfter: end,
        confirmations: confirmations.map((one) => ({ ...one, notOnOrAfter: end })),
      };
      const { fields } = formIn((await world.browser().visit(world.idp.startUrl)).body);
      world.idp.behave();
      const first = world.browser();
      await first.post(CALLBACK, fields);
      if (first.cookies("__Host-novi_session").length === 0) continue;

      // An administrator's save holds the provider's row, which the sign-in's transaction waits for.
      const saving = new pg.Client({ connectionString: databaseUrl });
      await saving.connect();
      try {
        await saving.query("begin");
        await saving.query("select 1 from sign_in_providers where id = $1 for update", [
          world.provider.id,
        ]);
        const second = world.browser(other);
        let landed: string | null = null;
        const landing = second.post(CALLBACK, fields).then((visit) => {
          landed = visit.location ?? "";
          return landed;
        });
        // Asked outside the transaction that saves, which would see one state of it throughout.
        const says = async (question: SQL) =>
          rowsOf(await world.server.services.db.execute(sql`select ${question} as yes`))[0]?.yes ===
          true;
        const waits = sql`exists (select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock')`;
        while (landed === null && !(await says(waits))) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        // Refused for its time before it came to the lock: nothing was staged.
        if (landed !== null) continue;
        const over = sql`clock_timestamp() > ${new Date(until).toISOString()}::timestamptz`;
        while (!(await says(over))) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        // The first use's record goes, as pruning would have it long past the answer's end.
        await saving.query("delete from sign_in_answers");
        await saving.query("commit");
        expect(await landing).toMatch(/failed=expired/);
        expect(second.cookies("__Host-novi_session")).toEqual([]);
        const [row] = rowsOf(
          await world.server.services.db.execute(sql`
            select count(*)::int as sessions from sessions s
            join identities i on i.user_id = s.user_id
            where i.subject = ${who.nameId}`),
        );
        expect(row?.sessions).toBe(1);
        return;
      } finally {
        await saving.end();
      }
    }
  }, 120_000);
});
