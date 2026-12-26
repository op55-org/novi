import { writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { afterAll, beforeAll, describe } from "vitest";
import { render } from "../../src/index.ts";
import {
  BUDGETED,
  compiled,
  costOf,
  createTables,
  type Question,
  REPORTED,
  type Request,
} from "../cost-questions.ts";
import { type Engine, forEachEngine } from "../engines.ts";

/**
 * How long the questions of `cost-questions.ts` take against the statements
 * a person would write, on a million rows of ordinary values: a measurement,
 * which holds the engines to nothing and fails for no time. It is no part of
 * the suite: `node scripts/measure-statements.mjs` runs it.
 *
 * The two statements have the same bound parameters (written with the
 * dialect's own `param`), so they differ only by the checks; for a moved
 * time, the plain one makes the same moves with no zone. They run in
 * interleaved pairs, each first every other pair, timed by this process's
 * processor time where the engine runs in it (`Engine.inProcess`) and by
 * the clock where it is a server; the ratio is the median of the pairs'
 * ratios, and its spread their quartiles. A statement against itself
 * (`same statement`) says how far a ratio is noise. Each question has a
 * ratio aimed at, `AIM` unless the engine's descriptor names its own.
 *
 * An engine another one stands in for is not timed: its planner and its
 * functions are not the engine's.
 */

const SIZES = { facts: 1_000_000, kept: 200_000 };
/** The time a compiled statement aims at, as a multiple of the plain one's. */
const AIM = 1.15;
/** Interleaved pairs of a question, after a warm run of each; of one whose runs take seconds, fewer. */
const PAIRS = { quick: 11, slow: 3 };
/**
 * Processor time, in milliseconds, that a statement's runs add up to before
 * they are divided, so that a short one is told from what else this process
 * does (collecting its garbage, say).
 */
const LEAST_MS = 25;

/** What `scripts/measure-statements.mjs` was asked for. */
const { NOVI_COST_REPORT: REPORT, NOVI_COST_ONLY: ONLY, NOVI_COST_ENGINES: ENGINES } = process.env;
const wanted = (name: string): boolean => ONLY === undefined || new RegExp(ONLY).test(name);
const chosen = (engine: Engine): boolean =>
  engine.standIn === undefined &&
  (ENGINES === undefined ||
    ENGINES.split(",").some((each) => each === engine.id || each === engine.name));

/** The ratio `question` aims at on `engine`: its descriptor's, by instance where it says, or `AIM`. */
function aimOf(question: Question, engine: Engine): number {
  const aim = costOf(engine, question)?.aim ?? AIM;
  return typeof aim === "number" ? aim : (aim[engine.name] ?? AIM);
}

/** The `p`-th quantile of `values` (0 to 1), by the nearest rank. */
const quantile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] as number;
};

/** The processor time, in milliseconds, that this process has used. */
const ownMs = (): number => {
  const used = process.cpuUsage();
  return (used.user + used.system) / 1000;
};

/**
 * Milliseconds `request` takes on `engine`: of this process's processor
 * time where the engine runs in it, over as many runs as add up to
 * `LEAST_MS`; else by the clock, the fastest of the runs that begin within
 * 20 ms, or of up to three within 100 ms, since a run of a few
 * milliseconds on a server is mostly waiting to be scheduled.
 */
async function once(engine: Engine, request: Request): Promise<number> {
  const run = () => engine.raw(request.text, request.params, request.kinds);
  if (engine.inProcess) {
    const before = ownMs();
    let used = 0;
    let runs = 0;
    while (used < LEAST_MS) {
      await run();
      runs++;
      used = ownMs() - before;
    }
    return used / runs;
  }
  let fastest = Number.POSITIVE_INFINITY;
  let spent = 0;
  for (let runs = 0; runs === 0 || spent < (runs < 3 ? 100 : 20); runs++) {
    const started = performance.now();
    await run();
    const took = performance.now() - started;
    fastest = Math.min(fastest, took);
    spent += took;
  }
  return fastest;
}

interface Timing {
  plainMs: number;
  compiledMs: number;
  /** The median of the pairs' ratios, and their first and third quartiles. */
  ratio: number;
  low: number;
  high: number;
}

