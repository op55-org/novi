import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32 } from "node:zlib";

/**
 * A stand-in for Amazon DynamoDB and STS, answering in the shapes the
 * documentation shows. Nothing here has been checked against the real
 * service; what only the real service can settle is listed in
 * `docs/running.md` ("Amazon DynamoDB").
 *
 * - DynamoDB's JSON protocol (`application/x-amz-json-1.0`, the operation
 *   in `X-Amz-Target`): `ListTables` (pages of `Limit` names,
 *   `LastEvaluatedTableName`), `DescribeTable` (key schema, attribute
 *   definitions, item count, size, billing), and `Scan` (`Limit`, pages
 *   of at most 1 MB of items, `Segment` and `TotalSegments` by a hash of
 *   the partition key, `ExclusiveStartKey` and `LastEvaluatedKey`,
 *   `ReturnConsumedCapacity`, read units counted as DynamoDB counts them:
 *   the page's item sizes rounded up to 4 KB, halved for an eventually
 *   consistent read).
 * - STS's query protocol: `AssumeRole`, answering in XML with credentials
 *   it then accepts, for the roles it was given and their external IDs.
 * - Signature Version 4, checked in full against the secret of the access
 *   key named: an unknown key is `UnrecognizedClientException`, a wrong
 *   signature `InvalidSignatureException`, as AWS answers.
 * - Refusals as AWS sends them (`400` and `__type`): a table it does not
 *   have, an operation a test denies, throttling when a test asks
 *   (`ProvisionedThroughputExceededException`, `ThrottlingException`), and
 *   `500 InternalServerError`.
 * - A hostile service when a test asks: a page of more items than asked
 *   for, or a page that leads back to where it began.
 */

/** A DynamoDB attribute value in its JSON form (binary as base64). */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type WireValue = { [type: string]: Json };
export type WireItem = Record<string, WireValue>;

export interface StandInTableOptions {
  partition: { name: string; type: "S" | "N" | "B" };
  sort?: { name: string; type: "S" | "N" | "B" } | undefined;
  /** Read capacity units of a provisioned table; absent for on-demand. */
  readCapacity?: number | undefined;
}

interface Stored {
  text: string;
  bytes: number;
  hash: number;
  partition: WireValue;
  sort: WireValue | undefined;
}

interface StandInTable {
  name: string;
  options: StandInTableOptions;
  /** By the key's text. */
  items: Map<string, Stored>;
  /** In scan order (hash of the partition key, then sort key); null when it must be sorted again. */
  order: Stored[] | null;
  bytes: number;
}

/** A value's size as DynamoDB counts it, without its name. */
function valueBytes(value: WireValue): number {
  const [type, inner] = Object.entries(value)[0] ?? ["NULL", true];
  switch (type) {
    case "S":
      return Buffer.byteLength(String(inner), "utf8");
    case "N": {
      const digits = String(inner)
        .replace(/[^0-9]/g, "")
        .replace(/^0+/, "").length;
      return Math.ceil(digits / 2) + 1;
    }
    case "B":
      return Buffer.from(String(inner), "base64").length;
    case "SS":
      return (inner as string[]).reduce((sum, each) => sum + Buffer.byteLength(each, "utf8"), 0);
    case "NS":
      return (inner as string[]).reduce((sum, each) => sum + valueBytes({ N: each }), 0);
    case "BS":
      return (inner as string[]).reduce((sum, each) => sum + Buffer.from(each, "base64").length, 0);
    case "L":
      return 3 + (inner as WireValue[]).reduce((sum, each) => sum + 1 + valueBytes(each), 0);
    case "M":
      return (
        3 +
        Object.entries(inner as Record<string, WireValue>).reduce(
          (sum, [name, each]) => sum + 1 + Buffer.byteLength(name, "utf8") + valueBytes(each),
          0,
        )
      );
    default:
      return 1;
  }
}

/** An item's size as DynamoDB counts it: names and values. */
export function itemBytes(item: WireItem): number {
  let sum = 0;
  for (const [name, value] of Object.entries(item)) {
    sum += Buffer.byteLength(name, "utf8") + valueBytes(value);
  }
  return sum;
}

const keyText = (value: WireValue | undefined) => JSON.stringify(value ?? null);

function hashOf(value: WireValue): number {
  return createHash("sha256").update(keyText(value)).digest().readUInt32BE(0);
}

