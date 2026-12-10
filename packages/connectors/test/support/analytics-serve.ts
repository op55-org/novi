/**
 * Runs the Azure DevOps Analytics stand-in (`analytics-standin.ts`) until
 * it is stopped, for the synced-source walkthrough, which a browser walks
 * through on a running Novi:
 *
 *   node test/support/analytics-serve.ts [--base <Novi's address>]
 *
 * It serves a small generated organization as an Azure DevOps Server
 * collection on the first free port from 3241 to 3249, accepting the
 * personal access token it prints, and the same organization on the next
 * free port answering each request a second and a half late, for a sync
 * slow enough to stop. Once it listens it prints the variables
 * the walkthrough reads, as `export NAME=value` lines, and then `ready`.
 * Novi must open the port to synced sources' services
 * (`NOVI_SYNC_LOOPBACK_HTTP=127.0.0.1:3241,127.0.0.1:3242`, and so on).
 */

import { AnalyticsStandIn, Organization } from "./analytics-standin.ts";

const DAY = 86_400_000;
const now = Date.now();
const organization = new Organization({
  projects: 2,
  itemsPerProject: 60,
  revisionsPerItem: 4,
  users: 8,
  start: now - 120 * DAY,
  now,
  boardDays: 60,
});

/** A stand-in on the first free port from 3241 to 3249 after `after`. */
async function listen(
  options: { delayMs?: number },
  after = 3240,
): Promise<[AnalyticsStandIn, number]> {
  for (let port = after + 1; port <= 3249; port++) {
    const candidate = new AnalyticsStandIn(organization, {
      collection: ["tfs", "DefaultCollection"],
      pageSize: 50,
      ...options,
    });
    try {
      return [await candidate.start(port), port];
    } catch {
      // Taken: the next.
    }
  }
  throw new Error("No port from 3241 to 3249 is free.");
}

const [standIn, port] = await listen({});
// The same organization, answering each request a second and a half late: a sync to stop.
const [slow] = await listen({ delayMs: 1500 }, port);

process.stdout.write(
  [
    `export NOVI_WALKTHROUGH_ADO_URL=${standIn.origin}/tfs/DefaultCollection`,
    `export NOVI_WALKTHROUGH_ADO_SLOW_URL=${slow.origin}/tfs/DefaultCollection`,
    `export NOVI_WALKTHROUGH_ADO_TOKEN=${standIn.options.token}`,
    "ready",
    "",
  ].join("\n"),
);

const stop = () => {
  void Promise.all([standIn.stop(), slow.stop()]).then(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
