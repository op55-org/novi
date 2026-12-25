import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_FUNCTIONS } from "@novi/query";
import { createFunctions } from "@novi/sql";
import { builtinVisualizations } from "@novi/viz";
import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/agents/builtin.ts";
import { builtinChannels } from "../src/channels/registry.ts";
import { builtinEngines } from "../src/engines.ts";
import { builtinSignInProviders } from "../src/identity/builtin.ts";
import { offered, PARTS, type PartKind } from "../src/offered.ts";
import { StartError } from "../src/starting.ts";
import { loadVisualizations } from "../src/subscriptions/visualizations.ts";
import { pager } from "./support/own-build/channel.ts";
import { dotPlot } from "./support/own-build/dot-plot.ts";
import { myDialect, myDriver } from "./support/own-build/engine.ts";
import { cube } from "./support/own-build/functions.ts";
import { badges } from "./support/own-build/sign-in.ts";
import { whoAmI } from "./support/own-build/tools.ts";

/**
 * A part a build adds cannot take the name of one of Novi's own, nor of
 * another it adds: one check that the list of every kind goes through.
 */

const RULES = { allowedHosts: [] };

interface Case<T extends object> {
  kind: PartKind<T>;
  /** Novi's own, as a build and the server each ask for them. */
  own: () => readonly T[];
  added: T;
  /** `added` with the key or the name of another. */
  keyed: (part: T, key: string) => T;
  named: (part: T, name: string) => T;
}

/** A kind's cases, whatever its parts are. */
const checks = <T extends object>({ kind, own, added, keyed, named }: Case<T>) => {
  const [novis, second] = own();
  if (novis === undefined) throw new Error(`Novi has no ${kind.one} of its own.`);
  const said = (given: readonly T[], from = own()) => {
    try {
      offered(kind, given, from);
    } catch (error) {
      expect(error).toBeInstanceOf(StartError);
      return (error as StartError).message;
    }
    return null;
  };
  const called = kind.name.of(added);
  const id = kind.key.of(added);
  // As one of Novi's own reads once a build has written another's name on it.
  const changed = second && [novis, named(second, kind.name.of(novis))];
  return {
    keeps: () => offered(kind, [...own(), ...own(), added, added], own()),
    all: [...own(), added],
    refusals: [
      [
        said([...own(), keyed(added, kind.key.of(novis))]),
        `the ${kind.one} “${called}” this build adds has the ${kind.key.label} “${kind.key.of(novis)}”, which Novi's own “${kind.name.of(novis)}” has.`,
      ],
      [
        said([...own(), named(added, kind.name.of(novis).toUpperCase())]),
        `the ${kind.one} “${id}” this build adds has the ${kind.name.label} “${kind.name.of(novis).toUpperCase()}”, which Novi's own “${kind.key.of(novis)}” has.`,
      ],
      // Novi's own need not be in the list for its name to be Novi's.
      [said([keyed(added, kind.key.of(novis))]), "which Novi's own"],
      // One of Novi's own given again under another name, and copies of them all, are not Novi's.
      [
        said([...own(), named(novis, "Changed")]),
        `the ${kind.one} “Changed” this build adds has the ${kind.key.label} “${kind.key.of(novis)}”, which Novi's own “${kind.name.of(novis)}” has.`,
      ],
      [
        said([...own(), ...own().map((part) => ({ ...part }))]),
        `the ${kind.one} “${kind.name.of(novis)}” this build adds has the ${kind.key.label} “${kind.key.of(novis)}”, which Novi's own “${kind.name.of(novis)}” has.`,
      ],
      ...(changed && second
        ? ([
            [
              said(changed, changed),
              `this build changed one of Novi's own ${kind.many}: “${kind.key.of(novis)}” and “${kind.key.of(second)}” both have the ${kind.name.label} “${kind.name.of(novis)}”.`,
            ],
          ] as const)
        : []),
      // Two of the build's.
      [
        said([...own(), added, named(added, "Another")]),
        `this build adds two ${kind.many} with the ${kind.key.label} “${id}”: “${called}” and “Another”.`,
      ],
      [
        said([...own(), added, keyed(added, "another")]),
        `this build adds two ${kind.many} with the ${kind.name.label} “${called}”: “${id}” and “another”.`,
      ],
    ] as const,
  };
};

