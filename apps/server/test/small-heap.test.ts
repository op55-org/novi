import { afterEach, describe, expect, it } from "vitest";
import { type RunLimits, resolveRunLimits } from "../src/pipeline/limits.ts";
import { heapForResults } from "../src/start.ts";
import { CLUSTER_DATABASE, type Cluster, startCluster } from "./support/cluster.ts";
import { answerLarge, run, whole } from "./support/cluster-runs.ts";

/**
 * What a server holds of results follows the memory it has: the rule, and a
 * server too small for an answer, which cuts it, beside a larger one on the
 * same database, which does not.
 */

const MB = 1024 * 1024;

describe("what a server holds of results", () => {
  type Expected = { heap: number; held: number; kept: number; largest: number };
  // Beside each container, what V8 says of its heap there. The same table is in docs/running.md.
  it.each<[number, "postgres" | "embedded", number, Expected]>([
    [192, "postgres", 262, { heap: 92, held: 46, kept: 1, largest: 46 }],
    [256, "postgres", 262, { heap: 156, held: 64, kept: 12, largest: 64 }],
    [256, "embedded", 262, { heap: 128, held: 64, kept: 2, largest: 64 }],
    [320, "postgres", 262, { heap: 220, held: 66, kept: 33, largest: 64 }],
    [320, "embedded", 262, { heap: 192, held: 64, kept: 24, largest: 64 }],
    [512, "embedded", 259, { heap: 253, held: 88, kept: 44, largest: 64 }],
    [768, "embedded", 396, { heap: 386, held: 176, kept: 88, largest: 64 }],
    [1024, "embedded", 524, { heap: 512, held: 256, kept: 128, largest: 64 }],
    [16_384, "embedded", 4144, { heap: 4096, held: 256, kept: 128, largest: 64 }],
  ])("in %i MB, %s", (memory, mode, limit, expected) => {
    const heap = heapForResults(mode, limit * MB, memory * MB);
    const { heldResultBytes, cacheBytes, maxResultBytes } = resolveRunLimits({}, heap);
    expect({
      heap: Math.floor(heap / MB),
      held: heldResultBytes / MB,
      kept: cacheBytes / MB,
      largest: maxResultBytes / MB,
    }).toEqual(expected);
  });

  it.each<[string, number | undefined, Partial<RunLimits>, [number, number, number]]>([
    ["is the usual where nobody looked at the heap", undefined, {}, [256, 128, 64]],
    ["is two batches, and some for those kept, however little there is", 0, {}, [8, 1, 8]],
    ["is what is set for those held", 92, { heldResultBytes: 32 * MB }, [32, 1, 64]],
    ["is what is set for those kept", 92, { cacheBytes: 128 * MB }, [46, 128, 46]],
    ["is four of the largest answer set", 92, { maxResultBytes: 32 * MB }, [128, 1, 32]],
  ])("%s", (_, heap, set, expected) => {
    const limits = resolveRunLimits(set, heap === undefined ? undefined : heap * MB);
    const { heldResultBytes, cacheBytes, maxResultBytes } = limits;
    expect([heldResultBytes, cacheBytes, maxResultBytes].map((bytes) => bytes / MB)).toEqual(
      expected,
    );
  });
});

describe("an answer larger than a server has memory for", () => {
  let cluster: Cluster | null = null;
  afterEach(async () => {
    await cluster?.stop();
    cluster = null;
  });

  it("is cut there, and whole from a larger server, running and kept", async () => {
    const on = await startCluster({
      servers: 2,
      database: CLUSTER_DATABASE,
      statementLimit: 16,
      delayMs: 20,
      // The first holds 18 MB of results, and one of them may have it all.
      heapBytes: [36 * MB, undefined],
      cacheTtlSeconds: 600,
    });
    cluster = on;
    answerLarge(on, { large: { batches: 24, bytes: MB } });
    const large = on.native("select 'large' as n");
    const ask = () => Promise.all([run(on, 0, "analyst", large), run(on, 1, "admin", large)]);
    for (const answers of [await ask(), await ask()]) {
      expect(answers.map(whole)).toEqual([
        [null, 17, true],
        [null, 24, false],
      ]);
    }
    expect(on.source.received.length).toBe(2);
  });

  it("is refused in words, not shown as nothing found, where its first row is larger", async () => {
    const on = await startCluster({
      servers: 1,
      database: CLUSTER_DATABASE,
      statementLimit: 16,
      heapBytes: [36 * MB],
      cacheTtlSeconds: 600,
    });
    cluster = on;
    answerLarge(on, { huge: { batches: 1, bytes: 19 * MB } });
    const huge = on.native("select 'huge' as n");
    // Run, then kept.
    for (const _ of [1, 2]) {
      const answer = await run(on, 0, "analyst", huge);
      expect(answer).toMatchObject({ error: { code: "query-too-large" } });
    }
    expect(on.source.received.length).toBe(1);
  });
});
