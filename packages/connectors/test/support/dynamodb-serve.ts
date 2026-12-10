/**
 * Runs the Amazon DynamoDB stand-in (`dynamodb-standin.ts`) until it is
 * stopped, for the DynamoDB walkthrough, which a browser walks through on
 * a running Novi:
 *
 *   node test/support/dynamodb-serve.ts [--base <Novi's address>]
 *
 * It serves two tables on the first free port from 3241 to 3249: `Shop`,
 * a single-table design of customers and their orders told apart by
 * `type`, and `Events`, of one shape. It accepts the access key it prints.
 * Once it listens it prints the variables the walkthrough reads, as
 * `export NAME=value` lines, and then `ready`. Novi must open the port to
 * synced sources' services (`NOVI_SYNC_LOOPBACK_HTTP=127.0.0.1:3241`, and
 * so on).
 */

import { DynamoStandIn, item, STAND_IN_KEY, type WireItem } from "./dynamodb-standin.ts";

const DAY = 86_400_000;
const now = Date.now();
const CITIES = ["Lisbon", "Oslo", "Porto", "Turin", "Ghent"];

const standIn = new DynamoStandIn();
standIn.define("Shop", {
  partition: { name: "pk", type: "S" },
  sort: { name: "sk", type: "S" },
});
const shop: WireItem[] = [];
for (let customer = 1; customer <= 12; customer++) {
  const pk = `CUSTOMER#${customer}`;
  shop.push(
    item({
      pk,
      sk: "PROFILE",
      type: "customer",
      name: `Customer ${customer}`,
      city: CITIES[customer % CITIES.length],
      since: new Date(now - customer * 40 * DAY).toISOString().slice(0, 10),
    }),
  );
  for (let order = 1; order <= 1 + (customer % 4); order++) {
    shop.push(
      item({
        pk,
        sk: `ORDER#${order}`,
        type: "order",
        total: { N: `${customer * 10 + order}.${(order * 17) % 100}` },
        status: order % 3 === 0 ? "returned" : "delivered",
        lines: [{ sku: `SKU-${order}`, quantity: order }],
      }),
    );
  }
}
standIn.put("Shop", ...shop);

standIn.define("Events", { partition: { name: "id", type: "N" } });
const events: WireItem[] = [];
for (let id = 1; id <= 40; id++) {
  events.push(
    item({
      id,
      kind: id % 3 === 0 ? "sign-in" : "page-view",
      at: new Date(now - id * 3_600_000).toISOString(),
    }),
  );
}
standIn.put("Events", ...events);

let started = false;
for (let port = 3241; port <= 3249 && !started; port++) {
  try {
    await standIn.start(port);
    started = true;
  } catch {
    // Taken: the next.
  }
}
if (!started) throw new Error("No port from 3241 to 3249 is free.");

process.stdout.write(
  [
    `export NOVI_WALKTHROUGH_DYNAMODB_URL=${standIn.origin}`,
    `export NOVI_WALKTHROUGH_DYNAMODB_KEY_ID=${STAND_IN_KEY.accessKeyId}`,
    `export NOVI_WALKTHROUGH_DYNAMODB_SECRET=${STAND_IN_KEY.secretAccessKey}`,
    "ready",
    "",
  ].join("\n"),
);

const stop = () => {
  void standIn.stop().then(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
