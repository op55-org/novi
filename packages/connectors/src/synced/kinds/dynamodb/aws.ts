import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { AssumeRoleCommand, type AssumeRoleCommandOutput, STSClient } from "@aws-sdk/client-sts";
import { fromEnv } from "@aws-sdk/credential-provider-env";
import { fromHttp } from "@aws-sdk/credential-provider-http";
import { fromTokenFile } from "@aws-sdk/credential-provider-web-identity";
import { isNoviError, NoviError } from "@novi/core";
import {
  ENV_CMDS_FULL_URI,
  ENV_CMDS_RELATIVE_URI,
  fromContainerMetadata,
  fromInstanceMetadata,
} from "@smithy/credential-provider-imds";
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
 *   kind. The SDK's own handler is never used for them.
 * - **The server's own credentials, only as the operator allows.** Chosen
 *   in the form as "this server's AWS role" and allowed by
 *   `NOVI_SYNC_SERVER_CREDENTIALS`, they are found by the SDK's own
 *   providers, outside Novi's host rules (`serverCredentials`): keys in the
 *   environment, a web identity token (which the SDK exchanges at STS
 *   itself), the container credentials address, and the instance metadata
 *   service. No profile is used for them, so no `credential_process`
 *   program runs and no SSO session or profile role is used; the metadata
 *   provider alone reads the profile, for its own address and version.
 *   With the server's role, the endpoint is DynamoDB's own
 *   (`isDynamoEndpoint`): the role's signed requests and session token go
 *   nowhere else.
 * - **Nothing from the server's environment changes a request.** The
 *   region, the endpoint, the credentials, retries, and every setting the
 *   clients would otherwise load from the environment or a profile
 *   (`FIXED`, and each client's own: endpoint discovery, account
 *   endpoints, sigv4a's regions) are given, and what the SDK adds to a
 *   request from the environment is taken out (`steady`). With an access
 *   key, no file of `~/.aws` is opened. With an access key chosen, the SDK
 *   has that key and nothing else: an empty one is refused, never filled
 *   from elsewhere. `dynamodb-environment.test.ts` holds this: requests
 *   under an environment and profiles set against every one of these are
 *   the same as under none.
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

/** An AWS region's name, as AWS writes them (`eu-west-1`, `us-gov-west-1`, `eusc-de-east-1`). */
export const REGION = /^[a-z]{2,4}(-[a-z]+)+-\d{1,2}$/;

/** An IAM role's ARN, in any of AWS's partitions. */
export const ROLE_ARN = /^arn:aws(-[a-z]+)*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;

/**
 * The partitions whose endpoints Novi knows, with the regions of each as
 * the SDK's partition table writes them (`@aws-sdk/core`, `partitions`):
 * AWS's commercial regions and GovCloud under `amazonaws.com`, China's
 * under `amazonaws.com.cn`. Others (the ISO partitions, the European
 * Sovereign Cloud) are reached by an endpoint the administrator sets.
 */
const PARTITIONS: readonly { regions: RegExp; domain: string }[] = [
  { regions: /^(us|eu|ap|sa|ca|me|af|il|mx)-\w+-\d+$/, domain: "amazonaws.com" },
  { regions: /^us-gov-\w+-\d+$/, domain: "amazonaws.com" },
  { regions: /^cn-\w+-\d+$/, domain: "amazonaws.com.cn" },
];

/** The domain AWS's endpoints of a region are under; null for a partition Novi does not know. */
export const domainOf = (region: string): string | null =>
  PARTITIONS.find((partition) => partition.regions.test(region))?.domain ?? null;

/** DynamoDB's address in a region; null for a partition Novi does not know. */
export function regionEndpoint(region: string): URL | null {
  const domain = domainOf(region);
  return domain === null ? null : new URL(`https://dynamodb.${region}.${domain}`);
}

/**
 * Whether `url` is DynamoDB's own address in `region`, in a form AWS
 * documents: the region's endpoint and its FIPS one, an account's
 * (`<account>.ddb.<region>`), from the SDK's endpoint rules, or a VPC
 * endpoint's, regional or zonal (`vpce-….dynamodb.<region>.vpce`), from
 * "AWS PrivateLink for DynamoDB"; under the region's own domain, over
 * https on its own port. The URL parser has written the host in lower
 * case; a trailing dot, a port, or an address in digits is no match.
 */
export function isDynamoEndpoint(url: URL, region: string): boolean {
  const domain = domainOf(region);
  if (domain === null || url.protocol !== "https:" || url.port !== "") return false;
  const host = url.hostname;
  const vpc = `.dynamodb.${region}.vpce.${domain}`;
  if (host.endsWith(vpc)) return /^vpce-[a-z0-9]+(-[a-z0-9]+)*$/.test(host.slice(0, -vpc.length));
  const regional = `.${region}.${domain}`;
  if (!host.endsWith(regional)) return false;
  const first = host.slice(0, -regional.length);
  return first === "dynamodb" || first === "dynamodb-fips" || /^\d{12}\.ddb$/.test(first);
}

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

/**
 * The SDK's settings every client of a source shares: each one the
 * clients would otherwise load from the environment or a profile, given.
 * They are the `loadConfig` calls of `getRuntimeConfig` in
 * `@aws-sdk/client-dynamodb` and `@aws-sdk/client-sts`, of the signer
 * (`resolveAwsSdkSigV4Config`, `@aws-sdk/core`), and of the endpoint
 * resolver (`getEndpointFromConfig`, `@smithy/core`); a client's own are
 * given where it is made.
 */
const FIXED = {
  maxAttempts: 1,
  retryMode: "standard" as const,
  defaultsMode: "standard" as const,
  useFipsEndpoint: false,
  useDualstackEndpoint: false,
  // SigV4 alone: `sigv4a` from a profile would sign STS's requests for no region.
  authSchemePreference: ["sigv4"],
  // Not an application id of the server's (`sdk_ua_app_id`, `AWS_SDK_UA_APP_ID`).
  userAgentAppId: "novi",
  // Never an endpoint from `AWS_ENDPOINT_URL*` or a profile's `services`, whatever is given.
  ignoreConfiguredEndpointUrls: true,
  // The SDK's own default: a signature's time follows the service's clock after a skew.
  disableClockSkewCorrection: false,
};

/** A client of the SDK's, as far as `steady` changes it. */
interface SdkClient {
  config: { defaultUserAgentProvider: () => Promise<[string, string?][]> };
  middlewareStack: { remove(name: string): boolean };
}

/**
 * Takes out of a client what it would add to each request from the
 * server's environment rather than its settings: the user agent's
 * `exec-env/` part (`AWS_EXECUTION_ENV`), and the trace headers of a
 * Lambda function (`_X_AMZN_TRACE_ID` with `AWS_LAMBDA_FUNCTION_NAME`, and
 * an invocation's `traceparent`), which the SDK's `recursionDetectionMiddleware`
 * adds.
 */
function steady<Client extends SdkClient>(client: Client): Client {
  client.middlewareStack.remove("recursionDetectionMiddleware");
  const given = client.config.defaultUserAgentProvider;
  client.config.defaultUserAgentProvider = async () =>
    (await given()).filter(([name]) => !name.startsWith("exec-env/"));
  return client;
}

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
 * The server's own credentials, as the SDK's default chain finds them less
 * its profiles: keys in the environment (`AWS_ACCESS_KEY_ID`), a web
 * identity token (`AWS_WEB_IDENTITY_TOKEN_FILE` and `AWS_ROLE_ARN`: a pod's
 * or a task's role), the container credentials address (ECS, EKS Pod
 * Identity), then the instance metadata service, unless
 * `AWS_EC2_METADATA_DISABLED`. No profile of `~/.aws` is used for them, so
 * no `credential_process` program runs and no SSO session or profile role
 * is used. Each provider reaches what it reaches itself, outside Novi's
 * host rules, as the operator's environment says: the web identity's STS
 * by the SDK's own client, the container's address, the metadata service
 * at its address (which `AWS_EC2_METADATA_SERVICE_ENDPOINT`, or the
 * profile's `ec2_metadata_service_endpoint`, may move).
 */
async function serverCredentials(): Promise<Credentials> {
  const container =
    process.env[ENV_CMDS_RELATIVE_URI] !== undefined ||
    process.env[ENV_CMDS_FULL_URI] !== undefined;
  const imdsDisabled =
    process.env.AWS_EC2_METADATA_DISABLED !== undefined &&
    process.env.AWS_EC2_METADATA_DISABLED !== "false";
  const providers: { from: string; get: () => Promise<Credentials> }[] = [
    { from: "its environment", get: () => fromEnv()() },
    { from: "its web identity token", get: () => fromTokenFile()() },
    ...(container
      ? [
          { from: "its container's credentials address", get: () => fromHttp()() },
          { from: "its container's credentials address", get: () => fromContainerMetadata()() },
        ]
      : imdsDisabled
        ? []
        : [{ from: "the instance metadata service", get: () => fromInstanceMetadata()() }]),
  ];
  for (const provider of providers) {
    try {
      return await provider.get();
    } catch (error) {
      // As the SDK's chain: a provider that found nothing of its kind says the next may try;
      // one that found its kind and failed ends the search, in its own words.
      if ((error as { tryNextLink?: unknown } | null)?.tryNextLink !== true) {
        throw new NoviError(
          "datasource-unavailable",
          `Novi's server could not get its AWS credentials from ${provider.from} (${firstLine(error)}). Check the server's role, or sign in with an access key.`,
        );
      }
    }
  }
  throw new NoviError(
    "datasource-unavailable",
    "Novi's server found no AWS credentials of its own: no instance or task role, web identity, or credentials in its environment. Sign in with an access key, or give the server a role.",
  );
}

/** An error's first line, on one line and at most 200 characters: words for an administrator. */
function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = (text.split("\n")[0] ?? "").replace(/[\p{Cc}\s]+/gu, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line || "no reason given";
}

/** The refusal of the server's own role where the operator has not allowed it, on the sign-in field. */
export function serverRoleRefused(): NoviError {
  return new NoviError(
    "invalid-request",
    "This server's operator has not let data sources sign in with the server's own AWS role (NOVI_SYNC_SERVER_CREDENTIALS). Sign in with an access key.",
    { details: { field: "signIn" } },
  );
}

/**
 * `credentials`, named to the machinery as values the kind holds
 * (`SyncedContext.heldSecret`), so no text Novi keeps carries them: every
 * part of credentials the form does not hold (the server's own, a role's
 * session), the session token included, which each request carries.
 */
function held(context: SyncedContext, credentials: Credentials): Credentials {
  context.heldSecret?.(credentials.accessKeyId);
  context.heldSecret?.(credentials.secretAccessKey);
  if (credentials.sessionToken !== undefined) context.heldSecret?.(credentials.sessionToken);
  return credentials;
}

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
  if (context.serverCredentials !== true) throw serverRoleRefused();
  const own: CredentialSource = async () => held(context, await serverCredentials());
  const roleArn = signIn.roleArn;
  if (roleArn === null) return own;
  const sts = steady(
    new STSClient({
      ...FIXED,
      region: place.region,
      sigv4aSigningRegionSet: [place.region],
      endpoint:
        options.stsEndpoint ??
        `https://sts.${place.region}.${domainOf(place.region) ?? "amazonaws.com"}`,
      credentials: own,
      credentialDefaultProvider: noFallback,
      requestHandler: serviceHandler(context, signal, { maxBytes: ANSWER_BYTES }),
    }),
  );
  let session: Credentials | null = null;
  return async () => {
    if (session !== null && (session.expiration?.getTime() ?? 0) - REFRESH_EARLY_MS > now()) {
      return session;
    }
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
    session = held(context, {
      accessKeyId: given.AccessKeyId,
      secretAccessKey: given.SecretAccessKey,
      sessionToken: given.SessionToken,
      expiration: given.Expiration,
    });
    return session;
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
  return steady(
    new DynamoDBClient({
      ...FIXED,
      region: place.region,
      // Always given, so neither AWS_ENDPOINT_URL nor ~/.aws/config can name another.
      endpoint: place.endpoint.href.replace(/\/$/, ""),
      accountIdEndpointMode: "disabled",
      endpointDiscoveryEnabled: false,
      endpointDiscoveryEnabledProvider: async () => false,
      credentials,
      credentialDefaultProvider: noFallback,
      requestHandler: serviceHandler(context, signal, { maxBytes, waitFor: dynamoWaitFor }),
    }),
  );
}

/**
 * An AWS error's name as AWS writes them (`ValidationException`,
 * `com.amazonaws.dynamodb.v20120810#ResourceNotFoundException` cut to its
 * last part by the SDK): a letter, then up to 63 letters and digits.
 */
const AWS_ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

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
  if (status !== undefined) {
    // The name is the service's own text: kept only in the form an AWS error's name takes.
    const named = AWS_ERROR_NAME.test(name) ? `${name}, ` : "";
    return unavailable(
      `DynamoDB refused Novi's request${table === "" ? "" : ` for${table}`} (${named}${status}).`,
    );
  }
  return unavailable(
    `Novi could not read the answer DynamoDB gave${table === "" ? "" : ` for${table}`}. Check the endpoint.`,
  );
}
