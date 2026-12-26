#!/usr/bin/env node
// Writes the guide's reference pages (docs/guide/reference/) from what the
// code declares: the charts from the visualization registry, the functions
// of formulas from the function registry and each engine's dialect, the
// engines from the server's registry, and the server's settings from its
// configuration. With `--check`, writes nothing and fails when a page is
// out of date. Run with `pnpm docs:reference` and `pnpm docs:reference:check`.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { SETTINGS } from "./docs/settings.mjs";
import { drawn } from "./docs/shapes.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const from = (path) => import(join(root, path));

const MARK =
  "<!-- Written by `pnpm docs:reference` from the code. Change what it is written from, not this page. -->";

/** Text inside a table's cell; outside code, a `<` is the character and never opens a tag. */
const cell = (text) =>
  text
    .replaceAll("|", "\\|")
    .replaceAll("\n", " ")
    .replace(/(`[^`]*`)|</g, (_, code) => code ?? "&lt;");
const table = (heads, rows) =>
  [heads, heads.map(() => "---"), ...rows]
    .map((row) => `| ${row.map(cell).join(" | ")} |`)
    .join("\n");
/** Words joined as a sentence joins them. */
const listed = (words) =>
  words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
const unique = (values) => [...new Set(values)];

// -- Charts ------------------------------------------------------------------

async function charts() {
  const viz = await from("packages/viz/src/index.ts");
  const fixtures = await from("packages/viz/src/fixtures.ts");
  const registry = viz.createVisualizationRegistry(viz.builtinVisualizations());
  const chosenFor = new Map();
  for (const definition of registry.list()) {
    const { title, result } = await definition.example();
    const id = registry.automatic(result.columns, viz.resultStats(result));
    chosenFor.set(id, unique([...(chosenFor.get(id) ?? []), title]));
  }
  const row = async (definition) => {
    const shapes = await drawn(definition, { ...fixtures, resultStats: viz.resultStats });
    const [first = "Any answer", ...rest] = (shapes ?? []).map(({ words, needs }) =>
      needs.length === 0 ? words : `${words} (${needs.join(", ")})`,
    );
    return [
      `**${definition.name}**`,
      `${[first, ...rest.map((words) => words.charAt(0).toLowerCase() + words.slice(1))].join("; ")}.`,
      (chosenFor.get(definition.id) ?? []).join("; "),
    ];
  };
  const sections = [];
  for (const group of registry.groups()) {
    const rows = await Promise.all(
      registry
        .list()
        .filter((definition) => definition.group.id === group.id)
        .map(row),
    );
    sections.push(
      `## ${group.label}\n\n${table(["Chart", "Draws, at the least", "Chosen by itself for"], rows)}`,
    );
  }
  return `# Chart types

${MARK}

The charts of the picker, in its order. **Draws, at the least.** Each answer
listed is drawn as it is, without the others, if it has what stands in
brackets after it. Each was tried on the chart. One with more groupings or
numbers may be drawn too: the picker says beside a chart why an answer is
not. While the type is **Automatic**, Novi chooses; the last column has
examples of what each chart is chosen for.
[Choose a chart](../questions/charts.md) says when to use which.

- A category is a grouping by names, such as a status or a country.
- Rows are a table's own, before anything is summarized.
- A number that adds up is a count or a sum, or in rows an amount. Averages,
  distinct counts, and percentages do not add up.

${sections.join("\n\n")}
`;
}

// -- Engines and functions ----------------------------------------------------

async function engineRegistry() {
  const { builtinEngines, createEngineRegistry } = await from("apps/server/src/engines.ts");
  return createEngineRegistry(builtinEngines()).list();
}

const CATEGORIES = {
  aggregate: [
    "Summaries",
    "Over many rows. Only in a summary's formula. Missing values are left out: the average of 2, missing, and 4 is 3.",
  ],
  math: ["Numbers"],
  text: ["Text"],
  time: ["Dates and times"],
  binning: ["Bins"],
  comparison: ["Comparisons", "Each is true or false."],
  logic: ["Conditions together"],
  conditional: ["Choosing a value"],
  cast: ["Changing a value's type"],
};

