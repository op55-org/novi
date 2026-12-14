import { channel } from "node:diagnostics_channel";
import { expect } from "vitest";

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
