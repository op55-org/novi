// A Databricks SQL warehouse for the tests that run on one (`packages/sql`,
// `packages/connectors`): the one NOVI_TEST_DATABRICKS_URL names
// (docs/running.md, "Databricks"), in a schema made for the tests that ask.
//
// It is somebody's workspace. So a schema has a name nobody else's can have,
// is made without dropping anything first, and is dropped by whoever made it
// and by nobody else: where it could not be made, nothing is dropped. Every
// request is encrypted, goes to the address given and to no other, and ends.
import { randomBytes } from "node:crypto";
import https from "node:https";
import type { LookupFunction } from "node:net";

/** The warehouse an address names. */
export interface TestWarehouse {
  host: string;
  port: number;
  token: string;
  /** The warehouse's id. */
  id: string;
  /** The catalog the schemas are made in. */
  catalog: string;
}

/**
 * Reads `https://token:<token>@<workspace>/<warehouse id>?catalog=<catalog>`.
 * What is wrong with one is said without repeating it: it holds a token.
 */
export function readTestWarehouse(address: string): TestWarehouse {
  const wrong = (what: string) =>
    new Error(
      `NOVI_TEST_DATABRICKS_URL ${what}. Write it as https://token:<token>@<workspace>/<warehouse id>?catalog=<catalog>.`,
    );
  if (!URL.canParse(address)) throw wrong("is not an address");
  const url = new URL(address);
  if (url.protocol !== "https:") throw wrong("must begin with https://: it carries a token");
  const token = decodeURIComponent(url.password);
  if (!/^[\x21-\x7e]+$/.test(token)) throw wrong("has no token");
  const id = url.pathname.replace(/^\//, "");
  if (!/^[\w-]{1,128}$/.test(id)) throw wrong("names no warehouse");
  const catalog = url.searchParams.get("catalog") ?? "main";
  if (catalog === "") throw wrong("names no catalog");
  return {
    host: url.hostname,
    port: url.port === "" ? 443 : Number(url.port),
    token,
    id,
    catalog,
  };
}

/** A name for a schema no other run has, on this machine or another. */
export const testSchemaName = (): string => `novi_test_${randomBytes(8).toString("hex")}`;

/** A name as Databricks quotes one ("Identifiers"). */
export const quoteName = (name: string): string => `\`${name.replaceAll("`", "``")}\``;

/** A value bound to a statement's `:name`. */
export interface TestParameter {
  name: string;
  type: string;
  value?: string;
}

/** What a statement gave: its columns, and its rows as the API writes them. */
export interface TestAnswer {
  columns: { name: string; type: string }[];
  rows: (string | null)[][];
}

/** A schema of the caller's own on the warehouse. */
export interface TestSchema {
  /** Its name with its catalog's, as Novi has it (`main.novi_test_…`). */
  name: string;
  /** The same as SQL writes it, each part quoted. */
  quoted: string;
  /** Runs one statement to its end; rejects with what Databricks says where it fails (`sqlState`), without the token. */
  run(text: string, parameters?: readonly TestParameter[]): Promise<TestAnswer>;
  /** Drops the schema and all it holds, once. */
  drop(): Promise<void>;
}

export interface TestSchemaOptions {
  /** Its name; one of its own when absent. */
  schema?: string;
  /** Fills it. Where this fails, the schema is dropped before the failure is passed on. */
  prepare?: (schema: TestSchema) => Promise<void>;
  /** An authority to trust in place of the usual ones, and how names are looked up: for a stand-in. */
  ca?: string;
  lookup?: LookupFunction;
  /** How long one request may take, to the last byte of its answer; a minute and a half when absent. */
  requestMs?: number;
}

const STATEMENTS = "/api/2.0/sql/statements";
/** The longest one request may take: the API holds a statement's for up to 50 seconds. */
const REQUEST_MS = 90_000;
/** The longest one statement may take, a stopped warehouse's start included. */
const STATEMENT_MS = 15 * 60_000;
/** The most of one answer that is read: the API gives 25 MiB of rows at most, and names around them. */
const ANSWER_BYTES = 64 * 1024 * 1024;

interface Status {
  statement_id?: string;
  status?: { state?: string; error?: { message?: string }; sql_state?: string };
  manifest?: {
    total_chunk_count?: number;
    total_row_count?: number;
    schema?: { columns?: { name: string; type_name: string }[] };
  };
  result?: Chunk;
}

interface Chunk {
  chunk_index?: number;
  data_array?: (string | null)[][];
}

/** The most of a reply's text that a failure repeats. */
const SAID_CHARACTERS = 2000;

/**
 * What a failure repeats of a reply, or of an error that may hold one: its
 * text, without the token however its letters are written. No failure keeps
 * the reply, or that error, itself.
 */
function sayable(text: string, token: string): string {
  const literal = token.replace(/[^A-Za-z0-9]/g, "\\$&");
  return text.replace(new RegExp(literal, "gi"), "[hidden]").slice(0, SAID_CHARACTERS);
}

/** Makes a schema on the warehouse `address` names. */
export async function openTestSchema(
  address: string,
  options: TestSchemaOptions = {},
): Promise<TestSchema> {
  const warehouse = readTestWarehouse(address);
  const schema = options.schema ?? testSchemaName();
  const run = client(warehouse, options);
  const quoted = `${quoteName(warehouse.catalog)}.${quoteName(schema)}`;
  try {
    await run(
      `CREATE SCHEMA ${quoted} COMMENT 'Made by a run of the tests of Novi, which drops it'`,
    );
  } catch (error) {
    // Not this run's to drop: it may have been there. Only a lost answer leaves one of its own.
    throw new Error(
      `The schema ${quoted} was not made, so nothing was dropped. If the answer was lost, look for it and drop it by hand.`,
      { cause: error },
    );
  }
  let dropped: Promise<void> | undefined;
  const own: TestSchema = {
    name: `${warehouse.catalog}.${schema}`,
    quoted,
    run,
    drop: () => {
      dropped ??= run(`DROP SCHEMA ${quoted} CASCADE`).then(() => undefined);
      return dropped;
    },
  };
  try {
    await options.prepare?.(own);
  } catch (error) {
    await own.drop().catch((failure: unknown) => {
      throw new AggregateError(
        [error, failure],
        `The schema ${quoted} could neither be filled nor dropped: drop it by hand.`,
      );
    });
    throw error;
  }
  return own;
}

/** Runs statements through the Statement Execution API, their rows in its answers. */
function client(warehouse: TestWarehouse, options: TestSchemaOptions): TestSchema["run"] {
  const { host, port, token, id: warehouseId } = warehouse;
  const ask = (path: string, body?: object): Promise<unknown> =>
    new Promise((resolve, fail) => {
      const reject = (error: Error) => fail(new Error(sayable(error.message, token)));
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
      const request = https.request({
        host,
        port,
        path: `${STATEMENTS}${path}`,
        method: payload === undefined ? "GET" : "POST",
        ...(options.ca === undefined ? {} : { ca: options.ca }),
        ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(payload === undefined
            ? {}
            : { "Content-Type": "application/json", "Content-Length": payload.length }),
        },
      });
      const limit = options.requestMs ?? REQUEST_MS;
      const timer = setTimeout(
        () => request.destroy(new Error(`Databricks did not answer within ${limit} ms.`)),
        limit,
      );
      request.on("close", () => clearTimeout(timer));
      request.on("error", reject);
      request.on("response", (response) => {
        response.on("error", reject);
        // A redirect too: a request with a token goes to the address given and to no other.
        if (response.statusCode !== 200) {
          request.destroy(new Error(`Databricks answered ${response.statusCode}.`));
          return;
        }
        const pieces: Buffer[] = [];
        let held = 0;
        response.on("data", (piece: Buffer) => {
          held += piece.length;
          if (held > ANSWER_BYTES) request.destroy(new Error("Databricks answered with too much."));
          else pieces.push(piece);
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(pieces).toString("utf8")));
          } catch {
            reject(new Error("Databricks answered with what is not JSON."));
          }
        });
      });
      request.end(payload);
    });

  return async (text, parameters = []) => {
    const until = Date.now() + STATEMENT_MS;
    let answer = (await ask("", {
      statement: text,
      warehouse_id: warehouseId,
      disposition: "INLINE",
      format: "JSON_ARRAY",
      wait_timeout: "50s",
      ...(parameters.length === 0 ? {} : { parameters }),
    })) as Status;
    const id = answer.statement_id ?? "";
    if (!/^[\w-]{1,128}$/.test(id)) throw new Error("Databricks named no statement.");
    while (answer.status?.state === "PENDING" || answer.status?.state === "RUNNING") {
      if (Date.now() > until) {
        await ask(`/${id}/cancel`, {});
        throw new Error(`A statement of the tests did not end within ${STATEMENT_MS} ms.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      answer = (await ask(`/${id}`)) as Status;
      if (answer.statement_id !== id) throw new Error("Databricks answered for another statement.");
    }
    if (answer.status?.state !== "SUCCEEDED") {
      const { error, sql_state, state } = answer.status ?? {};
      const failure = new Error(sayable(String(error?.message ?? state), token));
      // Five letters and digits, which a token may be, or hold.
      const sqlState = /^[0-9A-Z]{5}$/.exec(sayable(String(sql_state), token))?.[0];
      throw Object.assign(failure, { sqlState });
    }
    const rows = [...(answer.result?.data_array ?? [])];
    for (let chunk = 1; chunk < (answer.manifest?.total_chunk_count ?? 1); chunk++) {
      const next = (await ask(`/${id}/result/chunks/${chunk}`)) as Chunk;
      if (next.chunk_index !== chunk) throw new Error("Databricks answered with another part.");
      rows.push(...(next.data_array ?? []));
    }
    if (rows.length !== (answer.manifest?.total_row_count ?? 0)) {
      throw new Error("Databricks did not answer with every row.");
    }
    return {
      columns: (answer.manifest?.schema?.columns ?? []).map(({ name, type_name }) => ({
        name,
        type: type_name,
      })),
      rows,
    };
  };
}