/** Functions a formula writes between or before their values, by registry name. */
const OPERATORS = {
  "=": "a = b",
  "!=": "a != b",
  "<": "a < b",
  "<=": "a <= b",
  ">": "a > b",
  ">=": "a >= b",
  "+": "a + b",
  "-": "a - b",
  "*": "a * b",
  "/": "a / b",
  and: "a and b",
  or: "a or b",
  not: "not a",
};

/** When a function's result is missing, by the rule it declares (`FunctionDef.missing`). */
const MISSING = {
  any: "A value is",
  all: "All values are",
  never: "Never",
  "no-values": "There are no values",
  described: "As it says",
};

/** What an option takes, from its schema. */
function optionWords(schema) {
  if (schema.enum) return schema.enum.map((value) => `\`"${value}"\``).join(", ");
  if (schema.type === "boolean") return "`true` or `false`";
  if (schema.type === "integer" || schema.type === "number") {
    const { minimum, maximum } = schema;
    if (minimum !== undefined && maximum !== undefined) return `${minimum} to ${maximum}`;
    if (schema.exclusiveMinimum !== undefined) return `more than ${schema.exclusiveMinimum}`;
    return schema.type === "integer" ? "a whole number" : "a number";
  }
  return "text";
}

async function functions() {
  const { BUILTIN_FUNCTIONS, builtinFunctions } = await from("packages/query/src/index.ts");
  const { signature } = await from("packages/query/src/formula-words.ts");
  const { supportedFunctions } = await from("packages/sql/src/index.ts");
  const { z } = await import(join(root, "packages/query/node_modules/zod/index.js"));
  const lacking = new Map();
  for (const engine of await engineRegistry()) {
    if (engine.dialect === undefined) continue;
    const supported = supportedFunctions(engine.dialect, builtinFunctions());
    for (const { name } of BUILTIN_FUNCTIONS) {
      if (!supported.has(name)) {
        lacking.set(name, [...(lacking.get(name) ?? []), plainName(engine)]);
      }
    }
  }
  const options = (def) => {
    if (def.options === undefined) return "";
    const { properties = {}, required = [] } = z.toJSONSchema(def.options);
    return Object.entries(properties)
      .map(([name, schema]) => {
        const optional = required.includes(name) ? "" : ", which may be left out";
        return ` \`${name}\`${optional}: ${optionWords(schema)}.`;
      })
      .join("");
  };
  const described = (def) => {
    const words = /[.…]$/.test(def.description) ? def.description : `${def.description}.`;
    const absent = lacking.get(def.name);
    return `${words}${options(def)}${absent ? ` Not on ${listed(absent)}.` : ""}`;
  };
  const missingWhen = (def) => {
    const words = MISSING[def.missing];
    if (words === undefined) throw new Error(`Say when ${def.name} is missing (MISSING).`);
    return words;
  };
  const known = unique(BUILTIN_FUNCTIONS.map((def) => def.category));
  const missing = known.filter((category) => !(category in CATEGORIES));
  if (missing.length > 0) {
    throw new Error(`Say what to call the functions of ${missing.join(", ")} (CATEGORIES).`);
  }
  const sections = Object.entries(CATEGORIES)
    .filter(([category]) => known.includes(category))
    .map(([category, [title, intro]]) => {
      const rows = BUILTIN_FUNCTIONS.filter((def) => def.category === category).map((def) => [
        `\`${OPERATORS[def.name] ?? signature(def)}\``,
        described(def),
        missingWhen(def),
      ]);
      return `## ${title}\n\n${intro ? `${intro}\n\n` : ""}${table(["Write", "Gives", "Missing when"], rows)}`;
    });
  return `# Functions in formulas

${MARK}

What a formula may use, in a **Column of your own** or a summary by
**Formula**. How formulas are written is in
[Columns and summaries by formula](../questions/formulas.md).

- \`?\` after a value means it may be left out, and \`…\` that it repeats.
- A value followed by a colon is an option, written by name, last:
  \`timeBucket([Created at], unit: "month")\`.
- **Missing when** says when the result is missing. "A value is" means one
  missing value is enough: \`[Total] + [Discount]\` is missing where the
  discount is.

${sections.join("\n\n")}
`;
}

