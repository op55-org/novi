import {
  DescribeTableCommand,
  type DynamoDBClient,
  ListTablesCommand,
  type ListTablesCommandOutput,
  type TableDescription,
} from "@aws-sdk/client-dynamodb";
import { type FormSpec, type FormValue, NoviError } from "@novi/core";
import type {
  Pull,
  PullRequest,
  SyncedConnection,
  SyncedContext,
  SyncedKind,
  SyncedTable,
} from "../../types.ts";
import {
  type AwsPlace,
  awsError,
  credentialsFor,
  domainOf,
  dynamoClient,
  isDynamoEndpoint,
  REGION,
  ROLE_ARN,
  regionEndpoint,
  SCAN_ANSWER_BYTES,
  type SignIn,
  serverRoleRefused,
} from "./aws.ts";
import { ItemColumns } from "./items.ts";
import { BYTES_PER_UNIT, planScan, type ScanOptions, scanTable } from "./scan.ts";

/**
 * Amazon DynamoDB as a synced source: each chosen table read whole by a
 * parallel `Scan` at every sync, under a ceiling of read units a second,
 * into the source's copy, with its columns found in its items
 * (`items.ts`) and, where the administrator asks, split into a table for
 * each kind of item by one attribute. See `docs/running.md` ("Amazon
 * DynamoDB") for what an administrator needs, `aws.ts` for how Amazon is
 * reached, and `scan.ts` for how a table is read.
 */

export interface DynamoDbOptions {
  /** Where STS is asked for a role's credentials; the region's. A test points it at a stand-in. */
  stsEndpoint?: string | undefined;
  /**
   * Where DynamoDB is for a source whose form sets no endpoint, in place of
   * the region's own. A test points it at a stand-in; no form reaches it.
   */
  dynamoEndpoint?: string | undefined;
  /** The clock, in epoch milliseconds. */
  now?: (() => number) | undefined;
  /** Waiting, for tests. */
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  /** Told of each page a scan reads, for measurements and tests. */
  onPage?: ScanOptions["onPage"];
}

/** The read units a second a sync spends at most on an on-demand table, unless the form sets them. */
export const DEFAULT_CEILING = 100;
/** The share of a provisioned table's read capacity a sync spends at most, unless the form sets it. */
export const PROVISIONED_SHARE = 0.2;
/** The most read units a second a form may set. */
const MAX_CEILING = 40_000;
/** The most tables a source reads. */
const MAX_TABLES = 500;

const TABLES = {
  kind: "listed" as const,
  list: "tables",
  multiple: true,
  requires: ["region", "accessKeyId", "secretAccessKey"],
};

const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "region",
          kind: "text",
          label: "Region",
          placeholder: "eu-west-1",
          required: true,
        },
        {
          key: "signIn",
          kind: "choice",
          label: "Sign in with",
          options: [
            { value: "keys", label: "Access key" },
            {
              value: "server",
              label: "This server's AWS role",
              help: "Whoever may add a data source reads what the server's role can.",
            },
          ],
          default: "keys",
        },
        {
          key: "accessKeyId",
          kind: "text",
          label: "Access key ID",
          required: true,
          visibleWhen: { key: "signIn", in: ["keys"] },
        },
        {
          key: "secretAccessKey",
          kind: "secret",
          label: "Secret access key",
          help: "Of an IAM user that may only list, describe, and scan these tables. Everyone Novi lets see this data source sees all it reads.",
          required: true,
          visibleWhen: { key: "signIn", in: ["keys"] },
        },
        {
          key: "roleArn",
          kind: "text",
          label: "Role to assume",
          placeholder: "arn:aws:iam::123456789012:role/novi-reader",
          visibleWhen: { key: "signIn", in: ["server"] },
        },
        {
          key: "externalId",
          kind: "text",
          label: "External ID",
          visibleWhen: { key: "signIn", in: ["server"] },
        },
        {
          key: "tables",
          kind: "choice",
          label: "Tables",
          options: [
            { value: "all", label: "Every table in the region" },
            { value: "chosen", label: "Chosen tables" },
          ],
          default: "all",
        },
        {
          key: "tableNames",
          ...TABLES,
          label: "Table names",
          commas: true,
          required: true,
          visibleWhen: { key: "tables", in: ["chosen"] },
        },
        {
          key: "splits",
          ...TABLES,
          label: "Split tables",
          detailLabel: "Split by attribute",
        },
        {
          key: "readCeiling",
          kind: "number",
          label: "Read units a second",
          placeholder: "Automatic",
          help: "The most a sync reads of a table. Automatic: a fifth of a provisioned table's reads, or 100.",
          integer: true,
          min: 1,
          max: MAX_CEILING,
          advanced: true,
        },
        {
          key: "endpoint",
          kind: "text",
          label: "Endpoint",
          placeholder: "https://dynamodb.eu-west-1.amazonaws.com",
          help: "Only for a VPC endpoint, or DynamoDB Local.",
          advanced: true,
        },
      ],
    },
  ],
};

