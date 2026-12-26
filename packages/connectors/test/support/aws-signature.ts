import { createHash, createHmac } from "node:crypto";
import type { IncomingMessage } from "node:http";

/** Who may sign requests to a stand-in for an AWS service, and as what. */
export interface AwsAudience {
  region: string;
  service: string;
  /** The secret access key of an access key ID, with a session's token; undefined for a key AWS does not know. */
  keyOf(accessKeyId: string): { secret: string; token?: string | undefined } | undefined;
}

/** Text as AWS encodes it in a path or a query. */
const encoded = (text: string): string =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * Checks a request's Signature Version 4 as AWS does, written apart from
 * the signer it holds: the key that signed it, or the error type that
 * refuses it.
 */
export function signerOf(
  request: IncomingMessage,
  body: string,
  { region, service, keyOf }: AwsAudience,
): { signer: string } | { refused: string } {
  const found =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/.exec(
      String(request.headers.authorization ?? ""),
    );
  if (!found) return { refused: "MissingAuthenticationTokenException" };
  const [, keyId = "", date = "", signedRegion, signedService, signedHeaders = "", signature] =
    found;
  const key = keyOf(keyId);
  if (key === undefined) return { refused: "UnrecognizedClientException" };
  if (key.token !== undefined && request.headers["x-amz-security-token"] !== key.token) {
    return { refused: "UnrecognizedClientException" };
  }
  if (signedRegion !== region || signedService !== service) {
    return { refused: "InvalidSignatureException" };
  }
  const url = new URL(request.url ?? "/", "http://x");
  const query = [...url.searchParams.entries()]
    .map(([name, value]) => `${encoded(name)}=${encoded(value)}`)
    .sort()
    .join("&");
  const headers = signedHeaders
    .split(";")
    .map((name) => {
      const value = request.headers[name];
      const text = Array.isArray(value) ? value.join(",") : String(value ?? "");
      return `${name}:${text.trim().replace(/\s+/g, " ")}\n`;
    })
    .join("");
  const payload =
    String(request.headers["x-amz-content-sha256"] ?? "") ||
    createHash("sha256").update(body, "utf8").digest("hex");
  // The path as it was sent, encoded once more, as every service but S3 signs it.
  const path = url.pathname.split("/").map(encoded).join("/");
  const canonical = [request.method, path, query, headers, signedHeaders, payload].join("\n");
  const toSign = [
    "AWS4-HMAC-SHA256",
    String(request.headers["x-amz-date"] ?? ""),
    `${date}/${region}/${service}/aws4_request`,
    createHash("sha256").update(canonical, "utf8").digest("hex"),
  ].join("\n");
  const hmac = (secret: Buffer | string, text: string) =>
    createHmac("sha256", secret).update(text, "utf8").digest();
  const signing = hmac(
    hmac(hmac(hmac(`AWS4${key.secret}`, date), region), service),
    "aws4_request",
  );
  return hmac(signing, toSign).toString("hex") === signature
    ? { signer: keyId }
    : { refused: "InvalidSignatureException" };
}
