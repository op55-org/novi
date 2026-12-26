import type { NoviError } from "@novi/core";
import { unavailable } from "../../errors.ts";
import type { IntrospectedTable, IntrospectOptions } from "../../types.ts";
import { ServiceError } from "./failures.ts";
import { countOf, type JsonObject, listOf, objectOf, textOf, UnreadableAnswer } from "./json.ts";
import { CATALOG_SOCKETS, pathOf, type Rest } from "./rest.ts";
import { type Dataset, datasetOf, readTable, schemaName, unreadTable } from "./tables.ts";
import { PageTokens } from "./tokens.ts";

/**
 * The tables there are to read (`datasets.list`, `tables.list`,
 * `tables.get`), which run no statement and are not billed.
 *
 * A listing that ends says it covered everything, and what it left out is
 * taken to be gone: so an answer that is not a page of the list asked for,
 * a count of its items that is not how many it lists,
 * a page that leads back to one before it, and a location BigQuery could
 * not reach all fail it. One table that BigQuery names and does not describe
 * is listed as not read (`IntrospectedTable.unread`), and the listing goes
 * on.
 */

/** Tables described before they are handed over. */
const TABLES_PER_PAGE = 48;
/** Names asked for at once: the most the reference says a page holds is by size. */
const NAMES_PER_PAGE = "1000";
/**
 * The most names of a dataset's tables held at once, or about twice that
 * while they are gathered. BigQuery promises no order, so a dataset of more
 * is listed once for each part of its names, in order.
 */
const NAMES_HELD = 10_000;

/** The reasons BigQuery refuses to describe one table for, which say nothing of the others. */
const OF_ONE_TABLE: ReadonlySet<string> = new Set([
  "accessDenied",
  "badRequest",
  "invalid",
  "policyViolation",
]);

/** The kind each list says it is. */
const LISTS = {
  datasets: "bigquery#datasetList",
  tables: "bigquery#tableList",
} as const;

export interface CatalogOptions {
  rest: Rest;
  /** The project statements run in, and those listed besides it. */
  project: string;
  others: readonly string[];
  /** Where statements run, where that is fixed: only what is kept there is offered. */
  location: string | undefined;
  /** A failure of a request about `project`, in words. */
  failure(error: unknown, project: string, signal: AbortSignal | undefined): NoviError;
  /** The most names held at once; `NAMES_HELD` when absent. */
  namesHeld?: number;
}

/** A request about `project` that failed, for `why`: its words name the project. */
class Failed extends Error {
  readonly project: string;
  readonly why: unknown;
  constructor(project: string, why: unknown) {
    super("A request about the catalog failed.");
    this.project = project;
    this.why = why;
  }
}

const sameText = (one: string | undefined, other: string): boolean =>
  one?.toLowerCase() === other.toLowerCase();

export class Catalog {
  readonly #options: CatalogOptions;
  readonly #namesHeld: number;

  constructor(options: CatalogOptions) {
    this.#options = options;
    this.#namesHeld = options.namesHeld ?? NAMES_HELD;
  }

  /** Finds a project, which with no dataset to read answers with none. */
  async reach(project: string): Promise<void> {
    const pages = this.#pages("datasets", pathOf("projects", project, "datasets"), project, "1");
    try {
      await pages.next();
      await pages.return(undefined);
    } catch (error) {
      throw this.#said(error, undefined);
    }
  }

  /** The datasets of every project read, in the order of their schemas' names. */
  async datasets(signal?: AbortSignal): Promise<Dataset[]> {
    try {
      return await this.#datasets(signal);
    } catch (error) {
      throw this.#said(error, signal);
    }
  }

  /** The tables of the schemas asked for, a page at a time (`Connection.introspect`). */
  async *tables(options: IntrospectOptions): AsyncGenerator<IntrospectedTable[]> {
    try {
      yield* this.#tables(options);
    } catch (error) {
      throw this.#said(error, options.signal);
    }
  }

  async #datasets(signal: AbortSignal | undefined): Promise<Dataset[]> {
    const { project, others, location } = this.#options;
    const found = new Map<string, Dataset>();
    for (const each of [project, ...others]) {
      const path = pathOf("projects", each, "datasets");
      for await (const items of this.#pages("datasets", path, each, NAMES_PER_PAGE, signal)) {
        for (const item of items) {
          const place = { project: each, dataset: datasetIn(item, each) };
          const at = textOf(item.location);
          // A statement runs in one location and reads only what is kept there.
          const here =
            location === undefined ||
            (at === undefined ? await this.#isHere(place, signal) : sameText(at, location));
          if (here) found.set(schemaName(place, project), place);
        }
      }
    }
    return inOrder(found);
  }

