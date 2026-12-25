import { type FormValue, NoviError } from "@novi/core";
import { describe, expect, vi } from "vitest";
import {
  type ConnectContext,
  type Connection,
  type DriverValue,
  type RunHandle,
  type RunOptions,
  sqlserverDriver,
} from "../../src/index.ts";
import { refusals, sqlserverContext, standInSettings } from "../engines/sqlserver.ts";
import { sharedCertificates } from "./certificates.ts";
import { NO_CERTIFICATE, type StandInOptions, startSqlServer } from "./sqlserver-standin.ts";
import type { TdsAnswer, TdsStandIn } from "./tds-standin.ts";

/** What the tests of SQL Server's driver share: a stand-in, a data source on it, and a run's options and end. */

/** The stand-ins' certificate; without `openssl` to make one, what needs a stand-in is skipped. */
export const certificates = await sharedCertificates();
/** Tests that need a stand-in. */
export function onStandIn(name: string, tests: () => void): void {
  const shown = certificates === null ? `${name} (${NO_CERTIFICATE})` : name;
  describe.skipIf(certificates === null)(shown, tests);
}

/** What was started in a test, the last first, for `closeOpened`. */
export const opened: (() => Promise<unknown>)[] = [];

/** Closes what a test started; each file has it done after each of its tests. */
export async function closeOpened(): Promise<void> {
  for (const close of opened.splice(0).reverse()) await close();
  vi.restoreAllMocks();
}

/** A data source on a stand-in's port. */
export async function sourceOn(
  port: number,
  settings: FormValue = {},
  context: ConnectContext = sqlserverContext(),
  driverOptions: Parameters<typeof sqlserverDriver>[0] = {},
): Promise<Connection> {
  const connection = await sqlserverDriver(driverOptions).connect(
    standInSettings(port, settings),
    context,
  );
  opened.push(() => connection.close());
  return connection;
}

/** A stand-in and a data source on it. */
export async function source(
  standInOptions: StandInOptions = {},
  settings: FormValue = {},
  context: ConnectContext = sqlserverContext(),
  driverOptions: Parameters<typeof sqlserverDriver>[0] = {},
): Promise<{ standIn: TdsStandIn; connection: Connection }> {
  const standIn = await startSqlServer({ refuses: refusals, ...standInOptions });
  opened.push(() => standIn.stop());
  return { standIn, connection: await sourceOn(standIn.port, settings, context, driverOptions) };
}

/** The id of the tests' runs. */
export const RUN_ID = "0193a000-0000-7000-8000-000000000001";

export const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
  runId: RUN_ID,
  signal: new AbortController().signal,
  timeoutMs: 20_000,
  ...extra,
});

export const sql = (text: string, params: (string | number | boolean | null)[] = []) => ({
  kind: "sql" as const,
  text,
  params,
  kinds: [],
});

/** One answer to every statement of a test's. */
export const always = (answer: TdsAnswer) => () => answer;

export async function rowsOf(handle: RunHandle): Promise<DriverValue[][]> {
  const rows: DriverValue[][] = [];
  for await (const batch of handle.batches) rows.push(...batch);
  return rows;
}

/** The error `work` fails with, which a person can read. */
export async function failure(work: Promise<unknown>): Promise<NoviError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(NoviError);
    return error as NoviError;
  }
  throw new Error("Expected the work to fail.");
}
