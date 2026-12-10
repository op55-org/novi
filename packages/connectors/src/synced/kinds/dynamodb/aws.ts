import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { AssumeRoleCommand, type AssumeRoleCommandOutput, STSClient } from "@aws-sdk/client-sts";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { isNoviError, NoviError } from "@novi/core";
import { throttled } from "../../errors.ts";
import type { ServiceResponse, SyncedContext } from "../../types.ts";

/**
 * Amazon's side of the DynamoDB kind: the SDK's clients, sending every
 * request through `SyncedContext.fetch`, signed in with what the form
 * chose, and their errors in words an administrator can act on.
 *
 * - **One way to the network.** The clients (DynamoDB's, and STS's for a
 *   role to assume) are given a request handler over `context.fetch`, so
 *   the operator's host rules, the address checked once, the bounds on
 *   size and time, and the service's waits hold for the SDK as for any
 *   kind. The SDK's own handler is never used. Only the SDK's credential
 *   chain, chosen in the form as "this server's AWS role" and allowed by
 *   the operator, reaches the server's own metadata service, as it must.
 * - **Nothing from the server's environment but by that choice.** The
 *   region, the endpoint, the credentials, retries, and every setting the
 *   SDK would otherwise read from the environment or `~/.aws` that could
 *   send a request elsewhere (endpoint discovery, FIPS and dual-stack
 *   endpoints, account endpoints, `AWS_ENDPOINT_URL`) are given
 *   explicitly. With an access key chosen, the SDK has that key and
 *   nothing else: an empty one is refused, never filled from elsewhere.
 * - **One retry, the shared fetch's.** The SDK sends each request once
 *   (`maxAttempts: 1`); the shared fetch waits and sends again on a `429`
 *   or `503`, and on DynamoDB's own refusals for throughput and its
 *   internal errors (`waitFor`), and stops the sync, to go on later, when
 *   the wait is long.
 */

/** How a source signs in to AWS, as its form chose. */
export type SignIn =
  | { kind: "keys"; accessKeyId: string; secretAccessKey: string }
  /** The server's own credentials (the SDK's default chain), and a role to assume with them. */
  | { kind: "server"; roleArn: string | null; externalId: string | null };

/** Where a source's tables are, and how it signs in. */
export interface AwsPlace {
  region: string;
  /** DynamoDB's address: the region's, or the one the administrator set. */
  endpoint: URL;
  signIn: SignIn;
}

/** An AWS region's name, as AWS writes them (`eu-west-1`, `us-gov-west-1`). */
export const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;

/** An IAM role's ARN, in any of AWS's partitions. */
export const ROLE_ARN = /^arn:aws(-[a-z]+)*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;

/** The domain AWS's endpoints of a region are under. */
const domainOf = (region: string) =>
  region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";

/** DynamoDB's address in a region. */
export const regionEndpoint = (region: string) =>
  new URL(`https://dynamodb.${region}.${domainOf(region)}`);

/** The longest a Scan's answer may be: a page is at most 1 MB of items, larger as JSON. */
export const SCAN_ANSWER_BYTES = 16 * 1024 * 1024;
/** The longest any other answer may be (a table's description, a page of names). */
const ANSWER_BYTES = 4 * 1024 * 1024;

/** A request as the SDK hands it to its handler (`HttpRequest` of `@smithy/core`). */
interface SdkRequest {
  method: string;
  protocol: string;
  hostname: string;
  port?: number | undefined;
  path: string;
  query?: Record<string, string | readonly string[] | null> | undefined;
  headers: Record<string, string>;
  body?: unknown;
}

/** What `handle` is given besides the request: the call's signal. */
interface SdkOptions {
  abortSignal?: { aborted: boolean } | undefined;
}

