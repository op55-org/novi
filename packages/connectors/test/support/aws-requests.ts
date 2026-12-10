/**
 * Runs the DynamoDB kind once in a process of its own, under whatever
 * environment it was started with, and prints the requests the AWS SDK
 * handed to the shared fetch, for the test that holds them independent of
 * the server's AWS settings (`dynamodb-environment.test.ts`):
 *
 *   node test/support/aws-requests.ts <keys | server | server-role> <folder>
 *
 * `keys` signs in with an access key; `server` with the server's own
 * credentials; `server-role` with them, assuming a role. It tests the
 * connection and syncs one table into a copy in `<folder>`. Nothing leaves
 * the process: the fetch answers as DynamoDB and STS would, and any other
 * socket is refused and noted. It prints one line of JSON: each request
 * (address, method, headers, body), the sockets opened outside the fetch,
 * and the error's words if the sync failed.
 */

import net from "node:net";
import { amazonDynamoDb, type SyncedContext } from "../../src/index.ts";
import { CopyHarness } from "./copy-harness.ts";

const [how, folder] = process.argv.slice(2);
if ((how !== "keys" && how !== "server" && how !== "server-role") || folder === undefined) {
  throw new Error("usage: aws-requests.ts <keys | server | server-role> <folder>");
}

const sockets: string[] = [];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  sockets.push(JSON.stringify(args[0] ?? null).slice(0, 200));
  // Failed once its owner listens for errors, as a refused connection is.
  setImmediate(() =>
    this.destroy(new Error("This process opens no socket outside the shared fetch.")),
  );
  return this;
} as typeof connect;

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

const sent: Sent[] = [];
const json = (body: unknown) => ({
  status: 200,
  headers: { "content-type": "application/x-amz-json-1.0" },
  text: JSON.stringify(body),
});
const TABLE = {
  TableName: "orders",
  TableStatus: "ACTIVE",
  KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
  AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }],
  ItemCount: 1,
  TableSizeBytes: 10,
  BillingModeSummary: { BillingMode: "PAY_PER_REQUEST" },
};
const ROLE_ANSWER = `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>ASIAROLE000000000001</AccessKeyId><SecretAccessKey>role-secret</SecretAccessKey><SessionToken>role-session-token</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials><AssumedRoleUser><Arn>arn:aws:sts::123456789012:assumed-role/novi-reader/novi-sync</Arn><AssumedRoleId>AROA0000000000000001:novi-sync</AssumedRoleId></AssumedRoleUser></AssumeRoleResult><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></AssumeRoleResponse>`;

const service: SyncedContext = {
  serverCredentials: how !== "keys",
  async fetch(url, request) {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers ?? {})) {
      headers[name.toLowerCase()] = value;
    }
    const body = request.body ?? null;
    sent.push({ url, method: request.method ?? "GET", headers, body });
    if (body?.includes("Action=AssumeRole")) {
      return { status: 200, headers: { "content-type": "text/xml" }, text: ROLE_ANSWER };
    }
    const target = headers["x-amz-target"] ?? "";
    if (target.endsWith(".ListTables")) return json({ TableNames: ["orders"] });
    if (target.endsWith(".DescribeTable")) return json({ Table: TABLE });
    if (target.endsWith(".Scan")) {
      return json({ Items: [{ id: { S: "a" } }], Count: 1, ScannedCount: 1 });
    }
    return { status: 400, headers: {}, text: "{}" };
  },
};

const config = {
  region: "eu-west-1",
  tables: "all",
  ...(how === "keys"
    ? { signIn: "keys", accessKeyId: "AKIAFORM000000000001", secretAccessKey: "form-secret" }
    : { signIn: "server" }),
  ...(how === "server-role" ? { roleArn: "arn:aws:iam::123456789012:role/novi-reader" } : {}),
};

let failed: string | null = null;
try {
  const kind = amazonDynamoDb({});
  const connection = await kind.connect(config, service);
  try {
    await connection.test(AbortSignal.timeout(30_000));
  } finally {
    await connection.close();
  }
  const harness = new CopyHarness({ folder, kind, config, service });
  const end = await harness.pass();
  if (!end.finished) failed = `The sync stopped: ${end.stoppedBy}.`;
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
}
process.stdout.write(`${JSON.stringify({ sent, sockets, failed })}\n`);
