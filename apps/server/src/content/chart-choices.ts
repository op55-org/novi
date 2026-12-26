import {
  isNoviError,
  type Json,
  NoviError,
  type Query,
  type QueryColumn,
  type Visualization,
} from "@novi/core";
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
  copiedName,
  settingTexts,
  sqlSignature,
} from "../pipeline/native-names.ts";
import { digestOf } from "../pipeline/readings.ts";
import { type QueryScope, scopeFor } from "../pipeline/scope.ts";
import type { Services } from "../services.ts";
import type { QuestionRow } from "./items.ts";
import { canSeeQuestion } from "./questions.ts";
import { readVersion } from "./versions.ts";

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

function withNames(chart: Visualization, names: ReadonlyMap<string, string>): Visualization {
  if (!names.size) return chart;
  return { ...chart, settings: renamed(chart.settings, names) as Visualization["settings"] };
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
  return withNames(chart, moved);
}

/** A saved question that the person may see, or undefined: which it is of the reasons not to is not said. */
async function readable(
  services: Services,
  scope: QueryScope,
  id: string,
): Promise<QuestionRow | undefined> {
  const stored = await scope.stored(id).catch((error: unknown) => {
    // One this version cannot read is no help here, and no reason to refuse the save.
    if (isNoviError(error)) return undefined;
    throw error;
  });
  if (!stored || !(await canSeeQuestion(services, scope.checker, stored.row))) return undefined;
  return stored.row;
}

/** A saved question as an edit to this SQL would leave it. */
async function withQuery(
  services: Services,
  checker: AccessChecker,
  row: QuestionRow,
  query: Query,
): Promise<Pick<QuestionRow, "id" | "query" | "resultColumns">> {
  const { id, resultColumns } = row;
  if (digestOf(row.query) === digestOf(query)) return { id, query, resultColumns };
  const lost = await lostNames(services, checker, row);
  const { db, engines } = services;
  return { id, query, resultColumns: await columnsForSave(db, engines, row, null, query, lost) };
}

/** The question a new one is saved as a copy of, at the revision the person read. */
export interface CopyOf {
  id: string;
  revision: number;
}

/**
 * What a copy written in SQL starts with: its chart, checked and stored as
 * saving it over the question it copies would, and then given the copy's
 * own names. So a column the chart lost there, by whatever edit since the
 * person read it, is lost here too: its name is reserved in the copy.
 * Undefined where that question is gone or the person may not see it.
 */
async function copiedChart(
  services: Services,
  checker: AccessChecker,
  { id, name, query }: Pick<QuestionRow, "id" | "name" | "query">,
  chart: Visualization,
  copyOf: CopyOf,
): Promise<{ resultColumns: StoredColumns; visualization: Visualization } | undefined> {
  const row = await readable(services, scopeFor(services, checker), copyOf.id);
  if (!row) return undefined;
  const held = settingTexts(row.visualization.settings);
  if (copyOf.revision !== row.revision) {
    // What the chart held when the person read it was not chosen since, whatever it holds now.
    const past = await readVersion(
      services,
      checker,
      { kind: "question", id: row.id },
      copyOf.revision,
    ).catch((error: unknown) => {
      if (isNoviError(error)) return undefined;
      throw error;
    });
    if (past?.kind === "question")
      for (const text of settingTexts(past.question.visualization.settings)) held.add(text);
  }
  const original = await withQuery(services, checker, row, query);
  const saved = await chartToSave(services, { ...original, name }, chart, held);
  const { resultColumns, named } = startOfCopy(
    services,
    original,
    id,
    settingTexts(saved.settings),
  );
  return { resultColumns, visualization: named(saved) };
}

/**
 * What a copy of a question written in SQL starts with under its own id,
 * `copy`: the columns it has, and `named`, which gives a chart of the
 * question the names its columns have in the copy. `held` are the texts of
 * whatever comes along that names a column of it: a name among them that
 * the question may not give again is reserved in the copy too.
 */
export function startOfCopy(
  services: Pick<Services, "secrets">,
  row: Pick<QuestionRow, "id" | "query" | "resultColumns">,
  copy: string,
  held: ReadonlySet<string>,
): { resultColumns: StoredColumns; named: (chart: Visualization) => Visualization } {
  let signature: string | undefined;
  const sign = () => {
    signature ??= sqlSignature(services.secrets, row.query);
    return signature;
  };
  const named = (chart: Visualization) =>
    withNames(
      chart,
      new Map(
        [...settingTexts(chart.settings)].map((text) => [text, copiedName(text, row, copy, sign)]),
      ),
    );
  return { resultColumns: copiedLayout(row, held) ?? [], named };
}

/** The columns a new question starts with, and its chart as it is stored with them. */
export async function newChart(
  services: Services,
  checker: AccessChecker,
  made: Pick<QuestionRow, "id" | "name" | "query"> & {
    /** The columns of a structured query, as `describe()` gives them. */
    described: QueryColumn[] | null;
  },
  chart: Visualization | undefined,
  copyOf: CopyOf | undefined,
): Promise<{ resultColumns: StoredColumns; visualization: Visualization | undefined }> {
  const { described, ...question } = made;
  if (chart && copyOf && question.query.type === "native") {
    const copy = await copiedChart(services, checker, question, chart, copyOf);
    if (copy) return copy;
  }
  const { resultColumns, held } = await copiedColumns(services, checker, question.query, chart);
  const row = { ...question, resultColumns: described ?? resultColumns };
  return {
    resultColumns: row.resultColumns,
    visualization: chart && (await chartToSave(services, row, chart, held)),
  };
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
    const row = await readable(services, scope, id);
    if (!row) continue;
    const { resultColumns } = await withQuery(services, checker, row, query);
    if (digestOf(row.query) === digestOf(query))
      for (const text of settingTexts(row.visualization.settings)) held.add(text);
    const layout = copiedLayout({ id, query, resultColumns });
    if (layout && keys.some((key) => known(key, layout))) return { resultColumns: layout, held };
  }
  return { resultColumns: [], held };
}
