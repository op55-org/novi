import { metadataRoutes, permissionRoutes, searchRoutes, userRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { search } from "../src/content/search.ts";
import { whileWaited } from "../src/db/waited.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";
import type { CallOptions, TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/** A search the browser gave up reads no further (`db/waited.ts`). */
describe("a search nobody waits for", () => {
  let counted: CountedDatabase;
  let world: World;

  beforeAll(async () => {
    counted = await openCountedDatabase();
    world = await buildWorld({ database: counted.database });
  });
  afterAll(() => world.server.close());

  const q = "o";
  const source = () => ({ params: { id: world.ids.source }, query: { q } });
  const routes: [string, (options?: CallOptions) => ReturnType<TestClient["call"]>][] = [
    [
      "of everything",
      (options) => world.admin.call(searchRoutes.search, { query: { q } }, options),
    ],
    [
      "of the collections",
      (options) => world.admin.call(searchRoutes.collections, { query: { q } }, options),
    ],
    [
      "of every source's tables",
      (options) => world.admin.call(searchRoutes.tables, { query: { q } }, options),
    ],
    [
      "of a source's tables",
      (options) => world.admin.call(metadataRoutes.tableList, source(), options),
    ],
    [
      "of a source's questions",
      (options) => world.admin.call(metadataRoutes.questions, source(), options),
    ],
    [
      "of a source's schemas",
      (options) => world.admin.call(permissionRoutes.dataSchemas, source(), options),
    ],
    ["of the people", (options) => world.admin.call(userRoutes.list, { query: { q } }, options)],
  ];

  it.each(routes)("%s reads only who asks", async (_, ask) => {
    const whole = await counted.measure(() => ask());
    expect(whole.value.status).toBe(200);
    const givenUp = await counted.measure(() => ask({ signal: AbortSignal.abort() }));
    expect(givenUp.value.body).toMatchObject({ error: { code: "query-cancelled" } });
    // The session, then the person with their groups: what is decided before the route.
    expect(Object.keys(givenUp.byTable).sort()).toEqual(["memberships", "sessions"]);
  });

  it("ends between two statements when it is given up on the way", async () => {
    const { services } = world.server;
    const subject = await loadUserSubject(services.db, world.ids.analyst, null);
    if (!subject) throw new Error("There is no such person.");
    const given = new AbortController();
    const waited = whileWaited(services, given.signal);
    const read = await counted.measure(async () => {
      const answer = search(waited, accessFor(waited, subject), { q });
      given.abort();
      await expect(answer).rejects.toMatchObject({ code: "query-cancelled" });
    });
    expect(read.statements).toBe(1);
  });
});
