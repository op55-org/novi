import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  drawVisualization,
  type StoredSettings,
  type VisualizationImplementation,
} from "../../src/index.ts";
import { staticContext } from "../helpers.ts";
import { accountOf, type Json } from "./account.ts";

/**
 * Stored settings, and what each draws: for every built-in visualization,
 * settings as a question stores them (none, its example's, and one of
 * each of its panel's choices and toggles), drawn on its own example, and
 * the suite's account of the drawing (`account.ts`), kept in this folder
 * a file per visualization. A change that draws a stored document
 * otherwise fails here until the corpus is written again:
 *
 *   pnpm --filter @novi/viz corpus
 *
 * and the change either steps the visualization's settings version (with
 * an upgrade) so that settings stored before draw as they did, or says in
 * its commit which stored settings draw otherwise, and why.
 */

const registry = createVisualizationRegistry(builtinVisualizations());
const WRITE = process.env.NOVI_CORPUS === "write";
const folder = new URL(".", import.meta.url);

/** A stored document: what a question saves of its visualization. */
interface Stored {
  type: string;
  settings: StoredSettings;
  version?: number;
}

/** One visualization's corpus: each stored document and its account. */
interface Corpus {
  visualization: string;
  documents: { name: string; stored: Stored; account: Json }[];
}

/** Settings worth storing: none, the example's, and one of each choice and toggle. */
function documentsOf(
  id: string,
  implementation: VisualizationImplementation,
  example: StoredSettings | undefined,
): { name: string; stored: Stored }[] {
  const version = implementation.settingsVersion;
  const stored = (settings: StoredSettings): Stored => ({
    type: id,
    settings,
    ...(version !== undefined && version !== 1 ? { version } : {}),
  });
  const out = [{ name: "none", stored: stored({}) }];
  if (example !== undefined) out.push({ name: "its example's", stored: stored(example) });
  for (const section of implementation.panel.sections) {
    for (const control of section.controls) {
      const values =
        control.kind === "choice"
          ? control.options.map((option) => option.value)
          : control.kind === "toggle"
            ? [true, false]
            : [];
      for (const value of values) {
        out.push({
          name: `${control.key} ${JSON.stringify(value)}`,
          stored: stored({ ...example, [control.key]: value }),
        });
      }
    }
  }
  return out;
}

/** A corpus as drawn now. */
async function drawnCorpus(id: string): Promise<Corpus> {
  const definition = registry.get(id);
  if (definition === undefined) throw new Error(`no visualization ${id}`);
  const implementation = await definition.load();
  const example = await definition.example?.();
  if (example === undefined) throw new Error(`${id} has no example to draw its corpus on`);
  const documents = [];
  for (const { name, stored } of documentsOf(id, implementation, example.settings)) {
    let account: Json;
    try {
      account = accountOf(
        await drawVisualization(registry, example.result, stored, staticContext()),
      );
    } catch (error) {
      account = { refused: error instanceof Error ? error.message : String(error) };
    }
    documents.push({ name, stored, account });
  }
  return { visualization: id, documents };
}

/** The first place two accounts part, as a path. */
function parting(a: Json, b: Json, path = ""): string | undefined {
  if (JSON.stringify(a) === JSON.stringify(b)) return undefined;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return `${path || "(whole)"}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`.slice(0, 300);
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  for (const key of keys) {
    const own = (a as Record<string, Json>)[key] ?? null;
    const other = (b as Record<string, Json>)[key] ?? null;
    const found = parting(own, other, `${path}.${key}`);
    if (found !== undefined) return found;
  }
  return undefined;
}

describe("stored settings draw as the corpus says", () => {
  for (const definition of registry.list()) {
    it(`${definition.id}`, async () => {
      const file = new URL(`${definition.id}.json`, folder);
      const now = await drawnCorpus(definition.id);
      if (WRITE) {
        // Formatted as `pnpm format` would, so the file written passes `pnpm lint`.
        const root = fileURLToPath(new URL("../../../../", import.meta.url));
        const written = execFileSync(
          `${root}node_modules/.bin/biome`,
          ["format", `--stdin-file-path=${fileURLToPath(file)}`],
          { cwd: root, input: JSON.stringify(now), encoding: "utf8" },
        );
        writeFileSync(file, written);
        return;
      }
      let kept: Corpus;
      try {
        kept = JSON.parse(readFileSync(file, "utf8")) as Corpus;
      } catch {
        throw new Error(
          `${definition.id} has no corpus: write it (pnpm --filter @novi/viz corpus)`,
        );
      }
      const before = new Map(kept.documents.map((one) => [one.name, one]));
      const changed: string[] = [];
      for (const document of now.documents) {
        const old = before.get(document.name);
        before.delete(document.name);
        if (old === undefined) {
          changed.push(`${document.name}: not in the corpus`);
          continue;
        }
        const where =
          parting(old.stored as unknown as Json, document.stored as unknown as Json) ??
          parting(old.account, document.account);
        if (where !== undefined) changed.push(`${document.name}: ${where}`);
      }
      for (const name of before.keys()) changed.push(`${name}: no longer stored`);
      expect(
        changed,
        "stored settings draw otherwise: step the settings version, or write the corpus again " +
          "(pnpm --filter @novi/viz corpus) and say in the commit what draws otherwise and why",
      ).toEqual([]);
    });
  }
});
