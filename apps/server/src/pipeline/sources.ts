import { dataLevels, NoviError, type Query, type QueryColumn } from "@novi/core";
import {
  type Diagnostic,
  isCombined,
  outputColumns,
  type PlanQuestion,
  type ResolvedQuery,
  type ResolvedRelation,
  type ResolveOptions,
  requiredMetadata,
} from "@novi/query";
import { eq } from "drizzle-orm";
import type { QuestionRow } from "../content/items.ts";
import { MAX_DEPTH } from "../db/question-reads.ts";
import { dataSources } from "../db/schema.ts";
import { inspectAccess, lowestLevel } from "./authorize.ts";
import type {
  OtherSource,
  QuestionColumns,
  SourceMetadata,
  SourceTableRef,
  TableScope,
} from "./metadata.ts";
import { availableColumns, builderConflict } from "./native-names.ts";
import type { QueryScope } from "./scope.ts";

/**
 * Resolving sources: the saved questions a query is built on, expanded as a
 * graph, and every structured query in it resolved against the metadata.
 *
 * - A question used as a source or joined is loaded from the database by id,
 *   never taken from the client. The subject must be allowed to see it
 *   (`view` on its collection); one they may not see answers as one that
 *   does not exist. It may be of another data source, and a query may join
 *   another source's tables: such a query is combined (`combined`), and
 *   each source it reads is in `sources`. Another source the subject may
 *   not use at all answers, to a query they composed, as one that is not
 *   there; in what someone saved it is resolved, and its tables are decided
 *   one by one when it runs, as any table's.
 * - A question in the trash is not read by a run: the run is refused, saying
 *   which question is in the trash to whoever may see that question, and as
 *   one that does not exist to anyone else. Deciding access to what is built
 *   on it reads it as it is (`trash: "read"`): what reads a question in the
 *   trash is still seen by those who may see it, and says what is wrong.
 * - Each question is loaded, checked, and resolved once per request however
 *   many times it is referred to, so a chain of questions each reading the
 *   one before several times costs work in proportion to its length.
 * - A question that reads itself, directly or not, is refused; so is one
 *   whose longest chain of questions is deeper than `MAX_DEPTH`, whatever
 *   order they are walked in (the depth a list's statement reads,
 *   `questions.depth`), or one whose statement would hold more than
 *   `MAX_QUESTION_READS` question bodies or `MAX_TABLE_READS` table reads
 *   (counting repeats, which the statement repeats).
 */
/** How many different saved questions one run may read. */
export const MAX_QUESTIONS = 32;
/** How many question bodies the statement of one run may hold, repeats counted. */
export const MAX_QUESTION_READS = 64;
/** How many times the statement of one run may read a table, repeats counted. */
export const MAX_TABLE_READS = 256;

/** What a resolved query reads directly. */
export interface Reads {
  /** Tables: its source, its joins, and those reached through foreign keys, once per read, each with its data source. */
  tables: (SourceTableRef & { link?: true })[];
  /** Saved questions it reads as a source or joins, once per read. */
  questions: string[];
  /** Whether everything it names was found; when not, what it reads cannot be decided. */
  bound: boolean;
}

/** A saved question in the graph. */
export interface QuestionNode {
  row: QuestionRow;
  /** Whether it reads more than one data source. */
  combined: boolean;
  /** Its resolved form, for a structured question. */
  resolved: ResolvedQuery | null;
  /** The columns questions built on it read: as `describe()` gives them, or a native question's stored ones. */
  columns: QueryColumn[];
  reads: Reads;
}

/** A data source a graph reads. */
export interface GraphSource {
  id: string;
  /** As people read it. */
  name: string;
  /** The id of its engine (`EngineDefinition`). */
  engine: string;
  metadata: SourceMetadata;
  /** Whether the subject may use it at all (`hasAnyDataAccess`). */
  usable: boolean;
}

/** A query with the saved questions it is built on, each resolved. */
export interface SourceGraph {
  datasourceId: string;
  /** Its own data source's. */
  metadata: SourceMetadata;
  /** Every data source it reads, its own included, by id. */
  sources: Map<string, GraphSource>;
  /** Whether it reads more than one data source, anywhere: its run combines them (`plan`). */
  combined: boolean;
  /** The query run, resolved when structured. */
  root: { query: Query; resolved: ResolvedQuery | null; reads: Reads };
  /** Every question the root reads, directly or not; each before the questions that read it. */
  questions: Map<string, QuestionNode>;
  /** Whether a native query is read anywhere: the root, or a question it is built on. */
  readsNative: boolean;
}

