import { channel } from "node:diagnostics_channel";
import type { Query } from "@novi/core";
import { expect, vi } from "vitest";
import { accessFor } from "../../src/access/checker.ts";
import { loadUserSubject } from "../../src/identity/subject.ts";
import { runQuery } from "../../src/pipeline/run.ts";
import { scopeFor } from "../../src/pipeline/scope.ts";
import type { TestClient, TestServer } from "./server.ts";

/** Act at a particular pull, before its reply can already be in the pipe. */
export async function killOn<T>(entry: string, pull: number, work: () => Promise<T>): Promise<T> {
  const requests = channel("novi.engine.request");
  let killed = false;
  const watch = (event: unknown) => {
    const { pid, method, entry: from } = event as { pid: number; method: string; entry: string };
    if (from.endsWith(entry) && method === "next" && --pull === 0) {
      process.kill(pid, "SIGKILL");
      killed = true;
    }
  };
  requests.subscribe(watch);
  try {
    const answer = await work();
    expect(killed).toBe(true);
    return answer;
  } finally {
    requests.unsubscribe(watch);
  }
}

/**
 * Resolves as the process of the engine whose entry file ends in `entry` is
 * sent its next statement. A stop sent later comes after it on the same
 * pipe, so it finds the process at work on that statement.
 */
export function statementSent(entry: string): Promise<void> {
  const requests = channel("novi.engine.request");
  return new Promise((resolve) => {
    const watch = (event: unknown) => {
      const { method, entry: from } = event as { method: string; entry: string };
      if (method !== "run" || !from.endsWith(entry)) return;
      requests.unsubscribe(watch);
      resolve();
    };
    requests.subscribe(watch);
  });
}

/** The starter's deadline may arrive before the driver runs out of time. */
export async function expectEngineWait(server: TestServer, client: TestClient, query: Query) {
  const { services } = server;
  const subject = await loadUserSubject(services.db, (await client.me()).user.id, null);
  if (!subject) throw new Error("No person.");
  // Let the wait start, even on a busy server or after another input's
  // preparation. Only then spend the run's time.
  const lease = services.connections.lease.bind(services.connections);
  const observed = vi.spyOn(services.connections, "lease").mockImplementation((id, run) =>
    lease(
      id,
      run && {
        ...run,
        waiting(message) {
          run.waiting(message);
          if (message) queueMicrotask(() => vi.advanceTimersByTime(1000));
        },
      },
    ),
  );
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    await expect(
      runQuery(
        {
          services,
          subject,
          scope: scopeFor(services, accessFor(services, subject)),
          signal: new AbortController().signal,
          now: server.clock.now().getTime(),
        },
        {
          kind: "ad-hoc",
          origin: "composed",
          source: { type: "query", query },
          timeoutMs: 1000,
        },
      ),
    ).rejects.toMatchObject({
      code: "query-timeout",
      message: expect.stringContaining("waiting for this data source"),
    });
  } finally {
    vi.useRealTimers();
    observed.mockRestore();
  }
}