  async *#tables(options: IntrospectOptions): AsyncGenerator<IntrospectedTable[]> {
    const { project, location } = this.#options;
    const { after, signal, schemas } = options;
    const places =
      schemas === undefined
        ? await this.#datasets(signal)
        : inOrder(new Map(schemas.map((schema) => [schema, datasetOf(schema, project)])));
    for (const place of places) {
      const schema = schemaName(place, project);
      const reached = after?.schema ?? "";
      if (schema < reached) continue;
      // Named by the settings and not listed, a dataset may be kept anywhere.
      if (schemas !== undefined && location !== undefined && !(await this.#isHere(place, signal))) {
        continue;
      }
      let from = schema === reached ? (after?.name ?? "") : "";
      for (let more = true; more; ) {
        const part = await this.#namesAfter(place, from, signal);
        for (let at = 0; at < part.names.length; at += TABLES_PER_PAGE) {
          const page = await eachOf(part.names.slice(at, at + TABLES_PER_PAGE), (name) =>
            this.#table(place, name, signal),
          );
          const tables = page.filter((table) => table !== undefined);
          if (tables.length > 0) yield tables;
        }
        from = part.names.at(-1) ?? from;
        more = part.more;
      }
    }
  }

  /**
   * The names of a dataset's tables after `from`, in order: as many as are
   * held at once, and whether there are more. None where the dataset is no
   * longer there.
   */
  async #namesAfter(
    place: Dataset,
    from: string,
    signal: AbortSignal | undefined,
  ): Promise<{ names: string[]; more: boolean }> {
    const names: string[] = [];
    let more = false;
    const keepFirst = () => {
      // Counted twice, one name would stand for another that the listing left out.
      if (new Set(names).size < names.length) {
        throw new UnreadableAnswer("A listing names a table twice.");
      }
      names.sort();
      if (names.length > this.#namesHeld) {
        names.length = this.#namesHeld;
        more = true;
      }
    };
    const path = pathOf("projects", place.project, "datasets", place.dataset, "tables");
    try {
      for await (const items of this.#pages(
        "tables",
        path,
        place.project,
        NAMES_PER_PAGE,
        signal,
      )) {
        for (const item of items) {
          const { projectId, datasetId, tableId } = objectOf(item.tableReference);
          const name = textOf(tableId);
          if (
            name === undefined ||
            !sameText(textOf(projectId), place.project) ||
            textOf(datasetId) !== place.dataset
          ) {
            throw new UnreadableAnswer("A listing names a table of another dataset.");
          }
          if (name > from) names.push(name);
        }
        if (names.length >= 2 * this.#namesHeld) keepFirst();
      }
    } catch (error) {
      if (refusedAs(error, "notFound")) return { names: [], more: false };
      throw error;
    }
    keepFirst();
    return { names, more };
  }

  /** The items of a list, page by page, to its end. */
  async *#pages(
    list: keyof typeof LISTS,
    path: string,
    project: string,
    maxResults: string,
    signal?: AbortSignal,
  ): AsyncGenerator<JsonObject[]> {
    const tokens = new PageTokens();
    let pageToken: string | undefined;
    let listed = 0;
    /** How many items there are in all, where a page says (`tables.list` does). */
    let total: number | undefined;
    do {
      const page = await this.#ask({ path, query: { maxResults, pageToken }, signal }, project);
      if (page.kind !== LISTS[list]) {
        throw new UnreadableAnswer("The answer is not the list that was asked for.");
      }
      // Said beside the names it could list: taken for all there are, the rest would be dropped.
      if (listOf(page.unreachable).length > 0) {
        throw unavailable(
          "BigQuery could not list the datasets of one of its locations just now. Try again in a moment.",
        );
      }
      const items = listOf(page[list]).map(objectOf);
      listed += items.length;
      pageToken = textOf(page.nextPageToken);
      if (pageToken !== undefined) tokens.take(pageToken);
      const said = countOf(page.totalItems);
      const changed = said !== undefined && total !== undefined && said !== total;
      total ??= said;
      // Taken for all there are, fewer would have a sync retire the rest.
      if (changed || (pageToken === undefined && total !== undefined && total !== listed)) {
        throw new UnreadableAnswer("A listing says there are more items than it lists, or fewer.");
      }
      yield items;
    } while (pageToken !== undefined);
  }

  /** Whether a dataset is kept where statements run; false for one that is not there. */
  async #isHere(place: Dataset, signal: AbortSignal | undefined): Promise<boolean> {
    const { project } = place;
    try {
      const about = await this.#ask(
        { path: pathOf("projects", project, "datasets", place.dataset), signal },
        project,
      );
      const at = textOf(about.location);
      if (datasetIn(about, project) !== place.dataset || at === undefined) {
        throw new UnreadableAnswer("The answer is not about the dataset, or not where it is kept.");
      }
      return this.#options.location === undefined || sameText(at, this.#options.location);
    } catch (error) {
      if (refusedAs(error, "notFound")) return false;
      throw error;
    }
  }

  /**
   * A table as BigQuery describes it, or as one not read where it refuses to
   * or says what Novi cannot read; undefined for one dropped since it was
   * listed, or that no query of Novi's can read.
   */
  async #table(
    place: Dataset,
    name: string,
    signal: AbortSignal | undefined,
  ): Promise<IntrospectedTable | undefined> {
    const { project, dataset } = place;
    try {
      const path = pathOf("projects", project, "datasets", dataset, "tables", name);
      const table = await this.#ask({ path, signal }, project);
      const { projectId, datasetId, tableId } = objectOf(table.tableReference);
      if (
        !sameText(textOf(projectId), project) ||
        textOf(datasetId) !== dataset ||
        textOf(tableId) !== name
      ) {
        throw new UnreadableAnswer("The answer is about another table.");
      }
      return readTable(table, place, name, this.#options.project);
    } catch (error) {
      if (refusedAs(error, "notFound")) return undefined;
      const why = signal?.aborted ? undefined : this.#ofTheTable(error, project);
      if (why === undefined) throw error;
      return unreadTable(place, name, this.#options.project, why);
    }
  }

  /** Why one table could not be read, in words to show; undefined for a failure that is not the table's own. */
  #ofTheTable(error: unknown, project: string): string | undefined {
    const why = error instanceof Failed ? error.why : error;
    if (why instanceof UnreadableAnswer) {
      return `BigQuery describes this table in a way Novi cannot read. ${why.message}`;
    }
    // The words of a refusal are BigQuery's, or Novi's own: without a secret, and bounded.
    return why instanceof ServiceError && OF_ONE_TABLE.has(why.reason)
      ? this.#options.failure(why, project, undefined).message
      : undefined;
  }

  async #ask(
    request: {
      path: string;
      query?: Record<string, string | undefined>;
      signal: AbortSignal | undefined;
    },
    project: string,
  ): Promise<JsonObject> {
    try {
      return await this.#options.rest.json("catalog", {
        method: "GET",
        scope: "read",
        again: "safe",
        ...request,
      });
    } catch (error) {
      throw new Failed(project, error);
    }
  }

  /** A failure on its way out, in words. */
  #said(error: unknown, signal: AbortSignal | undefined): unknown {
    const { failure, project } = this.#options;
    if (error instanceof Failed) return failure(error.why, error.project, signal);
    return error instanceof UnreadableAnswer ? failure(error, project, signal) : error;
  }
}

/** The dataset an item of a project's list, or its own resource, is about. */
function datasetIn(item: JsonObject, project: string): string {
  const { projectId, datasetId } = objectOf(item.datasetReference);
  const dataset = textOf(datasetId);
  if (dataset === undefined || !sameText(textOf(projectId), project)) {
    throw new UnreadableAnswer("The answer is about a dataset of another project, or none.");
  }
  return dataset;
}

/** Whether BigQuery refused a request for `reason`. */
const refusedAs = (error: unknown, reason: string): boolean =>
  error instanceof Failed && error.why instanceof ServiceError && error.why.reason === reason;

/** The datasets in the order of their schemas' names, as a listing goes and is gone on with. */
const inOrder = (places: ReadonlyMap<string, Dataset>): Dataset[] =>
  [...places.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, place]) => place);

/** `work` for each of `items`, a few at once, the results in the items' order. */
async function eachOf<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < items.length && !failed) {
      const index = next++;
      try {
        results[index] = await work(items[index] as T);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CATALOG_SOCKETS, items.length) }, worker));
  return results;
}
