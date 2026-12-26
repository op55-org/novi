#!/usr/bin/env node
// What Novi's rules about values cost the statements it writes: questions
// ordinary tables are asked, over a million rows, each timed against the
// statement a person would write for it, on every engine the compiler's
// tests run here but those another engine stands in for. It prints one
// table, and holds the engines to nothing; what is the same on every run (a
// plan's shape, a statement's size) is `packages/sql/test/cost.test.ts`'s.
//
//   node scripts/measure-statements.mjs [options]
//
//   --engines <list>   engines by id or name, comma-separated
//   --only <pattern>   the questions whose name the pattern matches
//   --out <file>       writes every measurement there too, as JSON
//
// How it times, and what each question is: packages/sql/test/measure/ and
// packages/sql/test/cost-questions.ts. It takes some minutes an engine; give
// it a quiet machine, or read the ratios with their quartiles.
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    engines: { type: "string" },
    only: { type: "string" },
    out: { type: "string" },
  },
});
const settings = {
  NOVI_COST_ENGINES: values.engines,
  NOVI_COST_ONLY: values.only,
  NOVI_COST_REPORT: values.out === undefined ? undefined : resolve(values.out),
};
const home = join(dirname(fileURLToPath(import.meta.url)), "../packages/sql");
const child = spawn(
  join(home, "node_modules/.bin/vitest"),
  ["run", "--config", "vitest.measure.config.ts"],
  { cwd: home, stdio: "inherit", env: { ...process.env, ...settings } },
);
child.on("exit", (code) => process.exit(code ?? 1));