function compareValues(a: WireValue | undefined, b: WireValue | undefined): number {
  if (a === undefined || b === undefined) return 0;
  if (a.N !== undefined && b.N !== undefined) return Number(a.N) - Number(b.N);
  const left = String(a.S ?? a.B ?? "");
  const right = String(b.S ?? b.B ?? "");
  return left < right ? -1 : left > right ? 1 : 0;
}

const order = (a: Stored, b: Stored) =>
  a.hash - b.hash ||
  compareValues(a.partition, b.partition) ||
  keyText(a.partition).localeCompare(keyText(b.partition)) ||
  compareValues(a.sort, b.sort);

/** What a test can make the stand-in do on the next requests of an operation. */
export interface Trouble {
  operation: "Scan" | "DescribeTable" | "ListTables" | "AssumeRole";
  /** How many requests it troubles. */
  times: number;
  kind:
    | "ProvisionedThroughputExceededException"
    | "ThrottlingException"
    | "InternalServerError"
    | "AccessDeniedException"
    | "too-many-items"
    | "loop";
}

export interface StandInOptions {
  region?: string | undefined;
  /** Access keys it accepts, by ID: their secrets. */
  keys?: Record<string, string> | undefined;
  /** Roles STS lets be assumed, by ARN: the external ID each needs (null for none). */
  roles?: Record<string, string | null> | undefined;
  /** Each answer this late, in milliseconds. */
  delayMs?: number | undefined;
}

export const STAND_IN_KEY = {
  accessKeyId: "AKIASTANDIN000000001",
  secretAccessKey: "stand-in-secret/key+value",
};

/** A local DynamoDB and STS. */
export class DynamoStandIn {
  readonly region: string;
  readonly keys: Map<string, string>;
  /** Session credentials it issued: their secrets and tokens, by key ID. */
  readonly sessions = new Map<string, { secret: string; token: string }>();
  readonly roles: Map<string, string | null>;
  readonly delayMs: number;
  readonly tables = new Map<string, StandInTable>();
  /** Requests answered, by operation. */
  readonly requests = new Map<string, number>();
  /** Access key IDs that signed requests. */
  readonly signers = new Set<string>();
  /** Read units Scans spent, by its own count. */
  units = 0;
  /** Items Scans sent. */
  itemsSent = 0;
  /** Bytes of the answers it sent. */
  bytesSent = 0;
  /** Operations it refuses as denied by IAM. */
  readonly denied = new Set<string>();
  trouble: Trouble | null = null;
  #server: Server | null = null;
  origin = "";

  constructor(options: StandInOptions = {}) {
    this.region = options.region ?? "eu-west-1";
    this.keys = new Map(
      Object.entries(options.keys ?? { [STAND_IN_KEY.accessKeyId]: STAND_IN_KEY.secretAccessKey }),
    );
    this.roles = new Map(Object.entries(options.roles ?? {}));
    this.delayMs = options.delayMs ?? 0;
  }

  /** Makes a table, or empties one. */
  define(name: string, options: StandInTableOptions): void {
    this.tables.set(name, { name, options, items: new Map(), order: null, bytes: 0 });
  }

