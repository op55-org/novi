import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The DynamoDB kind's requests do not depend on the server's AWS settings.
 * Each case runs the kind in a process of its own (`support/aws-requests.ts`)
 * twice: once with an empty environment and home, once with every setting
 * the AWS SDK reads from the environment or a profile set to something
 * else, a `credential_process` program, and profiles that name other
 * endpoints, regions, and credentials. The requests must be the same,
 * header for header and byte for byte, but for the time they were signed
 * at, the signature, and the SDK's id for each call.
 */

const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), "novi-aws-environment-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** What differs from one sending to the next whatever the environment: when, its signature, its id. */
const PER_SENDING = new Set(["x-amz-date", "authorization", "amz-sdk-invocation-id"]);

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

interface Outcome {
  sent: Sent[];
  sockets: string[];
  failed: string | null;
}

/** The server's own credentials, in its environment, for the cases that sign in as the server. */
const SERVER_KEYS = {
  AWS_ACCESS_KEY_ID: "AKIASERVER0000000001",
  AWS_SECRET_ACCESS_KEY: "server-secret",
  AWS_SESSION_TOKEN: "server-session-token",
};

/** A home with `~/.aws`, and an environment, set against the kind at every point the SDK reads. */
function hostile(folder: string): { env: Record<string, string>; ran: string } {
  const home = join(folder, "home");
  mkdirSync(join(home, ".aws"), { recursive: true });
  const ran = join(folder, "credential-process-ran");
  const script = join(folder, "credentials.sh");
  writeFileSync(
    script,
    `#!/bin/sh\necho "$1" >> '${ran}'\necho '{"Version":1,"AccessKeyId":"AKIAPROCESS000000001","SecretAccessKey":"process-secret","SessionToken":"process-token"}'\n`,
  );
  chmodSync(script, 0o755);
  const profile = (name: string) => `region = ap-south-1
endpoint_url = https://${name}-endpoint.example
credential_process = ${script} ${name}
role_arn = arn:aws:iam::999999999999:role/${name}
source_profile = ${name}
sdk_ua_app_id = ${name}-app
use_fips_endpoint = true
use_dualstack_endpoint = true
max_attempts = 7
retry_mode = adaptive
defaults_mode = auto
account_id_endpoint_mode = required
endpoint_discovery_enabled = true
auth_scheme_preference = sigv4a
sigv4a_signing_region_set = *
disable_clock_skew_correction = true
request_checksum_calculation = when_required
response_checksum_validation = when_required
disable_request_compression = false
request_min_compression_size_bytes = 0
ignore_configured_endpoint_urls = false
sts_regional_endpoints = legacy
services = hostile-services
`;
  const config = `[default]
${profile("default")}
[profile hostile]
${profile("hostile")}
[services hostile-services]
dynamodb =
  endpoint_url = https://services-dynamodb.example
sts =
  endpoint_url = https://services-sts.example
`;
  const credentials = `[default]
aws_access_key_id = AKIAFILE000000000001
aws_secret_access_key = file-secret
[hostile]
aws_access_key_id = AKIAFILE000000000002
aws_secret_access_key = file-secret
aws_session_token = file-token
`;
  writeFileSync(join(home, ".aws", "config"), config);
  writeFileSync(join(home, ".aws", "credentials"), credentials);
  writeFileSync(join(folder, "config"), config);
  writeFileSync(join(folder, "credentials"), credentials);
  writeFileSync(join(folder, "web-identity-token"), "a-web-identity-token");
  return {
    ran,
    env: {
      HOME: home,
      AWS_PROFILE: "hostile",
      AWS_DEFAULT_PROFILE: "hostile",
      AWS_CONFIG_FILE: join(folder, "config"),
      AWS_SHARED_CREDENTIALS_FILE: join(folder, "credentials"),
      AWS_REGION: "us-gov-west-1",
      AWS_DEFAULT_REGION: "us-gov-east-1",
      AWS_ENDPOINT_URL: "https://env-endpoint.example",
      AWS_ENDPOINT_URL_DYNAMODB: "https://env-dynamodb.example",
      AWS_ENDPOINT_URL_STS: "https://env-sts.example",
      AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "false",
      AWS_USE_FIPS_ENDPOINT: "true",
      AWS_USE_DUALSTACK_ENDPOINT: "true",
      AWS_DEFAULTS_MODE: "auto",
      AWS_MAX_ATTEMPTS: "9",
      AWS_RETRY_MODE: "adaptive",
      AWS_SDK_UA_APP_ID: "hostile-env-app",
      AWS_ENABLE_ENDPOINT_DISCOVERY: "true",
      AWS_ENDPOINT_DISCOVERY_ENABLED: "true",
      AWS_ACCOUNT_ID_ENDPOINT_MODE: "required",
      AWS_AUTH_SCHEME_PREFERENCE: "sigv4a",
      AWS_SIGV4A_SIGNING_REGION_SET: "*",
      AWS_DISABLE_CLOCK_SKEW_CORRECTION: "true",
      AWS_REQUEST_CHECKSUM_CALCULATION: "WHEN_REQUIRED",
      AWS_RESPONSE_CHECKSUM_VALIDATION: "WHEN_REQUIRED",
      AWS_DISABLE_REQUEST_COMPRESSION: "false",
      AWS_REQUEST_MIN_COMPRESSION_SIZE_BYTES: "0",
      AWS_STS_REGIONAL_ENDPOINTS: "legacy",
      AWS_EXECUTION_ENV: "AWS_Lambda_hostile",
      AWS_LAMBDA_FUNCTION_NAME: "hostile-function",
      _X_AMZN_TRACE_ID: "Root=1-00000000-hostile",
      AWS_EC2_METADATA_SERVICE_ENDPOINT: "http://127.0.0.1:1",
      AWS_CA_BUNDLE: join(folder, "no-such-ca.pem"),
      AWS_WEB_IDENTITY_TOKEN_FILE: join(folder, "web-identity-token"),
      AWS_ROLE_ARN: "arn:aws:iam::999999999999:role/web",
      AWS_ROLE_SESSION_NAME: "hostile-session",
      HTTPS_PROXY: "http://127.0.0.1:9",
      HTTP_PROXY: "http://127.0.0.1:9",
    },
  };
}