/** The query string as SigV4 encodes it (RFC 3986), so the address sent is the one signed. */
function queryOf(query: SdkRequest["query"]): string {
  const encode = (text: string) =>
    encodeURIComponent(text).replace(
      /[!'()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === null) parts.push(encode(key));
    else
      for (const each of Array.isArray(value) ? value : [value]) {
        parts.push(`${encode(key)}=${encode(String(each))}`);
      }
  }
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

/**
 * What a DynamoDB answer means that its status does not say: its
 * refusals for throughput (a `400` naming them) are refusals for the
 * allowance, and its internal error (a `500`) is its being busy. Both are
 * sent again after a wait, as documented.
 */
export function dynamoWaitFor(answer: ServiceResponse): "allowance" | "busy" | null {
  if (answer.status !== 400 && answer.status !== 500) return null;
  const type = errorType(answer);
  if (
    answer.status === 400 &&
    /(ProvisionedThroughputExceededException|ThrottlingException|RequestLimitExceeded)$/.test(type)
  ) {
    return "allowance";
  }
  return answer.status === 500 && /InternalServerError$/.test(type) ? "busy" : null;
}

/** The error type a JSON answer names (`__type`, or the `x-amzn-errortype` header). */
function errorType(answer: ServiceResponse): string {
  const header = answer.headers["x-amzn-errortype"];
  if (header !== undefined) return header.split(":")[0] ?? "";
  try {
    const body: unknown = JSON.parse(answer.text);
    if (typeof body === "object" && body !== null && "__type" in body) {
      return String((body as { __type: unknown }).__type);
    }
  } catch {
    // Not JSON: no type of DynamoDB's.
  }
  return "";
}

/**
 * The SDK's request handler, over `context.fetch`: the request as the SDK
 * signed it, sent to the address it names, and the answer handed back as
 * bytes. `fallback` stops a request whose call gave no signal.
 */
export function serviceHandler(
  context: SyncedContext,
  fallback: AbortSignal,
  options: { maxBytes: number; waitFor?: (answer: ServiceResponse) => "allowance" | "busy" | null },
) {
  return {
    async handle(request: SdkRequest, given?: SdkOptions) {
      const port = request.port === undefined ? "" : `:${request.port}`;
      const url = `${request.protocol}//${request.hostname}${port}${request.path}${queryOf(request.query)}`;
      const method = request.method.toUpperCase();
      if (method !== "GET" && method !== "POST") {
        throw new NoviError(
          "internal",
          `The AWS SDK asked to send a ${method}, which Novi does not.`,
        );
      }
      const body = request.body;
      let text: string | undefined;
      if (body === undefined || body === null) text = undefined;
      else if (typeof body === "string") text = body;
      // Its bytes as they are: the SDK's body may answer `valueOf` with text of its own.
      else if (body instanceof Uint8Array) text = new TextDecoder().decode(body);
      else throw new NoviError("internal", "The AWS SDK gave a request body Novi does not send.");
      const signal = given?.abortSignal instanceof AbortSignal ? given.abortSignal : fallback;
      const answer = await context.fetch(url, {
        method,
        headers: request.headers,
        ...(text === undefined ? {} : { body: text }),
        signal,
        maxBytes: options.maxBytes,
        ...(options.waitFor ? { waitFor: options.waitFor } : {}),
      });
      return {
        response: {
          statusCode: answer.status,
          headers: answer.headers,
          body: new Uint8Array(Buffer.from(answer.text, "utf8")),
        },
      };
    },
    updateHttpClientConfig() {
      // Nothing to configure: every request goes through the shared fetch.
    },
    httpHandlerConfigs() {
      return {};
    },
  };
}

/** Credentials as the SDK takes them. */
interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
  expiration?: Date | undefined;
}

/** What the SDK calls to sign a request: credentials, as often as it needs them. */
type CredentialSource = () => Promise<Credentials>;

/** The SDK's settings every client of a source shares: nothing left to the environment. */
const FIXED = {
  maxAttempts: 1,
  retryMode: "standard",
  defaultsMode: "standard",
  useFipsEndpoint: false,
  useDualstackEndpoint: false,
} as const;

/** A credential chain that refuses: the SDK never falls back to the server's own. */
const noFallback = () => async (): Promise<Credentials> => {
  throw new NoviError(
    "internal",
    "The AWS SDK looked for credentials of the server's, which Novi never gives it unasked.",
  );
};

/** How long before credentials expire Novi asks for new ones, in milliseconds. */
const REFRESH_EARLY_MS = 5 * 60_000;

/**
 * The credentials a source signs with: the form's access key, or the
 * server's own (the SDK's default chain), and then a role assumed with
 * them through STS, kept until shortly before they expire.
 */
export function credentialsFor(
  place: AwsPlace,
  context: SyncedContext,
  signal: AbortSignal,
  options: { now: () => number; stsEndpoint?: string | undefined },
): CredentialSource {
  const now = options.now;
  const signIn = place.signIn;
  if (signIn.kind === "keys") {
    const credentials = {
      accessKeyId: signIn.accessKeyId,
      secretAccessKey: signIn.secretAccessKey,
    };
    return async () => credentials;
  }
  if (context.serverCredentials !== true) {
    throw new NoviError(
      "invalid-request",
      "This server's operator has not let data sources sign in with the server's own AWS role (NOVI_SYNC_SERVER_CREDENTIALS). Sign in with an access key.",
      { details: { field: "signIn" } },
    );
  }
  const chain = defaultProvider();
  const own: CredentialSource = async () => {
    try {
      return await chain();
    } catch (error) {
      if (isNoviError(error)) throw error;
      throw new NoviError(
        "datasource-unavailable",
        "Novi's server found no AWS credentials of its own: no instance or task role, web identity, or credentials in its environment. Sign in with an access key, or give the server a role.",
      );
    }
  };
  const roleArn = signIn.roleArn;
  if (roleArn === null) return own;
  const sts = new STSClient({
    ...FIXED,
    region: place.region,
    endpoint: options.stsEndpoint ?? `https://sts.${place.region}.${domainOf(place.region)}`,
    credentials: own,
    credentialDefaultProvider: noFallback,
    requestHandler: serviceHandler(context, signal, { maxBytes: ANSWER_BYTES }),
  });
  let held: Credentials | null = null;
  return async () => {
    if (held !== null && (held.expiration?.getTime() ?? 0) - REFRESH_EARLY_MS > now()) return held;
    let answer: AssumeRoleCommandOutput;
    try {
      answer = await sts.send(
        new AssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: "novi-sync",
          DurationSeconds: 3600,
          ...(signIn.externalId === null ? {} : { ExternalId: signIn.externalId }),
        }),
        { abortSignal: signal },
      );
    } catch (error) {
      throw awsError(error, { region: place.region, action: "assume", role: roleArn });
    }
    const given = answer.Credentials;
    if (
      given?.AccessKeyId === undefined ||
      given.SecretAccessKey === undefined ||
      given.SessionToken === undefined
    ) {
      throw new NoviError(
        "datasource-unavailable",
        "AWS STS answered without credentials for the role.",
      );
    }
    held = {
      accessKeyId: given.AccessKeyId,
      secretAccessKey: given.SecretAccessKey,
      sessionToken: given.SessionToken,
      expiration: given.Expiration,
    };
    return held;
  };
}

