import { createHash, createHmac } from "node:crypto";

/**
 * AWS Signature Version 4, for the drivers of AWS services that are spoken
 * to without the AWS SDK. It follows "Create a signed AWS API request" of
 * the IAM User Guide: every header it is given is signed, the time of
 * signing with them, and the body by its hash.
 *
 * What is signed is what is sent: `signRequest` writes the path and query
 * itself, and gives both back with the headers. A path is encoded once to be
 * sent and once more to be signed, as AWS's own signers do for every service
 * but S3 (`uriEscapePath` of `@smithy/signature-v4`), so a name with a slash
 * in it is `%2F` on its way and `%252F` in what is signed.
 */

/** An AWS account's key, long-lived or of a session. */
export interface AwsKeys {
  accessKeyId: string;
  secretAccessKey: string;
  /** What AWS gave with the key of a session. */
  sessionToken?: string | undefined;
}

/** A request to sign. */
export interface AwsRequest {
  method: string;
  /** The host the request goes to, with its port where that is not the scheme's own: its `Host` header. */
  host: string;
  /** The parts of the path, as they are: each is encoded whole, a slash in it included. */
  path: readonly string[];
  query?: Readonly<Record<string, string>> | undefined;
  /** Headers to send and sign besides the host, the time, and the session's token. */
  headers?: Readonly<Record<string, string>> | undefined;
  body?: Buffer | undefined;
  region: string;
  /** The service's name in a signature (`athena`). */
  service: string;
  /** The time of signing (epoch milliseconds), which AWS takes within five minutes of its own. */
  now: number;
}

const ALGORITHM = "AWS4-HMAC-SHA256";
const NO_BODY = Buffer.alloc(0);

const hashOf = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const keyed = (key: Buffer | string, text: string): Buffer =>
  createHmac("sha256", key).update(text, "utf8").digest();

/** Text as AWS encodes it in a path or a query: all but letters, digits, `-`, `.`, `_`, and `~`. */
export const awsEncoded = (text: string): string =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const byName = ([one]: readonly [string, string], [other]: readonly [string, string]): number =>
  one < other ? -1 : one > other ? 1 : 0;

/** Signs a request with `keys`: the path with its query, and every header to send. */
export function signRequest(
  request: AwsRequest,
  keys: AwsKeys,
): { path: string; headers: Record<string, string> } {
  const { region, service, body = NO_BODY } = request;
  // 20261224T201530Z: the time to the second, without its marks.
  const time = `${new Date(request.now).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
  const scope = `${time.slice(0, 8)}/${region}/${service}/aws4_request`;

  const path = `/${request.path.map(awsEncoded).join("/")}`;
  const query = Object.entries(request.query ?? {})
    .map(([name, value]) => [awsEncoded(name), awsEncoded(value)] as const)
    .sort(byName)
    .map(([name, value]) => `${name}=${value}`)
    .join("&");

  const headers: Record<string, string> = {
    host: request.host,
    "x-amz-date": time,
    ...(keys.sessionToken === undefined ? {} : { "x-amz-security-token": keys.sessionToken }),
  };
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    headers[name.toLowerCase()] = value.trim().replace(/ +/g, " ");
  }
  const signed = Object.entries(headers).sort(byName);
  const names = signed.map(([name]) => name).join(";");

  const canonical = [
    request.method,
    path.split("/").map(awsEncoded).join("/"),
    query,
    ...signed.map(([name, value]) => `${name}:${value}`),
    "",
    names,
    hashOf(body),
  ].join("\n");
  const toSign = [ALGORITHM, time, scope, hashOf(canonical)].join("\n");
  const key = [region, service, "aws4_request"].reduce<Buffer>(
    (held, part) => keyed(held, part),
    keyed(`AWS4${keys.secretAccessKey}`, time.slice(0, 8)),
  );
  const signature = keyed(key, toSign).toString("hex");
  return {
    path: query === "" ? path : `${path}?${query}`,
    headers: {
      ...headers,
      authorization: `${ALGORITHM} Credential=${keys.accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}`,
    },
  };
}