/** A form's value, read and checked. */
interface Settings extends AwsPlace {
  /** The tables chosen, by their names; null for every table in the region. */
  chosen: string[] | null;
  /** The attribute each table is split by, by the table's name. */
  splits: Map<string, string>;
  /** Read units a second; null for the automatic ceiling. */
  ceiling: number | null;
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const invalid = (message: string, field: string) =>
  new NoviError("invalid-request", message, { details: { field } });

/** Lines of a multiline setting, trimmed, without blanks. */
const lines = (value: unknown) =>
  text(value)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/** The tables named one per line (or by commas), each once, as written: DynamoDB's names are exact. */
function tableNames(value: unknown): string[] {
  return [
    ...new Set(
      text(value)
        .split(/[\n,]/)
        .map((name) => name.trim())
        .filter((name) => name !== ""),
    ),
  ];
}

/** `table: attribute` lines, as written; a table's name has no colon, an attribute's may. */
function splitLines(value: unknown): { table: string; attribute: string; line: string }[] {
  return lines(value).map((line) => {
    const colon = line.indexOf(":");
    return colon < 0
      ? { table: line, attribute: "", line }
      : { table: line.slice(0, colon).trim(), attribute: line.slice(colon + 1).trim(), line };
  });
}

/** A DynamoDB table's name: 3 to 255 of letters, digits, `_`, `-`, and `.`. */
const TABLE_NAME = /^[A-Za-z0-9_.-]{3,255}$/;

/** The endpoint an administrator set: an address alone, without a path, a query, or a user. */
function endpointOf(value: unknown): URL | null {
  const given = text(value);
  if (given === "") return null;
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    throw invalid(
      "Write the endpoint as an address, such as https://dynamodb.eu-west-1.amazonaws.com.",
      "endpoint",
    );
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw invalid(
      "Write the endpoint as an address alone, such as https://dynamodb.eu-west-1.amazonaws.com: no path, query, or user name.",
      "endpoint",
    );
  }
  return url;
}

