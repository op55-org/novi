/**
 * Runs the Azure DevOps Analytics stand-in (`analytics-standin.ts`) until
 * it is stopped, for the synced-source walkthrough, which a browser walks
 * through on a running Novi:
 *
 *   node test/support/analytics-serve.ts [--base <Novi's address>]
 *
 * It serves a small generated organization as an Azure DevOps Server
 * collection on the first free port from 3241 to 3249, accepting the
 * personal access token it prints. Once it listens it prints the variables
 * the walkthrough reads, as `export NAME=value` lines, and then `ready`.
 * Novi must be allowed a service on this machine (`NOVI_SYNC_LOOPBACK_HTTP=true`).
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

let standIn: AnalyticsStandIn | null = null;
for (let port = 3241; port <= 3249 && standIn === null; port++) {
  const candidate = new AnalyticsStandIn(organization, {
    collection: ["tfs", "DefaultCollection"],
    pageSize: 50,
  });
  try {
    standIn = await candidate.start(port);
  } catch {
    // Taken: the next.
  }
}
if (standIn === null) throw new Error("No port from 3241 to 3249 is free.");

process.stdout.write(
  [
    `export NOVI_WALKTHROUGH_ADO_URL=${standIn.origin}/tfs/DefaultCollection`,
    `export NOVI_WALKTHROUGH_ADO_TOKEN=${standIn.options.token}`,
    "ready",
    "",
  ].join("\n"),
);

const stop = () => {
  void standIn?.stop().then(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
