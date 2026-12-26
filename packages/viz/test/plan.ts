import type { ResultSet } from "@novi/core";
import type { StoredSettings } from "../src/index.ts";

/**
 * Which settings the suite (`every.ts`) draws over which results.
 *
 * A chart takes hundreds of results and dozens of settings, and nearly every
 * fault one drawing shows, many show: what a setting gets wrong, it gets
 * wrong wherever values are missing, or wherever there are two groupings,
 * not in one result alone. So every result is drawn with no settings, and
 * each kind of setting over results that have, between them, every trait the
 * results have (a grouping, a set of measures, a thing wrong): each pair of
 * a setting and a trait is drawn, not each pair of a setting and a result.
 *
 * What it does not promise is a setting over two traits at once: a fault of
 * one setting that shows only where, say, rows share a place, their measure
 * adds up, and it is along a time. Two things a chart does something by
 * together are therefore one trait (`wrongTraits` in `cross.ts`); of the
 * pairs of traits left, a setting is drawn over half or more.
 *
 * A visualization with no more than `WHOLE` drawings in all has every one,
 * and so has every one where `NOVI_TEST_DRAWINGS` is `all`: for a chart
 * being changed, or another build of Herceg.
 */

/** Up to this many drawings, a visualization's settings are drawn over every result. */
const WHOLE = 400;

/** A result to draw settings over, and what is particular about it. */
export interface PlannedResult {
  result: ResultSet;
  /** Its traits; what its columns are, where it does not say. */
  traits?: readonly string[] | undefined;
  settings: readonly StoredSettings[];
}

/**
 * The settings of each result that are drawn, in the order given: all of
 * those that hold nothing, and of the rest one of each kind for each trait
 * of the results that offer it.
 */
export function planned(
  entries: readonly PlannedResult[],
  whole: boolean = process.env.NOVI_TEST_DRAWINGS === "all",
): StoredSettings[][] {
  const total = entries.reduce((sum, entry) => sum + entry.settings.length, 0);
  if (whole || total <= WHOLE) return entries.map((entry) => [...entry.settings]);
  const traits = entries.map((entry) => entry.traits ?? traitsOf(entry.result));
  /** Where each kind of setting is offered: the result, and the setting there. */
  const kinds = new Map<string, { at: number; setting: number }[]>();
  const drawn = entries.map(() => new Set<number>());
  entries.forEach(({ result, settings }, at) => {
    const met = new Map<string, number>();
    settings.forEach((one, setting) => {
      if (Object.keys(one).length === 0) {
        drawn[at]?.add(setting);
        return;
      }
      const kind = kindOf(one, result);
      // Two of one kind over one result (two ends of an axis) are two kinds.
      const nth = met.get(kind) ?? 0;
      met.set(kind, nth + 1);
      const offered = kinds.get(`${kind} ${nth}`) ?? [];
      offered.push({ at, setting });
      kinds.set(`${kind} ${nth}`, offered);
    });
  });
  [...kinds.values()].forEach((offered, index) => {
    const step = offered.length % STRIDE === 0 ? 1 : STRIDE;
    const order = offered.map(
      (_, nth) => offered[(index + nth * step) % offered.length] as (typeof offered)[number],
    );
    const met = new Set<string>();
    const unmet = (at: number) => (traits[at] ?? []).filter((trait) => !met.has(trait)).length;
    // Those that bring the most traits first, so few results bring them all.
    for (let most = Math.max(...traits.map((own) => own.length)); most > 0; most--) {
      for (const { at, setting } of order) {
        if (unmet(at) < most) continue;
        drawn[at]?.add(setting);
        for (const trait of traits[at] ?? []) met.add(trait);
      }
    }
  });
  return entries.map(({ settings }, at) => settings.filter((_, index) => drawn[at]?.has(index)));
}

/** How far apart the results a kind of setting meets one after another are: a prime, so it meets each once. */
const STRIDE = 37;

/** What each column of a result is, and how many columns it has. */
function traitsOf({ columns }: ResultSet): string[] {
  return [...new Set([...columns.map(classOf), `${columns.length} columns`])];
}

function classOf(column: ResultSet["columns"][number]): string {
  const { baseType, role, semanticType, unit, binning } = column;
  return [role, baseType, semanticType, unit, binning && "bins"].filter(Boolean).join(" ");
}

/**
 * What a setting is, whichever result it is over: a column it names is what
 * that column is, a series or column it sets is one of many, and a number is
 * its sign.
 */
function kindOf(settings: StoredSettings, result: ResultSet): string {
  const columns = new Map(result.columns.map((column) => [column.name, classOf(column)]));
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      // A color is any color, and a text the suite numbers is any text.
      return columns.get(value) ?? value.replace(/^#[\da-f]{6}$/, "a color").replace(/:? \S+$/, "");
    }
    if (typeof value === "number") return Math.sign(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== "object") return value;
    const entries = Object.entries(value);
    // Settings kept for each series or column: what they set, once.
    if (entries.every(([, own]) => own !== null && typeof own === "object")) {
      return [...new Set(entries.map(([, own]) => JSON.stringify(walk(own))))].sort();
    }
    return Object.fromEntries(entries.map(([key, own]) => [key, walk(own)]));
  };
  return JSON.stringify(
    Object.entries(settings).map(([key, value]) => [columns.get(key) ?? key, walk(value)]),
  );
}
