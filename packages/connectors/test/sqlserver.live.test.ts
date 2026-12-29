import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Connection, runLabel, type StopOutcome } from "../src/index.ts";
import { numbers, SLOW, startServer } from "./engines/sqlserver.ts";
import type { Engine } from "./support/conformance.ts";
import { runIds, TEST_RUN } from "./support/run-id.ts";
import { readAddress, SqlServerAdmin } from "./support/sqlserver-admin.ts";

/**
 * How a statement ends on a SQL Server, the one `NOVI_TEST_SQLSERVER_URL`
 * names, beyond what the conformance suite sees there: stopped while it
 * sorts and while it waits for a lock, and when Novi's server was killed.
 */

const address = process.env.NOVI_TEST_SQLSERVER_URL ?? "";

describe.skipIf(address === "")("a statement on SQL Server", () => {
  const nextRun = runIds();
  let engine: Engine;
  let connection: Connection;
  let admin: SqlServerAdmin;
  beforeAll(async () => {
    engine = await startServer(address);
    connection = await engine.driver.connect(engine.config, engine.context);
    admin = new SqlServerAdmin(readAddress(address));
  });
  afterAll(async () => {
    await connection?.close();
    await admin?.close();
    await engine?.stop();
  });

  /** Whether a run's statement is in the state `where` names, as the server lists it. */
  const running = async (runId: string, where = "1 = 1"): Promise<boolean> => {
    const [[count] = []] = await admin.rows(
      `SELECT COUNT(*) FROM sys.dm_exec_requests AS r
WHERE CONVERT(varchar(128), r.context_info) LIKE @p1 + '%' AND ${where}`,
      [runLabel(runId)],
    );
    return Number(count) > 0;
  };
  const until = (state: () => Promise<boolean>) =>
    vi.waitFor(async () => expect(await state()).toBe(true), { timeout: 60_000, interval: 50 });

  /** Stops `text` once it is in the state `where` names: the server confirms it, and then runs nothing of it. */
  async function stoppedIn(text: string, where: string): Promise<void> {
    const runId = nextRun();
    const controller = new AbortController();
    const stops: Promise<StopOutcome>[] = [];
    const started = connection.run(
      { kind: "sql", text, params: [], kinds: [] },
      {
        runId,
        signal: controller.signal,
        timeoutMs: 300_000,
        lingering: (stop) => stops.push(stop),
      },
    );
    const outcome = started.then(
      () => "answered",
      (error: { code?: string }) => error.code,
    );
    await until(() => running(runId, where));
    controller.abort();
    expect(await outcome).toBe("query-cancelled");
    expect(await Promise.all(stops)).toEqual([{ confirmed: true }]);
    await until(async () => !(await running(runId)));
  }

  it("stops while the server sorts", async () => {
    // Memory is granted for a sort alone: the numbers need none.
    await stoppedIn(
      `SELECT MAX(s.x) AS x FROM (SELECT ROW_NUMBER() OVER (ORDER BY CHECKSUM(n.g * 7919)) AS x FROM ${numbers(100_000_000)}) AS s`,
      "r.granted_query_memory > 0",
    );
  });

  it("stops while it waits for rows another transaction holds", async () => {
    const orders = `${engine.schema}.orders`;
    const holder = new SqlServerAdmin(readAddress(address));
    const [[id] = []] = await holder.rows("SELECT @@SPID");
    const session = Number(id);
    const held = holder.rows(
      `BEGIN TRANSACTION; UPDATE ${orders} SET total = total + 1; WAITFOR DELAY '00:00:50'; ROLLBACK TRANSACTION`,
    );
    const stopped = async () => {
      // It waits with the rows it changed.
      await until(async () => {
        const [[count] = []] = await admin.rows(
          "SELECT COUNT(*) FROM sys.dm_exec_requests WHERE session_id = @p1 AND wait_type = 'WAITFOR'",
          [String(session)],
        );
        return Number(count) > 0;
      });
      await stoppedIn(
        `SELECT SUM(total) AS total FROM ${orders}`,
        `r.blocking_session_id = ${session}`,
      );
      return "stopped";
    };
    try {
      // The holder's own error, or its end, says why nothing waited for it.
      expect(await Promise.race([stopped(), held.then(() => "let go")])).toBe("stopped");
    } finally {
      // What it still waits for ends with its connection, which its statement is told.
      const ended = expect(held).rejects.toMatchObject({ code: "ECLOSE" });
      await holder.close();
      await ended;
    }
  });

  it("says that the server ended its connection, not that the query failed", async () => {
    const runId = nextRun();
    const answer = connection.run(
      { kind: "sql", text: SLOW, params: [], kinds: [] },
      { runId, signal: new AbortController().signal, timeoutMs: 300_000 },
    );
    answer.catch(() => undefined);
    let session = 0;
    await until(async () => {
      const [[id] = []] = await admin.rows(
        `SELECT session_id FROM sys.dm_exec_requests
WHERE CONVERT(varchar(128), context_info) LIKE @p1 + '%'`,
        [runLabel(runId)],
      );
      session = Number(id ?? 0);
      return session > 0;
    });
    await admin.rows(`KILL ${session}`);
    await expect(answer).rejects.toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/ended the connection|closed unexpectedly/),
    });
    const next = await connection.run(
      { kind: "sql", text: "SELECT 1 AS one", params: [], kinds: [] },
      { runId: nextRun(), signal: new AbortController().signal, timeoutMs: 60_000 },
    );
    let rows = 0;
    for await (const batch of next.batches) rows += batch.length;
    expect(rows).toBe(1);
  });

  it("ends when the Novi that asked was killed", async () => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./support/dead-client.ts", import.meta.url))],
      { stdio: ["pipe", "ignore", "inherit"] },
    );
    try {
      child.stdin.end(JSON.stringify({ engine: "sqlserver", settings: engine.config, text: SLOW }));
      await until(() => running(TEST_RUN, "r.row_count >= 0 AND r.command = 'SELECT'"));
      child.kill("SIGKILL");
      await until(async () => !(await running(TEST_RUN)));
    } finally {
      child.kill("SIGKILL");
    }
  });
});