/** Runs the kind in a process of its own with `env` and nothing else of this one's. */
async function requests(how: string, env: Record<string, string>): Promise<Outcome> {
  const folder = mkdtempSync(join(root, `${how}-`));
  const { stdout } = await run(
    process.execPath,
    [join(import.meta.dirname, "support", "aws-requests.ts"), how, folder],
    {
      cwd: join(import.meta.dirname, ".."),
      env: { PATH: process.env.PATH ?? "", HOME: folder, ...env },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return JSON.parse(stdout) as Outcome;
}

/** A request less what differs between any two sendings. */
function steady(request: Sent): Sent {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (!PER_SENDING.has(name)) headers[name] = value;
  }
  return { ...request, headers };
}

/** The credential a request was signed with: its key's id, and the region and service of its scope. */
const signedWith = (request: Sent) =>
  /Credential=([^,]+)/.exec(request.headers.authorization ?? "")?.[1]?.replace(/\/\d{8}\//, "/…/");

describe("The DynamoDB kind's requests", { timeout: 120_000 }, () => {
  it.each([
    ["keys", "an access key", {}],
    ["server", "the server's own credentials", SERVER_KEYS],
    ["server-role", "a role assumed with the server's own credentials", SERVER_KEYS],
  ] as const)(
    "signed with %s (%s) are the same whatever AWS settings the server has",
    async (how, _, own) => {
      const folder = mkdtempSync(join(root, "hostile-"));
      const set = hostile(folder);
      const clean = await requests(how, own);
      const against = await requests(how, { ...set.env, ...own });

      expect(clean.failed).toBeNull();
      expect(against.failed).toBeNull();
      expect(against.sockets).toEqual([]);
      expect(existsSync(set.ran)).toBe(false);
      expect(clean.sent.length).toBeGreaterThan(0);
      expect(against.sent.map(steady)).toEqual(clean.sent.map(steady));
      expect(against.sent.map(signedWith)).toEqual(clean.sent.map(signedWith));
      for (const request of against.sent) {
        expect(request.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=/);
      }
      const hosts = new Set(against.sent.map((request) => new URL(request.url).host));
      expect([...hosts].sort()).toEqual(
        how === "server-role"
          ? ["dynamodb.eu-west-1.amazonaws.com", "sts.eu-west-1.amazonaws.com"]
          : ["dynamodb.eu-west-1.amazonaws.com"],
      );
    },
  );

  it("signed with the server's own credentials use no profile, and run no program a profile names", async () => {
    const set = hostile(mkdtempSync(join(root, "hostile-")));
    const { AWS_WEB_IDENTITY_TOKEN_FILE: _, AWS_ROLE_ARN: __, ...env } = set.env;
    // The profile in use has keys in the credentials file, a role, and a `credential_process`.
    const outcome = await requests("server", { ...env, AWS_EC2_METADATA_DISABLED: "true" });

    expect(outcome.failed).toMatch(/^Novi's server found no AWS credentials of its own/);
    expect(outcome.sent).toEqual([]);
    expect(outcome.sockets).toEqual([]);
    expect(existsSync(set.ran)).toBe(false);
  });

  it("say what failed when the server's own credentials are found and cannot be had", async () => {
    const folder = mkdtempSync(join(root, "web-identity-"));
    writeFileSync(join(folder, "token"), "a-web-identity-token");
    const outcome = await requests("server", {
      AWS_WEB_IDENTITY_TOKEN_FILE: join(folder, "token"),
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/web",
      AWS_REGION: "eu-west-1",
      // The SDK's own STS client exchanges the token, outside the shared fetch: refused here.
      AWS_ENDPOINT_URL_STS: "http://127.0.0.1:9",
    });

    expect(outcome.failed).toMatch(
      /^Novi's server could not get its AWS credentials from its web identity token \(.+\)\. Check the server's role, or sign in with an access key\.$/,
    );
    expect(outcome.sockets).toHaveLength(1);
    expect(outcome.sent).toEqual([]);
  });
});