/** A form's value, read and checked; `dynamoEndpoint` stands for the region's endpoint (`DynamoDbOptions`). */
function settings(
  config: FormValue,
  options: { dynamoEndpoint?: string | undefined; serverAllowed: boolean },
): Settings {
  const dynamoEndpoint = options.dynamoEndpoint;
  const region = text(config.region);
  if (!REGION.test(region)) {
    throw invalid("Write the region as AWS names it, such as eu-west-1.", "region");
  }
  let signIn: SignIn;
  if (config.signIn === "server") {
    const roleArn = text(config.roleArn);
    if (roleArn !== "" && !ROLE_ARN.test(roleArn)) {
      throw invalid(
        "Write the role to assume as its ARN, such as arn:aws:iam::123456789012:role/novi-reader.",
        "roleArn",
      );
    }
    const externalId = text(config.externalId);
    if (externalId !== "" && !/^[\w+=,.@:/-]{2,1224}$/.test(externalId)) {
      throw invalid("The external ID has characters AWS does not take.", "externalId");
    }
    // The operator's word first: nothing else of a form that cannot sign in so matters.
    if (!options.serverAllowed) throw serverRoleRefused();
    signIn = {
      kind: "server",
      roleArn: roleArn === "" ? null : roleArn,
      externalId: externalId === "" ? null : externalId,
    };
  } else {
    const accessKeyId = text(config.accessKeyId);
    const secretAccessKey =
      typeof config.secretAccessKey === "string" ? config.secretAccessKey.trim() : "";
    // Never another's: an access key left empty is refused, not looked for in the server's environment.
    if (accessKeyId === "" || secretAccessKey === "") {
      throw invalid(
        "Fill in the access key ID and the secret access key.",
        accessKeyId === "" ? "accessKeyId" : "secretAccessKey",
      );
    }
    if (!/^[A-Z0-9]{16,128}$/.test(accessKeyId)) {
      throw invalid(
        "Write the access key ID as AWS shows it, such as AKIAIOSFODNN7EXAMPLE.",
        "accessKeyId",
      );
    }
    signIn = { kind: "keys", accessKeyId, secretAccessKey };
  }
  const chosen = config.tables === "chosen" ? tableNames(config.tableNames) : null;
  if (chosen !== null) {
    if (chosen.length === 0)
      throw invalid("Name at least one table, or read every table.", "tableNames");
    const wrong = chosen.find((name) => !TABLE_NAME.test(name));
    if (wrong !== undefined) {
      throw invalid(`“${wrong.slice(0, 80)}” is not a DynamoDB table's name.`, "tableNames");
    }
  }
  const splits = new Map<string, string>();
  for (const { table, attribute, line } of splitLines(config.splits)) {
    if (!TABLE_NAME.test(table) || attribute === "") {
      throw invalid(
        `Write “${line.slice(0, 80)}” as a table and an attribute, such as AppData: type.`,
        "splits",
      );
    }
    if (splits.has(table))
      throw invalid(`${table} is split twice. Split it by one attribute.`, "splits");
    splits.set(table, attribute);
  }
  const set = endpointOf(config.endpoint);
  const endpoint =
    set ?? (dynamoEndpoint === undefined ? regionEndpoint(region) : new URL(dynamoEndpoint));
  if (endpoint === null) {
    throw invalid(
      `Novi knows DynamoDB's address in AWS's commercial, GovCloud, and China regions. For ${region}, set the endpoint, under Advanced options.`,
      "region",
    );
  }
  // The server's role signs for its own account: its requests and session token go to AWS alone.
  if (signIn.kind === "server" && set !== null && !isDynamoEndpoint(set, region)) {
    const domain = domainOf(region);
    throw invalid(
      domain === null
        ? `With this server's AWS role, Novi sends requests only to DynamoDB's own endpoints, and knows none in ${region}. Sign in with an access key.`
        : `With this server's AWS role, the endpoint must be DynamoDB's own in ${region}: https://dynamodb.${region}.${domain}, its FIPS endpoint, an account endpoint, or a VPC endpoint of DynamoDB. Leave it empty for the region's.`,
      "endpoint",
    );
  }
  const ceiling = typeof config.readCeiling === "number" ? Math.round(config.readCeiling) : null;
  return {
    region,
    endpoint,
    signIn,
    chosen,
    splits,
    ceiling: ceiling === null ? null : Math.min(MAX_CEILING, Math.max(1, ceiling)),
  };
}

/** A count as a person reads it: `1,204,332`, or `1.2 million` past ten thousand. */
function count(value: number): string {
  if (value < 10_000) return value.toLocaleString("en-US");
  if (value < 1_000_000) return `${Math.round(value / 1000).toLocaleString("en-US")} thousand`;
  return `${(value / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 1 })} million`;
}