/** DynamoDB's client for a source: its region, its endpoint, its credentials, the shared fetch. */
export function dynamoClient(
  place: AwsPlace,
  context: SyncedContext,
  signal: AbortSignal,
  credentials: CredentialSource,
  maxBytes: number,
): DynamoDBClient {
  return new DynamoDBClient({
    ...FIXED,
    region: place.region,
    // Always given, so neither AWS_ENDPOINT_URL nor ~/.aws/config can name another.
    endpoint: place.endpoint.href.replace(/\/$/, ""),
    accountIdEndpointMode: "disabled",
    endpointDiscoveryEnabled: false,
    credentials,
    credentialDefaultProvider: noFallback,
    requestHandler: serviceHandler(context, signal, { maxBytes, waitFor: dynamoWaitFor }),
  });
}

/** What a request was doing, for the words of its failure. */
export interface Doing {
  region: string;
  action: "list" | "describe" | "scan" | "assume";
  table?: string | undefined;
  role?: string | undefined;
}

const ACTIONS: Record<Doing["action"], string> = {
  list: "dynamodb:ListTables",
  describe: "dynamodb:DescribeTable",
  scan: "dynamodb:Scan",
  assume: "sts:AssumeRole",
};

/**
 * An error of the SDK's in Novi's words: what was refused and what to
 * check, naming the table or role from what Novi asked, never from what
 * the service answered. A `NoviError` (the shared fetch's) is kept as it is.
 */
export function awsError(error: unknown, doing: Doing): Error {
  if (isNoviError(error)) return error;
  const name = error instanceof Error ? error.name : "";
  const status =
    typeof error === "object" && error !== null && "$metadata" in error
      ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      : undefined;
  const unavailable = (message: string) => new NoviError("datasource-unavailable", message);
  const table = doing.table === undefined ? "" : ` ${doing.table}`;
  switch (name) {
    case "UnrecognizedClientException":
    case "InvalidClientTokenId":
    case "MissingAuthenticationTokenException":
    case "MissingAuthenticationToken":
      return unavailable(
        "AWS did not recognize the access key. Check the access key ID, and that the key is active.",
      );
    case "InvalidSignatureException":
    case "SignatureDoesNotMatch":
    case "IncompleteSignatureException":
      return unavailable("AWS refused the request's signature. Check the secret access key.");
    case "ExpiredTokenException":
    case "ExpiredToken":
      return unavailable(
        "The AWS credentials have expired. Give the source a current access key, or check the server's role.",
      );
    case "AccessDeniedException":
    case "AccessDenied":
      return doing.action === "assume"
        ? unavailable(
            `The server's role may not assume ${doing.role ?? "the role"}. Check the role's trust policy, and the external ID.`,
          )
        : unavailable(
            `The account may not ${doing.action === "list" ? "list the tables" : `read${table}`} in ${doing.region} (${ACTIONS[doing.action]}). Give it dynamodb:ListTables, dynamodb:DescribeTable, and dynamodb:Scan.`,
          );
    case "ResourceNotFoundException":
      return unavailable(
        `There is no table named${table} in ${doing.region} that the account can read.`,
      );
    case "ProvisionedThroughputExceededException":
    case "ThrottlingException":
    case "RequestLimitExceeded":
      return throttled(
        60,
        `DynamoDB refused reads of${table || " the tables"} for now: the table's throughput is used up. The sync goes on after a wait.`,
      );
    case "RegionDisabledException":
      return unavailable(
        `STS is not turned on in ${doing.region} for the account. Turn it on, or choose another region.`,
      );
  }
  if (name !== "" && status !== undefined) {
    return unavailable(
      `DynamoDB refused Novi's request${table === "" ? "" : ` for${table}`} (${name}, ${status}).`,
    );
  }
  return unavailable(
    `Novi could not read the answer DynamoDB gave${table === "" ? "" : ` for${table}`}. Check the endpoint.`,
  );
}