/** An engine's name without what its form adds to it: "MySQL (experimental)". */
const plainName = (engine) => engine.driver.displayName.replace(/ \(.*\)$/, "");

const READ_ONLY = {
  transaction: "Each statement runs in a read-only transaction",
  connection: "The connection is opened read-only",
  statement: "Each statement runs in the engine's read-only mode",
  none: "Only by the account it is given",
};
const STOPPING = {
  confirmed: "The engine confirms it",
  disconnect: "The connection is closed, and the engine is expected to stop",
  abandon: "The engine may finish it",
};

async function engines() {
  const { engineLanguages } = await from("apps/server/src/engines.ts");
  const { BUILTIN_FUNCTIONS, builtinFunctions, valuesOfType } = await from(
    "packages/query/src/index.ts",
  );
  const { formulaName } = await from("packages/query/src/formula-words.ts");
  const { supportedFunctions } = await from("packages/sql/src/index.ts");
  const all = await engineRegistry();
  const every = (minutes) =>
    minutes % 1440 === 0
      ? minutes === 1440
        ? "day"
        : `${minutes / 1440} days`
      : minutes % 60 === 0
        ? minutes === 60
          ? "hour"
          : `${minutes / 60} hours`
        : `${minutes} minutes`;
  const reads = (engine) => {
    const synced = engine.synced;
    if (synced === undefined) return "As each question runs";
    const { defaultIntervalMinutes, minIntervalMinutes } = synced.limits;
    if (synced.managedFiles) return "A copy, made when a file is saved";
    return `A copy, every ${every(defaultIntervalMinutes)} unless set, at most every ${every(minIntervalMinutes)}`;
  };
  const lacks = (engine) => {
    const supported = supportedFunctions(engine.dialect, builtinFunctions());
    const withheld = engine.dialect.withheld ?? {};
    return BUILTIN_FUNCTIONS.flatMap((def) => {
      const name = `\`${formulaName(def)}\``;
      if (!supported.has(def.name)) return [name];
      const types = Object.hasOwn(withheld, def.name) ? withheld[def.name] : [];
      return types.length === 0 ? [] : [`${name} of ${listed(types.map(valuesOfType))}`];
    });
  };
  return `# Database engines

${MARK}

What Novi does with each engine, as the engine declares it. What to enter
for each, and the account to give it, is under
[Connecting data sources](../../running.md#connecting-data-sources).

## How each is read

${table(
  ["Engine", "Written by hand in", "Its data is read"],
  all.map((engine) => [
    engine.driver.displayName + (engine.driver.experimental ? " (experimental)" : ""),
    listed(engineLanguages(engine).map((language) => language.displayName)),
    reads(engine),
  ]),
)}

## What the question builder has on each

A function an engine lacks is not offered on it, in summaries or in
formulas. **Every row of both** keeps the unmatched rows of both sides of a
join.

${table(
  ["Engine", "Functions it lacks", "Every row of both", "Links between tables"],
  all.map((engine) => [
    plainName(engine),
    listed(lacks(engine)) || "None",
    engine.dialect?.joinStrategies.has("full") ? "Yes" : "No",
    engine.driver.capabilities.foreignKeys
      ? "From the database's keys, or set in the data model"
      : "Set in the data model",
  ]),
)}

## How each is kept to reading, and stopped

${table(
  ["Engine", "Kept to reading", "When a question is stopped"],
  all.map((engine) => [
    plainName(engine),
    READ_ONLY[engine.driver.capabilities.readOnly],
    STOPPING[engine.driver.capabilities.cancellation],
  ]),
)}
`;
}

// -- Settings ----------------------------------------------------------------

