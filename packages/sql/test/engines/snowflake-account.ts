import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SqlParam } from "../../src/index.ts";

/**
 * A Snowflake account for the tests, through its SQL API
 * (docs.snowflake.com/en/developer-guide/sql-api), as an address names it:
 *
 * `snowflake://USER@ACCOUNT/DATABASE?warehouse=WAREHOUSE&role=ROLE&key=/path/to/key.p8`
 *
 * The role makes and drops schemas and tables in the database. The key is
 * read from a file on the machine the tests run on, unencrypted.
 */
export interface Account {
  /** Runs one statement and gives its columns' names and types, and every row as the API writes it. */
  run(
    text: string,
    params: readonly SqlParam[],
  ): Promise<{ names: string[]; types: { type: string; scale: number }[]; rows: Cell[][] }>;
}

type Cell = string | null;

interface Answer {
  message?: string;
  statementHandle?: string;
  resultSetMetaData?: {
    rowType: { name: string; type: string; scale?: number | null }[];
    partitionInfo?: unknown[];
  };
  data?: Cell[][];
}

const pause = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/*
 * What the driver does with a statement (`packages/connectors`, which this
 * package may not import), so that what runs here is what Novi would send:
 * who signs in and where, how values are bound, how times are asked for and
 * read. The tests of both hold the same cases.
 */

/** The host that answers for an account, and whom a token is for. */
export const signInOf = (account: string, user: string): { host: string; subject: string } => ({
  host: `${account.toLowerCase().replaceAll("_", "-")}.snowflakecomputing.com`,
  // A locator's region is no part of the account's name.
  subject: `${account.replace(/\..*$/, "")}.${user}`.toUpperCase(),
});

/** How the API is told what a value is: a number past the digits of an exact one is a double. */
export function binding(value: SqlParam): { type: string; value: string | null } {
  if (typeof value === "boolean") return { type: "BOOLEAN", value: String(value) };
  if (typeof value === "number") {
    return { type: Number.isSafeInteger(value) ? "FIXED" : "REAL", value: String(value) };
  }
  return { type: "TEXT", value };
}

/** How times are asked for with every statement. */
const TIME_FORMATS = {
  date_output_format: "UUUU-MM-DD",
  timestamp_ntz_output_format: "UUUU-MM-DD HH24:MI:SS.FF9",
  timestamp_ltz_output_format: "UUUU-MM-DD HH24:MI:SS.FF9 TZH:TZM",
  timestamp_tz_output_format: "UUUU-MM-DD HH24:MI:SS.FF9 TZH:TZM",
};

/** A value of the API as the suites compare it: an instant in milliseconds, a reading and a day as ISO text. */
export function readCell(cell: string | null, type: string): unknown {
  if (cell === null || !/^(?:DATE|TIMESTAMP_)/.test(type)) return cell;
  const written = /^(\d{4}-\d\d-\d\d)(?: (\d\d:\d\d:\d\d\.\d{3})\d{6}(?: ([+-]\d\d:\d\d))?)?$/;
  const [, day, clock, offset] = written.exec(cell) ?? [];
  if (day !== undefined && type === "DATE" && clock === undefined) return day;
  if (clock !== undefined && type === "TIMESTAMP_NTZ" && offset === undefined) {
    return `${day}T${clock}`;
  }
  if (offset !== undefined && type !== "TIMESTAMP_NTZ" && type !== "DATE") {
    return Date.parse(`${day}T${clock}${offset}`);
  }
  throw new Error(`Snowflake wrote a ${type} in another form than it was asked for: ${cell}`);
}

/** The account `address` names, its statements run with `parameters`. */
export function snowflakeAccount(
  address: string,
  parameters: Readonly<Record<string, string | number | boolean>>,
): Account {
  const at = new URL(address);
  const account = at.hostname;
  const keyFile = at.searchParams.get("key");
  if (keyFile === null) throw new Error("NOVI_TEST_SNOWFLAKE_URL names no key file (`key=`).");
  const key = createPrivateKey(readFileSync(keyFile));
  const fingerprint = createHash("sha256")
    .update(createPublicKey(key).export({ type: "spki", format: "der" }))
    .digest("base64");
  const { host, subject } = signInOf(account, decodeURIComponent(at.username));
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = () => {
    const now = Math.floor(Date.now() / 1000);
    const body = `${part({ alg: "RS256", typ: "JWT" })}.${part({
      iss: `${subject}.SHA256:${fingerprint}`,
      sub: subject,
      iat: now,
      exp: now + 600,
    })}`;
    return `${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
  };
  const send = async (
    path: string,
    body?: unknown,
  ): Promise<{ status: number; answer: Answer }> => {
    const response = await fetch(`https://${host}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token()}`,
        "X-Snowflake-Authorization-Token-Type": "KEYPAIR_JWT",
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "novi-tests",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, answer: (await response.json()) as Answer };
  };
  const named = (name: string) => at.searchParams.get(name) ?? undefined;
  return {
    async run(text, params) {
      const bindings = Object.fromEntries(
        params.map((value, index) => [String(index + 1), binding(value)]),
      );
      let { status, answer } = await send("/api/v2/statements", {
        statement: text,
        timeout: 600,
        database: decodeURIComponent(at.pathname.slice(1)),
        warehouse: named("warehouse"),
        role: named("role"),
        bindings,
        parameters: { ...parameters, ...TIME_FORMATS },
      });
      while (status === 202 || status === 429) {
        await pause(200);
        ({ status, answer } = await send(`/api/v2/statements/${answer.statementHandle}`));
      }
      if (status !== 200) throw new Error(answer.message ?? `The SQL API answered ${status}.`);
      const columns = answer.resultSetMetaData?.rowType ?? [];
      const rows = [...(answer.data ?? [])];
      const parts = answer.resultSetMetaData?.partitionInfo?.length ?? 1;
      for (let index = 1; index < parts; index++) {
        const next = await send(`/api/v2/statements/${answer.statementHandle}?partition=${index}`);
        if (next.status !== 200) throw new Error(next.answer.message ?? "A partition was lost.");
        rows.push(...(next.answer.data ?? []));
      }
      return {
        names: columns.map((column) => column.name),
        types: columns.map((column) => ({
          type: column.type.toUpperCase(),
          scale: column.scale ?? 0,
        })),
        rows,
      };
    },
  };
}