  #table(name: string): StandInTable {
    const table = this.tables.get(name);
    if (!table) throw new Error(`The stand-in has no table ${name}.`);
    return table;
  }

  /** Puts items (in DynamoDB's JSON), replacing those of the same key. */
  put(name: string, ...items: WireItem[]): void {
    const table = this.#table(name);
    for (const item of items) {
      const partition = item[table.options.partition.name];
      if (partition === undefined) throw new Error(`An item of ${name} has no partition key.`);
      const sort = table.options.sort ? item[table.options.sort.name] : undefined;
      const key = `${keyText(partition)}|${keyText(sort)}`;
      const bytes = itemBytes(item);
      const before = table.items.get(key);
      if (before) table.bytes -= before.bytes;
      table.items.set(key, {
        text: JSON.stringify(item),
        bytes,
        hash: hashOf(partition),
        partition,
        sort,
      });
      table.bytes += bytes;
    }
    table.order = null;
  }

  /** Removes the item of a key. */
  remove(name: string, partition: WireValue, sort?: WireValue): void {
    const table = this.#table(name);
    const key = `${keyText(partition)}|${keyText(sort)}`;
    const before = table.items.get(key);
    if (before) table.bytes -= before.bytes;
    table.items.delete(key);
    table.order = null;
  }

  count(operation: string): number {
    return this.requests.get(operation) ?? 0;
  }

  async start(port = 0): Promise<this> {
    const server = createServer((request, response) => {
      void this.#answer(request, response).catch((error: unknown) => {
        if (!response.headersSent) response.writeHead(500);
        response.end(String(error));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
    this.#server = server;
    this.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  async #answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    const target = String(request.headers["x-amz-target"] ?? "");
    const sts = target === "" && /Action=AssumeRole/.test(body);
    const service = sts ? "sts" : "dynamodb";
    const operation = sts ? "AssumeRole" : target.replace(/^DynamoDB_20120810\./, "");
    this.requests.set(operation, this.count(operation) + 1);
    const refused = this.#checkSignature(request, body, service);
    if (refused !== null)
      return this.#error(response, service, 400, refused, "The request was refused.");
    if (this.denied.has(operation)) {
      return this.#error(
        response,
        service,
        400,
        sts ? "AccessDenied" : "AccessDeniedException",
        `User is not authorized to perform: ${service}:${operation}`,
      );
    }
    const trouble = this.trouble;
    if (trouble !== null && trouble.operation === operation && trouble.times > 0) {
      trouble.times--;
      if (trouble.times === 0) this.trouble = null;
      if (trouble.kind === "InternalServerError") {
        return this.#error(response, service, 500, trouble.kind, "Internal server error");
      }
      if (trouble.kind !== "too-many-items" && trouble.kind !== "loop") {
        return this.#error(
          response,
          service,
          400,
          trouble.kind,
          "Throughput exceeds the current capacity of your table or index.",
        );
      }
    }
    if (sts) return this.#assumeRole(response, new URLSearchParams(body));
    let input: Record<string, Json>;
    try {
      input = JSON.parse(body) as Record<string, Json>;
    } catch {
      return this.#error(
        response,
        service,
        400,
        "SerializationException",
        "Start of structure or map found where not expected.",
      );
    }
    switch (operation) {
      case "ListTables":
        return this.#json(response, this.#listTables(input));
      case "DescribeTable": {
        const table = this.tables.get(String(input.TableName));
        if (!table)
          return this.#error(
            response,
            service,
            400,
            "ResourceNotFoundException",
            "Requested resource not found",
          );
        return this.#json(response, { Table: this.#describe(table) });
      }
      case "Scan": {
        const table = this.tables.get(String(input.TableName));
        if (!table)
          return this.#error(
            response,
            service,
            400,
            "ResourceNotFoundException",
            "Requested resource not found",
          );
        return this.#scan(
          response,
          table,
          input,
          trouble?.operation === "Scan" ? trouble.kind : null,
        );
      }
      default:
        return this.#error(response, service, 400, "UnknownOperationException", "");
    }
  }

  /** Checks Signature Version 4; returns the error type that refuses it, or null. */
  #checkSignature(request: IncomingMessage, body: string, service: string): string | null {
    const header = String(request.headers.authorization ?? "");
    const found =
      /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/.exec(
        header,
      );
    if (!found) return "MissingAuthenticationTokenException";
    const [, keyId = "", date = "", region, signedService, signedHeaders = "", signature] = found;
    const session = this.sessions.get(keyId);
    const secret = this.keys.get(keyId) ?? session?.secret;
    if (secret === undefined) return "UnrecognizedClientException";
    if (session !== undefined && request.headers["x-amz-security-token"] !== session.token) {
      return "UnrecognizedClientException";
    }
    if (region !== this.region || signedService !== service) return "InvalidSignatureException";
    const amzDate = String(request.headers["x-amz-date"] ?? "");
    const url = new URL(request.url ?? "/", "http://x");
    const query = [...url.searchParams.entries()]
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .sort()
      .join("&");
    const names = signedHeaders.split(";");
    const headers = names
      .map((name) => {
        const value = request.headers[name];
        const text = Array.isArray(value) ? value.join(",") : String(value ?? "");
        return `${name}:${text.trim().replace(/\s+/g, " ")}\n`;
      })
      .join("");
    const payload =
      String(request.headers["x-amz-content-sha256"] ?? "") ||
      createHash("sha256").update(body, "utf8").digest("hex");
    const canonical = [request.method, url.pathname, query, headers, signedHeaders, payload].join(
      "\n",
    );
    const scope = `${date}/${region}/${signedService}/aws4_request`;
    const toSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      createHash("sha256").update(canonical, "utf8").digest("hex"),
    ].join("\n");
    const hmac = (key: Buffer | string, text: string) =>
      createHmac("sha256", key).update(text, "utf8").digest();
    const key = hmac(
      hmac(hmac(hmac(`AWS4${secret}`, date), region ?? ""), signedService ?? ""),
      "aws4_request",
    );
    const expected = createHmac("sha256", key).update(toSign, "utf8").digest("hex");
    if (expected !== signature) return "InvalidSignatureException";
    this.signers.add(keyId);
    return null;
  }

  #listTables(input: Record<string, Json>): Record<string, Json> {
    const names = [...this.tables.keys()].sort();
    const after =
      typeof input.ExclusiveStartTableName === "string" ? input.ExclusiveStartTableName : null;
    const limit = typeof input.Limit === "number" ? input.Limit : 100;
    const from = after === null ? 0 : names.findIndex((name) => name > after);
    const page = from < 0 ? [] : names.slice(from, from + limit);
    const more = from >= 0 && from + limit < names.length;
    return {
      TableNames: page,
      ...(more ? { LastEvaluatedTableName: page[page.length - 1] ?? null } : {}),
    };
  }

  #describe(table: StandInTable): Record<string, Json> {
    const { partition, sort, readCapacity } = table.options;
    const keys = [partition, ...(sort ? [sort] : [])];
    return {
      TableName: table.name,
      TableArn: `arn:aws:dynamodb:${this.region}:123456789012:table/${table.name}`,
      TableStatus: "ACTIVE",
      CreationDateTime: 1_700_000_000,
      KeySchema: keys.map((key, index) => ({
        AttributeName: key.name,
        KeyType: index === 0 ? "HASH" : "RANGE",
      })),
      AttributeDefinitions: keys.map((key) => ({
        AttributeName: key.name,
        AttributeType: key.type,
      })),
      ItemCount: table.items.size,
      TableSizeBytes: table.bytes,
      ProvisionedThroughput: {
        NumberOfDecreasesToday: 0,
        ReadCapacityUnits: readCapacity ?? 0,
        WriteCapacityUnits: readCapacity ?? 0,
      },
      ...(readCapacity === undefined
        ? {
            BillingModeSummary: {
              BillingMode: "PAY_PER_REQUEST",
              LastUpdateToPayPerRequestDateTime: 1_700_000_000,
            },
          }
        : {}),
    };
  }

  #scan(
    response: ServerResponse,
    table: StandInTable,
    input: Record<string, Json>,
    trouble: Trouble["kind"] | null,
  ): void {
    if (table.order === null) table.order = [...table.items.values()].sort(order);
    const all = table.order;
    const total = typeof input.TotalSegments === "number" ? input.TotalSegments : 1;
    const segment = typeof input.Segment === "number" ? input.Segment : 0;
    const limit = typeof input.Limit === "number" ? input.Limit : Number.POSITIVE_INFINITY;
    const start = input.ExclusiveStartKey as WireItem | undefined;
    let at = 0;
    if (start !== undefined) {
      const partition = start[table.options.partition.name];
      const sort = table.options.sort ? start[table.options.sort.name] : undefined;
      if (partition === undefined) {
        this.#error(
          response,
          "dynamodb",
          400,
          "ValidationException",
          "The provided starting key is invalid",
        );
        return;
      }
      const probe: Stored = { text: "", bytes: 0, hash: hashOf(partition), partition, sort };
      // The first item after the key, wherever the key's item is now.
      let low = 0;
      let high = all.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (order(all[middle] as Stored, probe) <= 0) low = middle + 1;
        else high = middle;
      }
      at = low;
    }
    const page: Stored[] = [];
    let bytes = 0;
    let index = at;
    for (; index < all.length; index++) {
      const item = all[index] as Stored;
      if (total > 1 && item.hash % total !== segment) continue;
      if (page.length >= limit || (page.length > 0 && bytes + item.bytes > 1024 * 1024)) break;
      page.push(item);
      bytes += item.bytes;
    }
    if (trouble === "too-many-items") {
      for (; index < all.length && page.length <= limit; index++) page.push(all[index] as Stored);
    }
    const more = index < all.length;
    const last = page[page.length - 1];
    const keyOf = (item: Stored): WireItem => ({
      [table.options.partition.name]: item.partition,
      ...(table.options.sort && item.sort ? { [table.options.sort.name]: item.sort } : {}),
    });
    // Rounded up to 4 KB, halved for a read that is eventually consistent.
    const consistent = input.ConsistentRead === true;
    const units = Math.max(1, Math.ceil(bytes / 4096)) * (consistent ? 1 : 0.5);
    this.units += units;
    this.itemsSent += page.length;
    const next =
      trouble === "loop" && start !== undefined
        ? start
        : more && last !== undefined
          ? keyOf(last)
          : undefined;
    const text = `{"Count":${page.length},"Items":[${page.map((item) => item.text).join(",")}],"ScannedCount":${page.length}${
      next === undefined ? "" : `,"LastEvaluatedKey":${JSON.stringify(next)}`
    }${
      input.ReturnConsumedCapacity === "TOTAL"
        ? `,"ConsumedCapacity":{"TableName":${JSON.stringify(table.name)},"CapacityUnits":${units}}`
        : ""
    }}`;
    this.#send(response, 200, text);
  }

  #assumeRole(response: ServerResponse, input: URLSearchParams): void {
    const arn = input.get("RoleArn") ?? "";
    const needs = this.roles.get(arn);
    if (needs === undefined || (needs !== null && input.get("ExternalId") !== needs)) {
      this.#error(response, "sts", 403, "AccessDenied", "Not authorized to perform sts:AssumeRole");
      return;
    }
    const keyId = `ASIA${randomBytes(8).toString("hex").toUpperCase()}`;
    const secret = randomBytes(20).toString("base64");
    const token = randomBytes(32).toString("base64");
    this.sessions.set(keyId, { secret, token });
    const expiration = new Date(Date.now() + 3600_000).toISOString();
    const xml = `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>${keyId}</AccessKeyId><SecretAccessKey>${secret}</SecretAccessKey><SessionToken>${token}</SessionToken><Expiration>${expiration}</Expiration></Credentials><AssumedRoleUser><Arn>${arn}/novi-sync</Arn><AssumedRoleId>AROA0000000000:novi-sync</AssumedRoleId></AssumedRoleUser></AssumeRoleResult><ResponseMetadata><RequestId>${randomBytes(8).toString("hex")}</RequestId></ResponseMetadata></AssumeRoleResponse>`;
    response.writeHead(200, { "content-type": "text/xml" });
    response.end(xml);
    this.bytesSent += xml.length;
  }

  #json(response: ServerResponse, body: Record<string, Json>): void {
    this.#send(response, 200, JSON.stringify(body));
  }

  #send(response: ServerResponse, status: number, text: string): void {
    const bytes = Buffer.from(text, "utf8");
    this.bytesSent += bytes.length;
    response.writeHead(status, {
      "content-type": "application/x-amz-json-1.0",
      "x-amzn-requestid": randomBytes(8).toString("hex"),
      "x-amz-crc32": String(crc32(bytes)),
    });
    response.end(bytes);
  }

  #error(
    response: ServerResponse,
    service: string,
    status: number,
    type: string,
    message: string,
  ): void {
    if (service === "sts") {
      const xml = `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>${type}</Code><Message>${message}</Message></Error><RequestId>${randomBytes(8).toString("hex")}</RequestId></ErrorResponse>`;
      response.writeHead(status, { "content-type": "text/xml" });
      response.end(xml);
      return;
    }
    const namespace =
      type === "ThrottlingException"
        ? "com.amazon.coral.availability"
        : /^(UnrecognizedClient|InvalidSignature|MissingAuthenticationToken|AccessDenied|UnknownOperation|Serialization)/.test(
              type,
            )
          ? "com.amazon.coral.service"
          : "com.amazonaws.dynamodb.v20120810";
    this.#send(response, status, JSON.stringify({ __type: `${namespace}#${type}`, message }));
  }
}

/** A JavaScript value as DynamoDB's JSON: strings, numbers (as given, or a string of digits), booleans, null, lists, maps. */
export function wire(value: unknown): WireValue {
  if (value === null || value === undefined) return { NULL: true };
  if (typeof value === "string") return { S: value };
  if (typeof value === "number" || typeof value === "bigint") return { N: String(value) };
  if (typeof value === "boolean") return { BOOL: value };
  if (value instanceof Uint8Array) return { B: Buffer.from(value).toString("base64") };
  if (Array.isArray(value)) return { L: value.map(wire) };
  if (typeof value === "object" && "N" in value) return value as WireValue;
  return {
    M: Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, each]) => [key, wire(each)]),
    ),
  };
}

/** An item from JavaScript values (see `wire`); a value already in DynamoDB's JSON is kept. */
export function item(values: Record<string, unknown>): WireItem {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      !(value instanceof Uint8Array) &&
      Object.keys(value).length === 1 &&
      /^(S|N|B|SS|NS|BS|M|L|NULL|BOOL)$/.test(Object.keys(value)[0] ?? "")
        ? (value as WireValue)
        : wire(value),
    ]),
  );
}