/** A size as a person reads it. */
function size(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString("en-US", { maximumFractionDigits: unit === 0 ? 0 : 1 })} ${units[unit]}`;
}

/** What DynamoDB says of a table that a sync needs. */
interface Described {
  name: string;
  key: { name: string; type: "S" | "N" | "B" }[];
  items: number;
  bytes: number;
  /** A provisioned table's read capacity; null for an on-demand one. */
  provisioned: number | null;
}

function described(name: string, table: TableDescription | undefined): Described {
  const types = new Map(
    (table?.AttributeDefinitions ?? []).map((each) => [each.AttributeName, each.AttributeType]),
  );
  const key = [...(table?.KeySchema ?? [])]
    // The partition key first, then the sort key.
    .sort((a, b) => (a.KeyType === "HASH" ? -1 : b.KeyType === "HASH" ? 1 : 0))
    .flatMap((each) => {
      const type = types.get(each.AttributeName);
      return each.AttributeName !== undefined && (type === "S" || type === "N" || type === "B")
        ? [{ name: each.AttributeName, type }]
        : [];
    });
  if (key.length === 0) {
    throw new NoviError(
      "datasource-unavailable",
      `DynamoDB described ${name} without its key, so Novi cannot read it.`,
    );
  }
  const onDemand = table?.BillingModeSummary?.BillingMode === "PAY_PER_REQUEST";
  const units = table?.ProvisionedThroughput?.ReadCapacityUnits ?? 0;
  return {
    name,
    key,
    items: Math.max(0, table?.ItemCount ?? 0),
    bytes: Math.max(0, table?.TableSizeBytes ?? 0),
    provisioned: onDemand || units <= 0 ? null : units,
  };
}

async function tablePage(
  client: DynamoDBClient,
  region: string,
  after: string | undefined,
  signal: AbortSignal,
): Promise<ListTablesCommandOutput> {
  let page: ListTablesCommandOutput;
  try {
    page = await client.send(
      new ListTablesCommand({
        Limit: 100,
        ...(after === undefined ? {} : { ExclusiveStartTableName: after }),
      }),
      { abortSignal: signal },
    );
  } catch (error) {
    throw awsError(error, { region, action: "list" });
  }
  if ((page.TableNames?.length ?? 0) > 100)
    throw new NoviError("datasource-unavailable", "DynamoDB sent more tables than requested.");
  return page;
}

class DynamoDbConnection implements SyncedConnection {
  readonly #settings: Settings;
  readonly #client: DynamoDBClient;
  readonly #options: DynamoDbOptions;
  /** Stops what the connection still has under way when it closes. */
  readonly #closing: AbortController;
  #described: Map<string, Described> | null = null;

  constructor(
    settings: Settings,
    client: DynamoDBClient,
    closing: AbortController,
    options: DynamoDbOptions,
  ) {
    this.#settings = settings;
    this.#client = client;
    this.#closing = closing;
    this.#options = options;
  }

  get #region() {
    return this.#settings.region;
  }

  /** The tables read: those chosen, or every one the account can list, by name. */
  async #names(signal: AbortSignal): Promise<string[]> {
    if (this.#settings.chosen !== null) return this.#settings.chosen;
    const names: string[] = [];
    let after: string | undefined;
    do {
      const page = await tablePage(this.#client, this.#region, after, signal);
      const next = page.LastEvaluatedTableName;
      if (next !== undefined && next === after) {
        throw new NoviError(
          "datasource-unavailable",
          "DynamoDB listed the same tables again, so Novi stopped.",
        );
      }
      names.push(...(page.TableNames ?? []));
      if (names.length > MAX_TABLES) {
        throw new NoviError(
          "datasource-unavailable",
          `The region has more than ${MAX_TABLES} tables, more than one data source reads. Choose the tables to read.`,
        );
      }
      after = next;
    } while (after !== undefined);
    if (names.length === 0) {
      throw new NoviError(
        "datasource-unavailable",
        `The account has no tables in ${this.#region}.`,
      );
    }
    return names;
  }

  /** Each table read, as DynamoDB describes it, a few at a time. */
  async #describe(signal: AbortSignal): Promise<Map<string, Described>> {
    if (this.#described !== null) return this.#described;
    const names = await this.#names(signal);
    for (const [table] of this.#settings.splits) {
      if (!names.includes(table)) {
        throw invalid(`${table} is split, but it is not one of the tables Novi reads.`, "splits");
      }
    }
    const out = new Map<string, Described>();
    for (let at = 0; at < names.length; at += 8) {
      const some = await Promise.all(
        names.slice(at, at + 8).map(async (name) => {
          try {
            const answer = await this.#client.send(new DescribeTableCommand({ TableName: name }), {
              abortSignal: signal,
            });
            return described(name, answer.Table);
          } catch (error) {
            // A table named in the form that cannot be described is a setting to correct, not
            // a service out of reach: DynamoDB says AccessDenied for a table the account may
            // not describe, whether it exists or not.
            const code = error instanceof Error ? error.name : "";
            if (
              this.#settings.chosen !== null &&
              ["ResourceNotFoundException", "AccessDeniedException", "AccessDenied"].includes(code)
            ) {
              throw invalid(
                `Novi cannot describe the table ${name} in ${this.#region}: there is none by that name, or the account may not describe it. Check the name as DynamoDB spells it (capitals count), the region, and that the account has dynamodb:DescribeTable on it.`,
                "tableNames",
              );
            }
            throw awsError(error, { region: this.#region, action: "describe", table: name });
          }
        }),
      );
      for (const table of some) out.set(table.name, table);
    }
    for (const [table, attribute] of this.#settings.splits) {
      if (out.get(table)?.key.some((key) => key.name === attribute)) {
        throw invalid(
          `${table} cannot be split by ${attribute}, which is part of its key.`,
          "splits",
        );
      }
    }
    this.#described = out;
    return out;
  }

  /** The read units a second a sync of `table` spends at most. */
  #ceiling(table: Described): number {
    if (this.#settings.ceiling !== null) return this.#settings.ceiling;
    return table.provisioned === null
      ? DEFAULT_CEILING
      : Math.max(1, Math.min(DEFAULT_CEILING, Math.floor(table.provisioned * PROVISIONED_SHARE)));
  }

  /**
   * Signs in and describes every table read: says how many items they
   * hold and about what a sync of them spends, once, before the first.
   */
  async test(signal: AbortSignal): Promise<{ version: string }> {
    const tables = [...(await this.#describe(signal)).values()];
    const items = tables.reduce((sum, table) => sum + table.items, 0);
    const bytes = tables.reduce((sum, table) => sum + table.bytes, 0);
    const units = Math.ceil(bytes / BYTES_PER_UNIT);
    const seconds = tables.reduce(
      (sum, table) => sum + table.bytes / BYTES_PER_UNIT / this.#ceiling(table),
      0,
    );
    const many = (n: number, one: string, more: string) => `${count(n)} ${n === 1 ? one : more}`;
    const what =
      tables.length <= 3
        ? tables
            .map(
              (table) =>
                `${table.name}: ${many(table.items, "item", "items")}, ${size(table.bytes)}`,
            )
            .join("; ")
        : `${tables.length} tables, ${many(items, "item", "items")}, ${size(bytes)}`;
    const time =
      seconds < 90
        ? "about a minute"
        : seconds < 90 * 60
          ? `about ${Math.round(seconds / 60)} minutes`
          : `about ${Math.round(seconds / 3600)} hours`;
    return {
      version: `${what}. A sync reads about ${many(units, "read unit", "read units")}, in ${time}.`,
    };
  }

  async tables(signal: AbortSignal): Promise<SyncedTable[]> {
    const tables = await this.#describe(signal);
    return [...tables.values()].map((table) => {
      const split = this.#settings.splits.get(table.name);
      return {
        name: table.name,
        description: `The items of the DynamoDB table ${table.name}.`,
        key: table.key.map((key) => key.name),
        columns: table.key.map((key) => ItemColumns.keyColumn(key.name, key.type)),
        openColumns: true,
        ...(split === undefined ? {} : { splitBy: split }),
      };
    });
  }

  async pull(table: SyncedTable, request: PullRequest): Promise<Pull> {
    const tables = await this.#describe(request.signal);
    const found = tables.get(table.name);
    if (found === undefined) {
      throw new NoviError("not-found", `Novi does not read a DynamoDB table named ${table.name}.`);
    }
    const plan = planScan(this.#ceiling(found), found.items, found.bytes);
    // Every pull reads the table whole: DynamoDB cannot say what changed since a mark.
    return {
      replaces: { kind: "table" },
      batches: scanTable({
        client: this.#client,
        table: found.name,
        region: this.#region,
        plan,
        columns: new ItemColumns(new Map(found.key.map((key) => [key.name, key.type]))),
        resume: request.resumes?.kind === "table" ? request.resume : null,
        signal: request.signal,
        onPage: this.#options.onPage,
        now: this.#options.now,
        sleep: this.#options.sleep,
      }),
    };
  }

  async close(): Promise<void> {
    this.#closing.abort();
    this.#client.destroy();
  }
}

/** Amazon DynamoDB, its tables read whole by `Scan`. */
export function amazonDynamoDb(options: DynamoDbOptions = {}): SyncedKind {
  const readSettings = (config: FormValue, context: SyncedContext) =>
    settings(config, {
      dynamoEndpoint: options.dynamoEndpoint,
      serverAllowed: context.serverCredentials === true,
    });

  const clientFor = (read: Settings, context: SyncedContext, signal: AbortSignal) => {
    const credentials = credentialsFor(read, context, signal, {
      now: options.now ?? Date.now,
      stsEndpoint: options.stsEndpoint,
    });
    return dynamoClient(read, context, signal, credentials, SCAN_ANSWER_BYTES);
  };
  return {
    id: "amazon-dynamodb",
    displayName: "Amazon DynamoDB",
    form: FORM,
    // Every sync reads each table whole, spending read units: hourly by default, at most every 15 minutes.
    limits: { defaultIntervalMinutes: 60, minIntervalMinutes: 15 },
    // How one signs in may name another account: a change ends the round in progress, and the next
    // round reads every table whole with the new one. The ceiling changes nothing read.
    endsRound: ["signIn", "accessKeyId", "roleArn", "externalId"],
    readsAlike: ["readCeiling"],
    scope(config) {
      const endpoint = text(config.endpoint).toLowerCase().replace(/\/+$/, "");
      return {
        region: text(config.region).toLowerCase(),
        endpoint: endpoint === "" ? null : endpoint,
        tables: config.tables === "chosen" ? tableNames(config.tableNames).sort() : null,
        splits: splitLines(config.splits)
          .map((each) => `${each.table}:${each.attribute}`)
          .sort(),
      };
    },
    async listChoices(config, context, { search, signal, limit }) {
      // Only where and how to sign in must be complete. A split may still lack its attribute.
      const read = readSettings({ ...config, tables: "all", splits: "" }, context);
      const client = clientFor(read, context, signal);
      try {
        const names = new Set<string>();
        const needle = search.toLowerCase();
        let after: string | undefined;
        // ListTables has no filter. Bound the pages too, even when a page is empty.
        for (let page = 0; page < MAX_TABLES / 100; page++) {
          const answer = await tablePage(client, read.region, after, signal);
          for (const name of answer.TableNames ?? []) {
            if (!TABLE_NAME.test(name))
              throw new NoviError("datasource-unavailable", "DynamoDB sent an invalid table name.");
            if (name.toLowerCase().includes(needle)) names.add(name);
          }
          after = answer.LastEvaluatedTableName;
          if (after === undefined) break;
          if (!TABLE_NAME.test(after))
            throw new NoviError("datasource-unavailable", "DynamoDB sent an invalid page.");
        }
        return {
          choices: [...names].slice(0, limit),
          more: after === undefined ? Math.max(0, names.size - limit) : null,
        };
      } finally {
        client.destroy();
      }
    },
    async connect(config, context: SyncedContext) {
      const read = readSettings(config, context);
      // The connection's own signal: a call that gives none is stopped when the connection closes.
      const closing = new AbortController();
      const client = clientFor(read, context, closing.signal);
      return new DynamoDbConnection(read, client, closing, options);
    },
  };
}