/** `plain` and `compiled` timed in `count` interleaved pairs after a warm run of each. */
async function pairs(
  engine: Engine,
  plain: Request,
  compiledRequest: Request,
  count: number,
): Promise<Timing> {
  await once(engine, plain);
  await once(engine, compiledRequest);
  const plainTimes: number[] = [];
  const compiledTimes: number[] = [];
  const ratios: number[] = [];
  for (let pair = 0; pair < count; pair++) {
    // Each first every other pair, so a change in the machine's load falls on both alike.
    let plainMs: number;
    let compiledMs: number;
    if (pair % 2 === 0) {
      plainMs = await once(engine, plain);
      compiledMs = await once(engine, compiledRequest);
    } else {
      compiledMs = await once(engine, compiledRequest);
      plainMs = await once(engine, plain);
    }
    plainTimes.push(plainMs);
    compiledTimes.push(compiledMs);
    ratios.push(compiledMs / Math.max(plainMs, 0.001));
  }
  const round = (value: number, places: number) => Number(value.toFixed(places));
  return {
    plainMs: round(quantile(plainTimes, 0.5), 2),
    compiledMs: round(quantile(compiledTimes, 0.5), 2),
    ratio: round(quantile(ratios, 0.5), 3),
    low: round(quantile(ratios, 0.25), 3),
    high: round(quantile(ratios, 0.75), 3),
  };
}

interface Measured {
  /** The engine's name (`Engine.name`): PostgreSQL on PGlite and on a server share an id. */
  engine: string;
  question: string;
  clock: "cpu" | "wall";
  plainChars: number;
  chars?: number;
  /** Why the question is refused before it runs. */
  refused?: string;
  timing?: Timing;
  /** The ratio a question aims at. */
  aim?: number;
  /** The machine's load average over the last minute. */
  load: number;
}

const measured: Measured[] = [];

/** `question` on `engine`, timed against the plain statement. */
async function measure(engine: Engine, question: Question, budgeted: boolean): Promise<void> {
  const plain = render(question.plain(engine), engine.dialect);
  const result = compiled(engine, question);
  const count = question.slow ? PAIRS.slow : PAIRS.quick;
  measured.push({
    engine: engine.name,
    question: question.name,
    clock: engine.inProcess ? "cpu" : "wall",
    plainChars: plain.text.length,
    ...(budgeted ? { aim: aimOf(question, engine) } : {}),
    ...(result.ok
      ? {
          chars: result.request.text.length,
          timing: await pairs(engine, plain, result.request, count),
        }
      : { refused: result.diagnostics.map((d) => d.message).join(" ") }),
    load: Number(loadavg()[0]?.toFixed(1)),
  });
}

afterAll(() => {
  if (REPORT !== undefined) writeFileSync(REPORT, JSON.stringify(measured, null, 1));
  const rows = measured.map(({ timing, aim, ...each }) => {
    const time =
      timing === undefined
        ? "refused | | | | "
        : `${timing.ratio} | ${timing.low}–${timing.high} | ${aim ?? ""} | ${timing.plainMs} | ${timing.compiledMs}`;
    return `| ${each.question} | ${each.engine} | ${each.clock} | ${time} | ${each.chars ?? ""} / ${each.plainChars} | ${each.load} |`;
  });
  console.log(
    [
      "| Question | Engine | Clock | Ratio | Quartiles | Aim | Plain ms | Compiled ms | Characters | Load |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...rows,
    ].join("\n"),
  );
});

forEachEngine(
  ({ engines, it }) => {
    beforeAll(async () => {
      for (const engine of engines.filter(chosen)) await createTables(engine, SIZES);
    });

    describe("the time of a statement", () => {
      it("against itself", async () => {
        const [question] = BUDGETED;
        if (question === undefined || !wanted("same statement")) return;
        const same: Question = { ...question, name: "same statement" };
        for (const engine of engines.filter(chosen)) {
          const plain = render(same.plain(engine), engine.dialect);
          measured.push({
            engine: engine.name,
            question: same.name,
            clock: engine.inProcess ? "cpu" : "wall",
            plainChars: plain.text.length,
            chars: plain.text.length,
            timing: await pairs(engine, plain, plain, PAIRS.quick),
            load: Number(loadavg()[0]?.toFixed(1)),
          });
        }
      });

      for (const question of [...BUDGETED, ...REPORTED].filter(({ name }) => wanted(name))) {
        it(`of ${question.name}`, async () => {
          for (const engine of engines.filter(chosen)) {
            await measure(engine, question, BUDGETED.includes(question));
          }
        });
      }
    });
  },
  { every: true },
);