async function settings() {
  const { loadConfig } = await from("apps/server/src/config.ts");
  const key = Buffer.alloc(32, 1).toString("base64");
  const modes = [{}, { NOVI_DATABASE_URL: "postgres://novi@localhost/novi", NOVI_SECRET_KEY: key }];

  // Every variable the server reads: what loading the configuration looks up, set or not.
  const read = new Set();
  for (const env of modes) {
    // A value for one makes the server look further, at what it reads only then.
    for (const given of [env, { ...env, NOVI_QUERY_HELD_RESULTS_MB: "256" }]) {
      loadConfig(
        new Proxy(given, {
          get(target, name) {
            if (typeof name === "string") read.add(name);
            return target[name];
          },
        }),
        "/novi",
      );
    }
  }
  const problems = [];
  const written = SETTINGS.flatMap((group) => group.settings);
  const said = new Set(written.map((setting) => setting.name));
  for (const name of read) {
    if (!said.has(name)) problems.push(`The server reads ${name}: say what it is for.`);
  }

  /** What a variable accepts, from what the server says of a value it does not. */
  const accepts = (setting) => {
    if (setting.accepts !== undefined) return setting.accepts;
    try {
      loadConfig({ [setting.name]: "\u0001" }, "/novi");
    } catch (error) {
      const words = error.problems
        ?.find((problem) => problem.startsWith(`${setting.name} is `))
        ?.replace(/^.*?"; /s, "")
        .replace(/^it must be (a |an )?/, "$1")
        .replace(/^use /, "")
        .replace(/\.$/, "")
        .replace(/\d{5,}/g, (digits) => Number(digits).toLocaleString("en"));
      if (words) return words;
    }
    // A host name may be any text: the server has nothing to refuse.
    return "";
  };
  for (const setting of written) {
    if (!read.has(setting.name)) problems.push(`The server does not read ${setting.name}.`);
    if ((setting.default === undefined) === (setting.unset === undefined)) {
      problems.push(`${setting.name} needs either its default or what being unset means.`);
    }
    if (setting.default !== undefined) {
      for (const env of modes) {
        const same = isDeepStrictEqual(
          loadConfig({ ...env, [setting.name]: setting.default }, "/novi"),
          loadConfig(env, "/novi"),
        );
        if (!same)
          problems.push(`${setting.name}: ${setting.default} is not what the server uses unset.`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `scripts/docs/settings.mjs:\n${problems.map((each) => `  ${each}`).join("\n")}`,
    );
  }

  const sections = SETTINGS.map(({ title, intro, settings: group }) => {
    const rows = group.map((setting) => [
      `\`${setting.name}\``,
      setting.unset ?? `\`${setting.default}\``,
      [setting.holds, capitalized(accepts(setting))].filter((words) => words !== "").join(" "),
    ]);
    return `## ${title}\n\n${intro ? `${intro}\n\n` : ""}${table(["Variable", "Unset", "What it is for"], rows)}`;
  });
  return `# Environment variables

${MARK}

Everything the server reads from its environment, once, as it starts. A
wrong value stops it with a message that names the variable. What an
administrator changes while Novi runs is under
[Settings](../admin/settings.md).

${sections.join("\n\n")}
`;
}

const capitalized = (words) => (words === "" ? "" : `Takes ${words.replace(/\.$/, "")}.`);

// ----------------------------------------------------------------------------

const check = process.argv.includes("--check");
let failed = false;
for (const [name, write] of Object.entries({ charts, functions, engines, settings })) {
  const file = join(root, `docs/guide/reference/${name}.md`);
  const written = await write();
  let current = null;
  try {
    current = readFileSync(file, "utf8");
  } catch {
    // Not written yet: the check fails and writing makes it.
  }
  const shown = relative(root, file);
  if (current === written) console.log(`${shown} says what the code does.`);
  else if (check) {
    console.error(`${shown} is out of date. Run \`pnpm docs:reference\` and commit the result.`);
    failed = true;
  } else {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, written);
    console.log(`Wrote ${shown}.`);
  }
}
if (failed) process.exit(1);