export interface GraphOptions {
  /** The saved question being run, when it is the root: it may not read itself. */
  rootQuestionId?: string | undefined;
  /** The tables the root may name: every active one (saved), or what the subject may see (composed). */
  rootScope: TableScope;
  /**
   * Functions, and what each data source's dialect supports: a query is
   * resolved with the options of its own data source.
   */
  resolve: (source: { id: string; engine: string }) => ResolveOptions;
  /** Called before each question is loaded; throws to stop (a run cancelled or out of time). */
  checkpoint?: (() => void) | undefined;
  /**
   * A question in the trash that the query reads: refused (a run, the
   * default), or read as it is (deciding access to what is built on it).
   */
  trash?: "refuse" | "read";
}

const refuse = (code: "forbidden" | "invalid-query", message: string) =>
  new NoviError(code, message);

/** Expands and resolves what a query reads. Refuses what it cannot decide; see the module comment. */
export async function resolveSources(
  scope: QueryScope,
  root: Query,
  options: GraphOptions,
): Promise<SourceGraph> {
  const datasourceId = root.datasourceId;
  const metadata = scope.metadata(datasourceId);
  const sources = new Map<string, GraphSource>();
  const nodes = new Map<string, QuestionNode>();
  const columns = new Map<string, QuestionColumns>();
  const planned = new Map<string, PlanQuestion>();
  const visiting = new Set<string>(options.rootQuestionId ? [options.rootQuestionId] : []);
  // The longest chain under each question visited, whichever way it was reached first.
  const heights = new Map<string, number>();
  let started = 0;
  const tooDeep = () =>
    refuse(
      "invalid-query",
      `Questions are built on each other more than ${MAX_DEPTH} deep. Build this one on a question nearer its tables.`,
    );

  /** Looks up the data sources `ids` not looked up yet; one that does not exist is left out. */
  const loadSources = async (ids: Iterable<string>) => {
    for (const id of ids) {
      if (sources.has(id)) continue;
      const [row] = await scope.db
        .select({
          id: dataSources.id,
          name: dataSources.name,
          engine: dataSources.engine,
          settingsVersion: dataSources.settingsVersion,
          metadataGeneration: dataSources.metadataGeneration,
          grantsRevision: dataSources.grantsRevision,
        })
        .from(dataSources)
        .where(eq(dataSources.id, id));
      if (row === undefined) continue;
      await scope.checker.report?.access?.source(scope.checker, row);
      sources.set(id, {
        ...row,
        metadata: scope.metadata(id),
        usable: await scope.checker.hasAnyDataAccess(id),
      });
    }
  };
  const others = (id: string): OtherSource | undefined => sources.get(id);
  await loadSources([datasourceId]);

  /** Visits a question `depth` steps under the root, and returns the longest chain under it. */
  const visit = async (id: string, depth: number): Promise<number> => {
    // Reached again, perhaps by a longer way: those above it add that way's length to it.
    const known = heights.get(id);
    if (known !== undefined) return known;
    options.checkpoint?.();
    if (visiting.has(id)) {
      throw refuse(
        "invalid-query",
        "A question cannot be built on itself, directly or through others.",
      );
    }
    if (depth > MAX_DEPTH) throw tooDeep();
    started++;
    if (started > MAX_QUESTIONS) {
      throw refuse(
        "invalid-query",
        `This reads more than ${MAX_QUESTIONS} saved questions. Build it on fewer.`,
      );
    }
    const stored = await scope.stored(id);
    // One that does not exist and one the subject may not see read the same: a query that
    // names a question tells nothing of it.
    if (!stored || !(await scope.canViewQuestion(stored.row))) throw unknownQuestion();
    const row = stored.row;
    if (stored.trashed && options.trash !== "read") {
      if (!(await maySeeData(scope, row, options))) throw unknownQuestion();
      throw new NoviError("conflict", `This question reads “${row.name}”, which is in the trash.`, {
        details: { questionId: row.id },
      });
    }
    scope.checker.report?.access?.question(row.id, row.revision);
    visiting.add(id);
    let height = 0;
    for (const child of questionsRead(row.query)) {
      height = Math.max(height, 1 + (await visit(child, depth + 1)));
    }
    visiting.delete(id);
    if (depth + height > MAX_DEPTH) throw tooDeep();

    await loadSources([row.query.datasourceId, ...sourcesNamed(row.query)]);
    const own = sources.get(row.query.datasourceId);
    // Its data source is gone: nothing of it can be read.
    if (own === undefined) throw unknownQuestion();
    const node = await resolveNode(
      row,
      own.metadata,
      columns,
      asSource(options.resolve(own)),
      others,
      planned,
    );
    nodes.set(id, node);
    heights.set(id, height);
    columns.set(id, questionColumns(node));
    planned.set(id, {
      datasourceId: row.query.datasourceId,
      name: row.name,
      resolved: node.resolved,
    });
    return height;
  };

  for (const child of questionsRead(root)) await visit(child, 1);

  let resolved: ResolvedQuery | null = null;
  let reads: Reads = { tables: [], questions: [], bound: true };
  if (root.type === "structured") {
    await loadSources(sourcesNamed(root));
    const own = sources.get(datasourceId);
    resolved = await metadata.resolve(
      root,
      columns,
      options.rootScope,
      own === undefined ? {} : options.resolve(own),
      others,
    );
    reads = readsOf(resolved, datasourceId);
  } else {
    await metadata.load(requiredMetadata(root).tables);
  }

  // Only the sources it reads stay: one a join names that is not there is not read.
  const read = new Set<string>([datasourceId]);
  for (const node of nodes.values()) {
    read.add(node.row.query.datasourceId);
    for (const table of node.reads.tables) read.add(table.datasourceId);
  }
  for (const table of reads.tables) read.add(table.datasourceId);
  for (const id of [...sources.keys()]) if (!read.has(id)) sources.delete(id);
  scope.checker.report?.access?.requireSources(read);

  const graph: SourceGraph = {
    datasourceId,
    metadata,
    sources,
    combined: resolved !== null && isCombined({ datasourceId, root: resolved, questions: planned }),
    root: { query: root, resolved, reads },
    questions: nodes,
    readsNative:
      root.type === "native" ||
      [...nodes.values()].some((node) => node.row.query.type === "native"),
  };
  checkSize(graph);
  return graph;
}

