import { channel } from "node:diagnostics_channel";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createSampleDatabase, duckdbCombiner, type EngineEnd, WorkingCopy } from "../src/index.ts";

it.each(["sample", "writer", "combiner"] as const)(
  "reports a %s startup failure and delays retries of that work alone",
  { timeout: 20_000 },
  async (kind) => {
    const folder = await mkdtemp(join(tmpdir(), "novi-host-"));
    const combiner = duckdbCombiner();
    const ends: EngineEnd[] = [];
    const ended = (end: EngineEnd) => ends.push(end);
    const start = async (of: string) => {
      const file = join(folder, `work-${of}.duckdb`);
      switch (kind) {
        case "sample":
          await createSampleDatabase(file, { engineEnded: ended });
          break;
        case "writer":
          await (
            await WorkingCopy.open(
              { file, base: null, tempDirectory: `${file}.tmp` },
              { of, ended },
            )
          ).close();
          break;
        case "combiner":
          (
            await combiner.open({ memoryBytes: 64 * 1024 * 1024, threads: 1, host: { of, ended } })
          ).close();
          break;
      }
    };
    const hosts = channel("novi.engine.host");
    let starts = 0;
    const failFirst = (host: unknown) => {
      if (++starts === 1) process.kill((host as { pid: number }).pid, "SIGKILL");
    };
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    hosts.subscribe(failFirst);
    try {
      await expect(start("first")).rejects.toMatchObject({ code: "query-failed" });
      await expect(start("first")).rejects.toMatchObject({ code: "query-failed" });
      expect(starts).toBe(1);
      await start("second");
      expect(starts).toBe(2);
      if (kind === "combiner") expect(await combiner.version(ended)).toMatch(/^DuckDB/);
      expect(ends).toEqual([{ cause: "ended", signal: "SIGKILL", code: null, waiting: 1 }]);
    } finally {
      hosts.unsubscribe(failFirst);
      now.mockRestore();
      await rm(folder, { recursive: true, force: true });
    }
  },
);
