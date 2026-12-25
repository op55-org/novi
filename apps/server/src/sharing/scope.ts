import type { ColumnInfo, Publication, RelationInfo } from "@novi/core";
import { sameExpr } from "@novi/query";
import type { AccessChecker } from "../access/checker.ts";
import type { QuestionRow } from "../content/items.ts";
import type { Executor } from "../db/database.ts";
import { knownColumns, reservations } from "../db/result-columns.ts";
import { publishedColumns } from "../pipeline/native-names.ts";
import { digestOf } from "../pipeline/readings.ts";
import { QueryScope, type StoredQuestion } from "../pipeline/scope.ts";

/**
 * A column as a public page knows it. Its profile is made from every row of
 * its table, those the page does not show among them, and what is chosen
 * from one (a unit of time, a width of bins) tells of them: none goes out.
 */
const unprofiled = (column: ColumnInfo): ColumnInfo => ({ ...column, fingerprint: null });

/** What the visitors of a page under review will be told, before it has a copy. */
export class ReviewedScope extends QueryScope {
  readonly #reviewer: QueryScope;
  constructor(reviewer: QueryScope) {
    super(reviewer.db, reviewer.checker);
    this.#reviewer = reviewer;
  }
  override project(_id: string, relation: RelationInfo): RelationInfo {
    return { ...relation, columns: relation.columns.map(unprofiled) };
  }
  /** As the reviewer's holds it, with the columns observed for the review. */
  override stored(id: string): Promise<StoredQuestion | undefined> {
    return this.#reviewer.stored(id);
  }
}

/** Substitute the publication's graph at the pipeline's saved-question boundary. Never fall through to live questions. */
export class PublishedScope extends QueryScope {
  readonly #rows = new Map<string, QuestionRow>();
  readonly #copy: Publication;
  constructor(db: Executor, checker: AccessChecker, copy: Publication) {
    super(db, checker);
    this.#copy = copy;
    for (const { id, revision, snapshot } of copy.questions) {
      const { query } = snapshot;
      this.#rows.set(id, {
        ...snapshot,
        id,
        revision,
        queryType: query.type,
        datasourceId: query.datasourceId,
        sortKey: "",
        createdBy: null,
        updatedBy: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        archivedAt: null,
        archivedBy: null,
        depth: null,
        builtOn: null,
        readTables: null,
        readsBasis: null,
      });
    }
  }
  override confirmed(id: string): readonly string[] {
    return this.#copy.version === 2 ? (this.#copy.outputs[id] ?? []) : [];
  }
  override project(id: string, relation: RelationInfo): RelationInfo {
    const fields = new Map(relation.columns.map((c) => [c.name, c]));
    const approved = this.#copy.version === 2 ? this.#copy.inputs[id] : undefined;
    return {
      ...relation,
      columns: (approved ?? []).flatMap(({ name, visible }) => {
        const column = fields.get(name);
        if (!column) return [];
        const known = unprofiled(column);
        return [visible ? known : { ...known, visibility: "hidden" as const }];
      }),
    };
  }
  override async stored(id: string): Promise<StoredQuestion | undefined> {
    const row = this.#rows.get(id);
    if (!row) return undefined;
    // Only the columns of this exact SQL are live. Keep the published query,
    // placement and revision even when the saved question moved or was edited.
    if (row.query.type === "native") {
      const live = await super.stored(id);
      // The signed-in result may already have been stale when the link
      // was reviewed. Prefer the observation made for the review until
      // another signed-in reading changes what the saved question knows.
      if (
        live &&
        sameExpr(row.query, live.row.query) &&
        Array.isArray(live.row.resultColumns) &&
        live.row.resultColumns.length &&
        this.#copy.version === 2 &&
        this.#copy.remembered[id] !== digestOf(live.row.resultColumns)
      ) {
        row.resultColumns = publishedColumns(
          knownColumns(row.resultColumns),
          live.row.resultColumns,
          this.confirmed(id),
        );
      }
      // A copy can outlive an edit of the live SQL. Even then it must not
      // give a retired key to another output of the published statement.
      if (live) {
        const retired = new Set(reservations(live.row.resultColumns));
        if (retired.size)
          row.resultColumns = knownColumns(row.resultColumns).filter(
            (c) => !retired.has(digestOf(c.name)),
          );
      }
    }
    return { row, trashed: false };
  }
  override async canViewQuestion(row: QuestionRow) {
    return this.#rows.get(row.id) === row;
  }
}