const KINDS = {
  engine: checks({
    kind: PARTS.engine,
    own: builtinEngines,
    added: { driver: myDriver(), dialect: myDialect },
    keyed: (part, id) => ({ ...part, driver: { ...part.driver, id } }),
    named: (part, displayName) => ({ ...part, driver: { ...part.driver, displayName } }),
  }),
  function: checks({
    kind: PARTS.function,
    own: () => BUILTIN_FUNCTIONS,
    added: cube,
    keyed: (part, name) => ({ ...part, name }),
    named: (part, displayName) => ({ ...part, displayName }),
  }),
  visualization: checks({
    kind: PARTS.visualization,
    own: builtinVisualizations,
    added: dotPlot,
    keyed: (part, id) => ({ ...part, id }),
    named: (part, name) => ({ ...part, name }),
  }),
  tool: checks({
    kind: PARTS.tool,
    own: builtinTools,
    added: whoAmI,
    keyed: (part, name) => ({ ...part, name }),
    named: (part, title) => ({ ...part, title }),
  }),
  channel: checks({
    kind: PARTS.channel,
    own: () => builtinChannels(RULES),
    added: pager(RULES),
    keyed: (part, id) => ({ ...part, id }),
    named: (part, name) => ({ ...part, name }),
  }),
  "sign-in provider": checks({
    kind: PARTS.signInProvider,
    own: builtinSignInProviders,
    added: badges(),
    keyed: (part, type) => ({ ...part, type }) as typeof part,
    named: (part, displayName) => ({ ...part, displayName }) as typeof part,
  }),
};

describe.each(Object.entries(KINDS))("a build's list with a %s of its own", (_kind, checked) => {
  it("holds each part once, however often the same one is given", () => {
    expect(checked.keeps()).toHaveLength(checked.all.length);
  });

  it("is refused where a part has a name of Novi's own, or one another has", () => {
    for (const [said, words] of checked.refusals) {
      expect(said).toContain(words);
      expect(said).toMatch(/^Novi could not start: .* Nothing was changed\.$/);
    }
  });
});

describe("the visualizations a build's module lists", () => {
  const listing = (...lines: string[]) =>
    new URL(`data:text/javascript,${encodeURIComponent(lines.join("\n"))}`);
  const chart = (id: string, name: string) =>
    `{ id: "${id}", name: "${name}", load: async () => ({}) }`;

  it("are held to one check, whether a start reads them or the thread that draws", async () => {
    await expect(
      loadVisualizations(listing(`export default [${chart("bar", "Our bars")}];`)),
    ).rejects.toThrow(
      "the visualization “Our bars” this build adds has the id “bar”, which Novi's own “Bar” has.",
    );
    await expect(
      loadVisualizations(listing(`export default [${chart("ours", "bar")}];`)),
    ).rejects.toThrow("has the name “bar”, which Novi's own “bar” has.");
    await expect(
      loadVisualizations(listing(`export default [${chart("a", "Dots")}, ${chart("b", "dots")}];`)),
    ).rejects.toThrow(
      "this build adds two visualizations with the name “dots”: “a” and “b”. Give one of them another.",
    );
    // The id that stands for a choice of Novi's.
    await expect(
      loadVisualizations(listing(`export default [${chart("auto", "Ours")}];`)),
    ).rejects.toThrow('The id "auto" means "choose for me" and cannot name a visualization.');
  });
});

describe("a build's functions", () => {
  it("are Novi's own and those added, as the registry holds them", () => {
    const functions = createFunctions([{ definition: cube }]).list();
    expect(offered(PARTS.function, functions, BUILTIN_FUNCTIONS)).toEqual(functions);
  });
});

describe("a build that takes a name of Novi's", () => {
  it("does not start, says which in one line, and writes nothing", async () => {
    const root = await mkdtemp(join(tmpdir(), "novi-taken-name-"));
    try {
      const entry = fileURLToPath(new URL("./support/taken-name.ts", import.meta.url));
      const child = spawn(process.execPath, [entry], {
        env: {
          ...process.env,
          NOVI_DATABASE_URL: "",
          NOVI_DATA_DIR: join(root, "data"),
          NOVI_HOST: "127.0.0.1",
          NOVI_LOG_LEVEL: "info",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          output += chunk.toString("utf8");
        });
      }
      // One that starts never ends by itself.
      const late = setTimeout(() => child.kill("SIGKILL"), 50_000);
      const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
      clearTimeout(late);
      const errors = output
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line): { level: string; msg: string } => JSON.parse(line))
        .filter((line) => line.level === "error");
      expect(errors.map((line) => line.msg)).toEqual([
        "Novi could not start: the sign-in provider “Badge desk” this build adds has the type “oidc”, which Novi's own “OpenID Connect” has. Give it another. Nothing was changed.",
      ]);
      expect(code).toBe(1);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
