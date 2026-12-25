import { subscriptionRoutes as routes } from "@novi/core";
import { expect, it } from "vitest";
import { sendings, subscriptions } from "../src/db/schema.ts";
import { CLUSTER_DATABASES } from "./support/cluster.ts";
import { manualClock } from "./support/server.ts";
import { confirmed } from "./support/subscribing.ts";
import { type TwoServers, twoServers } from "./support/two-servers.ts";

// What one server leaves to another: a copy on its way, a time it sent, and what it promised.

const test = (name: string, run: (w: TwoServers) => Promise<void>) =>
  it.each(CLUSTER_DATABASES)(
    `${name} on %s`,
    async (database) => {
      const w = await twoServers(database);
      try {
        await run(w);
      } finally {
        await w.close();
      }
    },
    90_000,
  );

test("a save changes nothing when a report came due after its preview, and says so", async (w) => {
  const { a, b, c, admin, id, spec } = w;
  a.clock = manualClock(new Date("2026-03-02T09:00:50Z"));
  b.clock = manualClock(new Date("2026-03-02T09:01:10Z"));
  const later = { ...spec, schedule: { ...spec.schedule, hour: 17 } };
  const edit = { id, revision: 1 };
  const shown = await confirmed(admin, edit, later);
  const nextAt = "2026-03-02T17:01:00.000Z";
  expect(shown.body.expected).toEqual({ nextAt, due: false });
  const other = c.client(1, "admin");
  const refused = await other.fails(routes.save, shown, "conflict");
  expect(refused.details).toEqual({ nextAt, due: true, zone: "UTC" });
  expect(await c.db.select().from(sendings)).toEqual([]);
  expect(await c.db.select().from(subscriptions)).toMatchObject([{ revision: 1, spec }]);
  // Shown what is so now, the person saves it.
  await other.ok(routes.save, { body: { ...shown.body, expected: { nextAt, due: true } } });
  await b.jobs.runDue();
  expect(await w.state()).toMatchObject({ reports: 1, results: ["Sent"], next: nextAt });
});
