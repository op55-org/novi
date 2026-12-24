import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ParamKind, SqlParam } from "../../src/index.ts";

/**
 * A BigQuery project for the compiler's tests: the one whose service
 * account's key `NOVI_TEST_BIGQUERY_KEY` names (a path to its JSON file).
 * The account needs to create datasets and run jobs there (BigQuery User
 * and BigQuery Data Editor). Statements run through the REST API as the
 * driver runs them, each allowed to bill a gigabyte at most.
 */

const API = "https://bigquery.googleapis.com/bigquery/v2";
const MOST_BILLED = String(2 ** 30);

interface Key {
  client_email: string;
  private_key: string;
  private_key_id: string;
  project_id: string;
  token_uri: string;
}

interface Field {
  name: string;
  type: string;
  mode?: string;
}

interface Answer {
  jobComplete?: boolean;
  jobReference?: { jobId: string; location?: string };
  schema?: { fields?: Field[] };
  rows?: { f: { v: unknown }[] }[];
  pageToken?: string;
}

/** A failure the service reports, with its reason, as the dialect's `mapError` reads one. */
export class BigQueryError extends Error {
  readonly reason: string;
  constructor(message: string, reason: string) {
    super(message);
    this.reason = reason;
  }
}

/** The GoogleSQL type a bound value of `kind` is sent as. */
function typeOf(kind: ParamKind | undefined, value: SqlParam): string {
  switch (kind) {
    case "integer":
      return "INT64";
    case "number":
      return "FLOAT64";
    case "exact": {
      const [whole = "", places = ""] = String(value).replace(/^[-+]/, "").split(".");
      if (places === "" && whole.length <= 18) return "INT64";
      return whole.length <= 29 && places.length <= 9 ? "NUMERIC" : "BIGNUMERIC";
    }
    case "boolean":
      return "BOOL";
    case "date":
      return "DATE";
    case "local":
      return "DATETIME";
    case "instant":
      return "TIMESTAMP";
    default:
      return "STRING";
  }
}

/** A cell as the driver hands it over: numbers and times as text, an instant as its milliseconds. */
function cell(value: unknown, field: Field): unknown {
  if (value === null || value === undefined) return null;
  if (field.mode === "REPEATED") return value;
  switch (field.type) {
    case "TIMESTAMP":
      return Number(BigInt(String(value)) / 1000n);
    case "FLOAT":
    case "FLOAT64":
      return Number(String(value).replace(/^(-?)inf(?:inity)?$/i, "$1Infinity"));
    case "BOOLEAN":
    case "BOOL":
      return value === "true";
    default:
      return value;
  }
}

/** Runs statements in the account's own project. */
export interface Account {
  run(
    text: string,
    params?: readonly SqlParam[],
    kinds?: readonly ParamKind[],
  ): Promise<{ names: string[]; rows: unknown[][] }>;
}

/** The account the environment names, or null where it names none. */
export async function openAccount(): Promise<Account | null> {
  const path = process.env.NOVI_TEST_BIGQUERY_KEY;
  if (path === undefined || path === "") return null;
  const key = JSON.parse(await readFile(path, "utf8")) as Key;
  const location = process.env.NOVI_TEST_BIGQUERY_LOCATION || "US";
  let token = { value: "", until: 0 };

  const authorize = async (): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    if (token.until > now + 60) return token.value;
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signed = `${part({ alg: "RS256", typ: "JWT", kid: key.private_key_id })}.${part({
      iss: key.client_email,
      scope: "https://www.googleapis.com/auth/bigquery",
      aud: key.token_uri,
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = createSign("RSA-SHA256").update(signed).sign(key.private_key, "base64url");
    const response = await fetch(key.token_uri, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${signed}.${signature}`,
      }),
    });
    if (!response.ok) throw new Error(`Google refused the test account's key: ${response.status}.`);
    const granted = (await response.json()) as { access_token: string; expires_in: number };
    token = { value: granted.access_token, until: now + granted.expires_in };
    return token.value;
  };

  const ask = async (address: string, body?: unknown): Promise<Answer> => {
    const response = await fetch(
      `${API}/projects/${encodeURIComponent(key.project_id)}${address}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${await authorize()}`,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    const answer = (await response.json()) as Answer & {
      error?: { message: string; errors?: { reason?: string }[] };
    };
    if (answer.error !== undefined) {
      throw new BigQueryError(answer.error.message, answer.error.errors?.[0]?.reason ?? "");
    }
    return answer;
  };

  return {
    async run(text, params = [], kinds = []) {
      let answer = await ask("/queries", {
        query: text,
        useLegacySql: false,
        location,
        maximumBytesBilled: MOST_BILLED,
        timeoutMs: 60_000,
        formatOptions: { useInt64Timestamp: true },
        connectionProperties: [{ key: "time_zone", value: "UTC" }],
        ...(params.length === 0
          ? {}
          : {
              parameterMode: "NAMED",
              queryParameters: params.map((value, index) => ({
                name: `p${index + 1}`,
                parameterType: { type: typeOf(kinds[index], value) },
                parameterValue: { value: value === null ? null : String(value) },
              })),
            }),
      });
      const job = answer.jobReference;
      const more = (query: Record<string, string>) =>
        ask(
          `/queries/${encodeURIComponent(job?.jobId ?? "")}?${new URLSearchParams({
            location: job?.location ?? location,
            "formatOptions.useInt64Timestamp": "true",
            ...query,
          })}`,
        );
      while (answer.jobComplete !== true) answer = await more({ timeoutMs: "60000" });
      const fields = answer.schema?.fields ?? [];
      const rows: unknown[][] = [];
      for (;;) {
        for (const row of answer.rows ?? []) {
          rows.push(fields.map((field, index) => cell(row.f[index]?.v, field)));
        }
        if (answer.pageToken === undefined) break;
        answer = await more({ pageToken: answer.pageToken });
      }
      return { names: fields.map((field) => field.name), rows };
    },
  };
}