/** The data sources other than its own whose tables a query's joins name, each once. */
function sourcesNamed(query: Query): string[] {
  if (query.type !== "structured") return [];
  return requiredMetadata(query).sources.map((source) => source.datasourceId);
}

/** The saved questions a graph reads, as the query library plans them. */
export function planQuestions(graph: SourceGraph): Map<string, PlanQuestion> {
  const questions = new Map<string, PlanQuestion>();
  for (const [id, node] of graph.questions) {
    questions.set(id, {
      datasourceId: node.row.query.datasourceId,
      name: node.row.name,
      resolved: node.resolved,
    });
  }
  return questions;
}

const unknownQuestion = () =>
  new NoviError(
    "not-found",
    "A saved question this reads does not exist, or you do not have access to it.",
  );

/** Whether the subject may see the data a saved question reads, as a run of it as saved would. */
async function maySeeData(
  scope: QueryScope,
  row: QuestionRow,
  options: GraphOptions,
): Promise<boolean> {
  try {
    const graph = await resolveSources(scope, row.query, {
      rootQuestionId: row.id,
      rootScope: "all",
      resolve: options.resolve,
      trash: "read",
    });
    return dataLevels.allows(lowestLevel(await inspectAccess(scope.checker, graph)), "view");
  } catch (error) {
    if (error instanceof NoviError) return false;
    throw error;
  }
}

/** The saved questions a query names, each once. */
function questionsRead(query: Query): string[] {
  return query.type === "structured" ? requiredMetadata(query).questions : [];
}

/** Options for resolving a question another reads: what it returns is read, and not only shown. */
export const asSource = (options: ResolveOptions): ResolveOptions => ({
  ...options,
  asSource: true,
});

async function resolveNode(
  row: QuestionRow,
  metadata: SourceMetadata,
  columns: ReadonlyMap<string, QuestionColumns>,
  options: ResolveOptions,
  others: (datasourceId: string) => OtherSource | undefined,
  planned: ReadonlyMap<string, PlanQuestion>,
): Promise<QuestionNode> {
  const query = row.query;
  if (query.type === "native") {
    // A native question's tags may name fields, whose metadata renders them.
    await metadata.load(requiredMetadata(query).tables);
    return {
      row,
      combined: false,
      resolved: null,
      columns: availableColumns(row),
      reads: { tables: [], questions: [], bound: true },
    };
  }
  const resolved = await metadata.resolve(query, columns, "all", options, others);
  const outputs = outputColumns(resolved);
  const conflict = builderConflict(row, outputs);
  // Authorize all the underlying reads before reporting the invalid name.
  if (conflict)
    resolved.diagnostics.push({
      severity: "error",
      path: "stages",
      code: "invalid-name",
      message: conflict,
    });
  return {
    row,
    combined: isCombined({ datasourceId: query.datasourceId, root: resolved, questions: planned }),
    resolved,
    columns: conflict ? [] : outputs,
    reads: readsOf(resolved, query.datasourceId),
  };
}

