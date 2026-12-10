import { afterEach, describe, expect, it } from "vitest";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";
import { run } from "./support/cluster-runs.ts";

/**
 * Where an error came from decides what it is, not what it looks like: a
 * reset socket out of a data source's driver is the data source's, though
 * the application database's pool raises the same when it loses a
 * connection (which a person is told to try again).
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  await cluster?.stop();
  cluster = null;
});

/** A socket the other end reset, as Node raises it, with nothing a driver added. */
const reset = () =>
  Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", errno: -54, syscall: "read" });

for (const database of CLUSTER_DATABASES) {
  describe(`an error a data source's driver throws without describing it, on ${database}`, () => {
    it("is the data source's: a bare ECONNRESET while rows arrive", async () => {
      cluster = await startCluster({ database, servers: 1, statementLimit: 2, delayMs: 5 });
      const on = cluster;
      on.source.fails = () => reset();
      // A person reads what they read for a source that cannot be reached.
      const asPerson = await run(on, 0, "analyst", on.native("select 'reset' as n"));
      expect(asPerson.error).toMatchObject({
        code: "datasource-unavailable",
        message:
          "Novi could not reach this data source. Ask an administrator to check its connection.",
      });
      // An administrator reads the driver's own words.
      const asAdmin = await run(on, 0, "admin", on.native("select 'reset again' as n"));
      expect(asAdmin.error).toMatchObject({
        code: "datasource-unavailable",
        message: "The data source failed: read ECONNRESET",
      });
      // Never the application database's lost connection, nor a failure of the server.
      expect(on.servers[0]?.logs.lines.filter((line) => line.level === "error")).toEqual([]);
      for (const answer of [asPerson, asAdmin]) {
        expect(answer.error?.message).not.toMatch(/its database|Try again/);
      }
    });
  });
}
