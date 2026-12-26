import { randomUUID } from "node:crypto";
import {
  type ConnectContextOptions,
  createConnectContext,
} from "../packages/connectors/src/context.ts";
import { readServiceAccount } from "../packages/connectors/src/drivers/bigquery/auth.ts";
import { API_HOST } from "../packages/connectors/src/drivers/bigquery/hosts.ts";
import {
  type JsonObject,
  listOf,
  objectOf,
  textOf,
} from "../packages/connectors/src/drivers/bigquery/json.ts";
import { type ApiRequest, pathOf, Rest } from "../packages/connectors/src/drivers/bigquery/rest.ts";
import {
  queryParameters,
  readFields,
  readRow,
} from "../packages/connectors/src/drivers/bigquery/types.ts";
import type { DriverValue, SqlParam } from "../packages/connectors/src/types.ts";
import type { ParamKind } from "../packages/core/src/index.ts";

/**
 * A BigQuery account for the tests that need the service itself: the one
 * way the drivers' and the compiler's tests run a statement the driver
 * refuses (one that makes a table), and the only place that makes or drops
 * a dataset. It signs in, sends, types values, and reads cells through the
 * driver's own code, so it goes to the hosts the driver goes to, follows no
 * redirect, and reads an answer as the driver does.
 *
 * A dataset is made under a name of the run's own and only where there is
 * none by it, and is dropped only by the account that made it. What a run
 * that was killed leaves behind empties itself in a day.
 */
export interface TestAccount {
  /** The key it signs in with, and where its statements run. */
  readonly key: string;
  readonly location: string;
  /** Runs one statement, whatever it does, allowed to bill a gigabyte at most. */
  run(
    text: string,
    params?: readonly SqlParam[],
    kinds?: readonly (ParamKind | undefined)[],
  ): Promise<{ names: string[]; rows: DriverValue[][] }>;
  /**
   * Makes the dataset `name`, which must not be there, and does `setUp` in
   * it; dropped again where that fails.
   */
  inDataset<T>(name: string, setUp: () => Promise<T>): Promise<T>;
  /** Drops the datasets it made, and closes its connections. */
  close(): Promise<void>;
}

export interface TestAccountOptions {
  /** The key's JSON text. */
  key: string;
  location: string;
  /** For the tests of this file alone: where a stand-in answers for every host. */
  standIn?: { port: number; lookup: ConnectContextOptions["lookup"] };
}

/** The most a statement of the tests' own may be billed for, in bytes. */
const MOST_BILLED = String(2 ** 30);

/** A dataset's name no other run has, on this machine or another. */
export const datasetName = (): string => `novi_test_${randomUUID().replaceAll("-", "")}`;

export function openAccount({ key, location, standIn }: TestAccountOptions): TestAccount {
  const account = readServiceAccount(key);
  const { project } = account;
  if (project === undefined) throw new Error("The test account's key does not say its project.");
  const rest = new Rest(
    { account, host: API_HOST, size: 4, port: standIn?.port ?? 443, plain: standIn !== undefined },
    createConnectContext({ lookup: standIn?.lookup }),
  );
  const made = new Set<string>();
  /** A request's answer; what fails on the way fails in the driver's words. */
  const ask = (request: ApiRequest): Promise<JsonObject> =>
    rest.json("statements", request).catch((error: unknown) => {
      throw rest.wayFailure(error) ?? error;
    });

  const run: TestAccount["run"] = async (text, params = [], kinds = []) => {
    const values = queryParameters(params, kinds);
    let answer: JsonObject = await ask({
      method: "POST",
      path: pathOf("projects", project, "queries"),
      // It makes tables, which the reading scope covers no part of.
      scope: "jobs",
      again: "unsent",
      body: {
        query: text,
        useLegacySql: false,
        location,
        maximumBytesBilled: MOST_BILLED,
        timeoutMs: 50_000,
        formatOptions: { useInt64Timestamp: true },
        connectionProperties: [{ key: "time_zone", value: "UTC" }],
        ...(values.length === 0 ? {} : { parameterMode: "NAMED", queryParameters: values }),
      },
    });
    const job = textOf(objectOf(answer.jobReference).jobId);
    const more = (query: Record<string, string>) => {
      if (job === undefined)
        throw new Error("BigQuery named no job for a statement of the tests'.");
      return ask({
        method: "GET",
        path: pathOf("projects", project, "queries", job),
        query: { location, "formatOptions.useInt64Timestamp": "true", ...query },
        scope: "read",
        again: "safe",
      });
    };
    while (answer.jobComplete !== true) answer = await more({ timeoutMs: "50000" });
    // A statement that makes something answers with no columns.
    const fields = answer.schema === undefined ? [] : readFields(answer.schema);
    const rows: DriverValue[][] = [];
    for (;;) {
      for (const row of listOf(answer.rows)) rows.push(readRow(JSON.stringify(row), fields));
      const pageToken = textOf(answer.pageToken);
      if (pageToken === undefined) break;
      answer = await more({ pageToken });
    }
    return { names: fields.map((field) => field.name), rows };
  };

  const drop = async (name: string) => {
    if (made.delete(name)) await run(`DROP SCHEMA \`${name}\` CASCADE`);
  };

  return {
    key,
    location,
    run,
    async inDataset(name, setUp) {
      // Fails where there is one: only what this statement made is ever dropped.
      await run(
        `CREATE SCHEMA \`${name}\` OPTIONS (default_table_expiration_days = 1, description = 'Made by a test run of Novi')`,
      );
      made.add(name);
      try {
        return await setUp();
      } catch (error) {
        await drop(name).catch(() => undefined);
        throw error;
      }
    },
    async close() {
      try {
        for (const name of [...made]) await drop(name);
      } finally {
        rest.close();
      }
    },
  };
}
