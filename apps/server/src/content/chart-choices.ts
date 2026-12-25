import { isNoviError, type Json, NoviError, type Query, type Visualization } from "@novi/core";
import { columnHint, generatedName } from "@novi/query";
import {
  builtinVisualizations,
  columnPickers,
  createVisualizationRegistry,
  isNewerThan,
  storedColumns,
  upgradeSettings,
} from "@novi/viz";
import { desc, or, sql } from "drizzle-orm";
import type { AccessChecker } from "../access/checker.ts";
import type { StoredColumns } from "../db/result-columns.ts";
import { questions } from "../db/schema.ts";
import { lostNames } from "../pipeline/lost-names.ts";
import {
  chosenColumn,
  columnsForSave,
  copiedLayout,
  settingTexts,
  sqlSignature,
} from "../pipeline/native-names.ts";
import { digestOf } from "../pipeline/readings.ts";
import { scopeFor } from "../pipeline/scope.ts";
import type { Services } from "../services.ts";
import type { QuestionRow } from "./items.ts";
import { canSeeQuestion } from "./questions.ts";

/**
 * The columns a chart is saved with. A chart names its columns as the
 * answer on the person's screen did: a draft's, the question's own, or
 * that of the question it was copied from. A save checks each name against
 * the question it writes and stores the name the column has there. One it
 * cannot place is asked for again, so that a chart never waits for a
 * column under a name no answer will give it.
 */

const charts = createVisualizationRegistry(builtinVisualizations());

/** The columns that parts of a chart are drawn from, by the setting that holds them. */
async function pickedColumns(chart: Visualization): Promise<{ column: string; label: string }[]> {
  if (!charts.get(chart.type)) return [];
  const implementation = await charts.load(chart.type);
  if (isNewerThan(implementation, chart.version)) return [];
  const settings = upgradeSettings(implementation, chart.settings, chart.version);
  return columnPickers(implementation.panel).flatMap(({ key, label }) =>
    storedColumns(settings[key]).map((column) => ({ column, label })),
  );
}

function renamed(value: Json, names: ReadonlyMap<string, string>): Json {
  if (typeof value === "string") return names.get(value) ?? value;
  if (Array.isArray(value)) return value.map((each) => renamed(each, names));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, each]) => [names.get(key) ?? key, renamed(each, names)]),
  );
}

/**
 * The chart to store with a question written in SQL. `row` is the question
 * as the save leaves it. `held` are the texts of the chart it had, or of
 * the one it copies: a column named there was not chosen now, and where it
 * is lost the chart says so as it did. Refuses a column chosen since whose
 * place in the question's answers cannot be told.
 */
export async function chartToSave(
  services: Services,
  row: Pick<QuestionRow, "id" | "name" | "query" | "resultColumns">,
  chart: Visualization,
  held: ReadonlySet<string>,
): Promise<Visualization> {
  if (row.query.type !== "native") return chart;
  let signature: string | undefined;
  const sign = () => {
    signature ??= sqlSignature(services.secrets, row.query);
    return signature;
  };
  const moved = new Map<string, string>();
  for (const text of settingTexts(chart.settings)) {
    if (held.has(text) || !generatedName(text)) continue;
    const name = chosenColumn(text, row, sign);
    if (name !== null && name !== text) moved.set(text, name);
  }
  for (const { column, label } of await pickedColumns(chart)) {
    if (held.has(column) || chosenColumn(column, row, sign) !== null) continue;
    const hint = columnHint(column);
    const chosen = hint ? `“${hint}”` : "a column";
    throw new NoviError(
      "invalid-request",
      `The chart of “${row.name}” has ${chosen} as its “${label}” from an answer that is out of date. Run the question, choose the column again, and save.`,
    );
  }
  if (!moved.size) return chart;
  return { ...chart, settings: renamed(chart.settings, moved) as Visualization["settings"] };
}

/** At most this many keys are looked for, and this many questions that have one are read. */
const COPIED_FROM = 20;
/** A key without its hint, which a stored document may spell in another way. */
const keyPart = /__novi_(?:[a-f0-9]{64}|(?:join_|[a-f0-9]{32}_(?:g\d+p\d+_)?)[a-f0-9]{32})/;

/**
 * What a new question written in SQL takes from the question its chart was
 * copied from: the layout it starts with, and the texts of that chart. A
 * key kept through edits, or made before keys named the question that
 * issued them, proves nothing by itself. Only a question that has it can
 * say which column it is, so that one is looked for among those the person
 * may see, first where it runs the same SQL. With other SQL the layout is
 * what an edit to it would leave, and the chart counts as chosen anew.
 */
export async function copiedColumns(
  services: Services,
  checker: AccessChecker,
  query: Query,
  chart: Visualization | undefined,
): Promise<{ resultColumns: StoredColumns; held: ReadonlySet<string> }> {
  const held = new Set<string>();
  if (query.type !== "native" || !chart) return { resultColumns: [], held };
  const sign = () => sqlSignature(services.secrets, query);
  const known = (key: string, resultColumns: StoredColumns) =>
    chosenColumn(key, { id: "", query, resultColumns }, sign) !== null;
  const keys = [...settingTexts(chart.settings)].filter(
    (text) => generatedName(text) && !known(text, []),
  );
  const parts = keys.flatMap((key) => keyPart.exec(key)?.[0] ?? []).slice(0, COPIED_FROM);
  if (!parts.length) return { resultColumns: [], held };
  const rows = await services.db
    .select({ id: questions.id })
    .from(questions)
    .where(
      or(
        ...parts.flatMap((part) => [
          sql`strpos(${questions.resultColumns}::text, ${part}) > 0`,
          sql`strpos(${questions.visualization}::text, ${part}) > 0`,
        ]),
      ),
    )
    .orderBy(
      desc(sql`${questions.query} = ${JSON.stringify(query)}::jsonb`),
      desc(questions.updatedAt),
    )
    .limit(COPIED_FROM);
  const scope = scopeFor(services, checker);
  for (const { id } of rows) {
    const stored = await scope.stored(id).catch((error: unknown) => {
      // One this version cannot read is no help here, and no reason to refuse the save.
      if (isNoviError(error)) return undefined;
      throw error;
    });
    if (!stored || !(await canSeeQuestion(services, checker, stored.row))) continue;
    const { row } = stored;
    let { resultColumns } = row;
    if (digestOf(row.query) === digestOf(query)) {
      for (const text of settingTexts(row.visualization.settings)) held.add(text);
    } else {
      const lost = await lostNames(services, checker, row);
      const { db, engines } = services;
      resultColumns = await columnsForSave(db, engines, row, null, query, lost);
    }
    const layout = copiedLayout({ id, query, resultColumns });
    if (layout && keys.some((key) => known(key, layout))) return { resultColumns: layout, held };
  }
  return { resultColumns: [], held };
}
