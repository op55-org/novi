// A Vitest reporter for the tests of the packages that run engines
// (`packages/sql`, `packages/connectors`): their Vitest configurations name
// this file beside the default reporter. At the end of a run it says how
// many cases ran on each engine, why the others were skipped, and what a
// case could not observe on an engine and why. A case is an engine's when
// a block around it is marked with the engine's name (`meta.engine`: the
// SQL tests' `forEachEngine` and `forEachDialect`, the drivers'
// `describeConformance`); what it could not observe is an annotation of
// the type `not observed`.

/** @typedef {import("vitest/node").Reporter} Reporter */
/** @typedef {import("vitest/node").TestModule} TestModule */

/** @implements {Reporter} */
export default class EngineCases {
  /** @param {ReadonlyArray<TestModule>} modules */
  onTestRunEnd(modules) {
    /** @type {Map<string, { passed: number; failed: number; skipped: Map<string, number>; unobserved: Map<string, number> }>} */
    const tally = new Map();
    for (const module of modules) {
      for (const test of module.children.allTests()) {
        const engine = /** @type {{ engine?: unknown }} */ (test.meta()).engine;
        if (typeof engine !== "string") continue;
        const counts = tally.get(engine) ?? {
          passed: 0,
          failed: 0,
          skipped: new Map(),
          unobserved: new Map(),
        };
        tally.set(engine, counts);
        const result = test.result();
        if (result.state === "passed") counts.passed++;
        else if (result.state === "failed") counts.failed++;
        else if (result.state === "skipped") {
          const why = result.note ?? "skipped";
          counts.skipped.set(why, (counts.skipped.get(why) ?? 0) + 1);
        }
        for (const annotation of test.annotations()) {
          if (annotation.type !== "not observed") continue;
          const what = annotation.message;
          counts.unobserved.set(what, (counts.unobserved.get(what) ?? 0) + 1);
        }
      }
    }
    if (tally.size === 0) return;
    const lines = ["", "Cases on each engine:"];
    for (const [engine, counts] of [...tally].sort(([a], [b]) => a.localeCompare(b))) {
      const skipped = [...counts.skipped.values()].reduce((sum, n) => sum + n, 0);
      lines.push(
        `  ${engine}: ${counts.passed} ran and passed, ${counts.failed} failed, ${skipped} skipped`,
      );
      for (const [why, n] of [...counts.skipped].sort(([, a], [, b]) => b - a)) {
        lines.push(`    ${n} × ${why}`);
      }
      if (counts.unobserved.size > 0) {
        lines.push("    not observed, in cases that ran:");
        for (const [what, n] of [...counts.unobserved].sort(([, a], [, b]) => b - a)) {
          lines.push(`      ${n} × ${what}`);
        }
      }
    }
    console.log(lines.join("\n"));
  }
}