/**
 * What a resolved query of `datasourceId` reads directly: its source, each
 * stage's joins, and tables reached through keys, each with its data source.
 */
export function readsOf(resolved: ResolvedQuery, datasourceId: string): Reads {
  const reads: Reads = { tables: [], questions: [], bound: true };
  const add = (relation: ResolvedRelation) => {
    switch (relation.type) {
      case "table":
        reads.tables.push({
          datasourceId: relation.datasource?.id ?? datasourceId,
          schema: relation.table.schema,
          table: relation.table.table,
        });
        break;
      case "question":
        reads.questions.push(relation.questionId);
        break;
      case "missing":
        reads.bound = false;
        break;
      case "stage":
        break;
    }
  };
  add(resolved.source);
  // A failed link still names its table in a diagnostic. Never expose it
  // to a reader who could not follow that link if it worked.
  for (const target of resolved.refusedTargets ?? [])
    reads.tables.push({ link: true, datasourceId, schema: target.schema, table: target.name });
  for (const stage of resolved.stages) {
    for (const join of stage.joins) add(join.source);
    // Keys are followed from the query's own source, to a table of that source.
    for (const via of stage.via) {
      reads.tables.push({
        link: true,
        datasourceId,
        schema: via.table.schema,
        table: via.table.table,
      });
    }
  }
  return reads;
}

/** A table a graph reads, as its source's metadata loaded it; undefined when it was not found. */
export function graphTable(graph: SourceGraph, ref: SourceTableRef) {
  return graph.sources.get(ref.datasourceId)?.metadata.get(ref);
}

/**
 * Refuses a graph whose statement would be too large: every reference to a
 * question repeats its body in the statement, so the counts multiply along
 * a chain. Counts stop once past the limit.
 */
function checkSize(graph: SourceGraph): void {
  const bodies = new Map<string, number>();
  const tableReads = new Map<string, number>();
  const cap = (value: number, limit: number) => Math.min(value, limit + 1);
  // Questions come before those that read them, so each count is ready when needed.
  for (const [id, node] of graph.questions) {
    let questionCount = 1;
    let tableCount = node.reads.tables.length;
    for (const child of node.reads.questions) {
      questionCount = cap(questionCount + (bodies.get(child) ?? 0), MAX_QUESTION_READS);
      tableCount = cap(tableCount + (tableReads.get(child) ?? 0), MAX_TABLE_READS);
    }
    bodies.set(id, questionCount);
    tableReads.set(id, tableCount);
  }
  let questionCount = 0;
  let tableCount = graph.root.reads.tables.length;
  for (const child of graph.root.reads.questions) {
    questionCount = cap(questionCount + (bodies.get(child) ?? 0), MAX_QUESTION_READS);
    tableCount = cap(tableCount + (tableReads.get(child) ?? 0), MAX_TABLE_READS);
  }
  if (questionCount > MAX_QUESTION_READS || tableCount > MAX_TABLE_READS) {
    throw refuse(
      "invalid-query",
      "This question reads its saved questions and tables too many times over. Build it on fewer questions, or join each once.",
    );
  }
}

/** The error diagnostics of every structured query in the graph: the root's, then the first invalid question's. */
export function graphErrors(
  graph: SourceGraph,
): { diagnostics: Diagnostic[]; questionId: string | null } | null {
  const root = graph.root.resolved?.diagnostics.filter((d) => d.severity === "error") ?? [];
  if (root.length > 0) return { diagnostics: root, questionId: null };
  for (const [id, node] of graph.questions) {
    const errors = node.resolved?.diagnostics.filter((d) => d.severity === "error") ?? [];
    if (errors.length > 0) return { diagnostics: errors, questionId: id };
  }
  return null;
}

/**
 * The questions of a graph as `QuestionColumns`, each with its data source
 * and whether it is combined, for resolving what reads them.
 */
export function graphColumns(graph: SourceGraph): Map<string, QuestionColumns> {
  const columns = new Map<string, QuestionColumns>();
  for (const [id, node] of graph.questions) columns.set(id, questionColumns(node));
  return columns;
}

/** A question of a graph as what reads it knows it. */
const questionColumns = (node: QuestionNode): QuestionColumns => ({
  name: node.row.name,
  columns: node.columns,
  datasourceId: node.row.query.datasourceId,
  query: node.row.query,
  ...(node.combined ? { combined: true } : {}),
});
