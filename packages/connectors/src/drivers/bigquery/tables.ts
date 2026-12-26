import { timeOfKeys } from "../../main-time.ts";
import type { IntrospectedColumn, IntrospectedTable } from "../../types.ts";
import {
  countOf,
  flagOf,
  type JsonObject,
  listOf,
  objectOf,
  textOf,
  UnreadableAnswer,
} from "./json.ts";
import { baseTypeOf, type Field, readFields, temporalStorageOf } from "./types.ts";

/** A dataset, which is a schema to Novi. */
export interface Dataset {
  project: string;
  dataset: string;
}

/**
 * A dataset's name as a schema: `sales` in the project statements run in,
 * `other-project.sales` in another. A dataset's own name holds no dot.
 */
export const schemaName = (place: Dataset, own: string): string =>
  place.project === own ? place.dataset : `${place.project}.${place.dataset}`;

/** The dataset a schema's name means (`schemaName`). */
export function datasetOf(schema: string, own: string): Dataset {
  const dot = schema.lastIndexOf(".");
  return dot === -1
    ? { project: own, dataset: schema }
    : { project: schema.slice(0, dot), dataset: schema.slice(dot + 1) };
}

const KINDS: Readonly<Record<string, IntrospectedTable["kind"]>> = {
  VIEW: "view",
  MATERIALIZED_VIEW: "materialized-view",
  EXTERNAL: "external",
};

/** The pseudo-column of a table kept in parts by when its rows arrived. */
const ARRIVED = "_PARTITIONTIME";

/**
 * The columns people choose: each field, and for a record its fields by
 * their path (`device.category`), which are what is grouped and filtered by.
 * A list, and a record within a list, is one column of JSON.
 */
function columnsOf(fields: readonly Field[], path = "", missing = false): IntrospectedColumn[] {
  return fields.flatMap((field) => {
    const name = `${path}${field.name}`;
    // A field of a record that may be missing may be missing too.
    const nullable = missing || !field.required;
    if (field.type === "STRUCT" && !field.repeated) {
      return columnsOf(field.fields, `${name}.`, nullable);
    }
    return [
      {
        name,
        databaseType: field.databaseType,
        baseType: baseTypeOf(field),
        temporalStorage: temporalStorageOf(field),
        // A list is empty and never missing.
        nullable: field.repeated ? false : nullable,
        primaryKey: false,
        declaredPrimaryKey: false,
        position: 0,
        description: field.description,
      },
    ];
  });
}

/** What the table is kept in parts by, whether its queries must filter on it, and whether it is the time rows arrived. */
function partitioning(table: JsonObject): { key: string[]; required: boolean; arrived: boolean } {
  const byTime =
    table.timePartitioning === undefined ? undefined : objectOf(table.timePartitioning);
  const byRange = textOf(objectOf(table.rangePartitioning).field);
  const byFolder = objectOf(objectOf(table.externalDataConfiguration).hivePartitioningOptions);
  const required =
    flagOf(table.requirePartitionFilter) === true ||
    flagOf(byTime?.requirePartitionFilter) === true ||
    flagOf(byFolder.requirePartitionFilter) === true;
  if (byTime !== undefined) {
    const field = textOf(byTime.field);
    return { key: [field ?? ARRIVED], required, arrived: field === undefined };
  }
  const folders = listOf(byFolder.fields).flatMap((name) => textOf(name) ?? []);
  return { key: byRange === undefined ? folders : [byRange], required, arrived: false };
}

/** A sentence for whoever opens a table that BigQuery reads only with a filter. */
function filterNeeded(key: readonly string[]): string {
  const columns = key.map((name) => `“${name}”`).join(" or ");
  return `BigQuery reads this table only with a filter on ${columns || "the column it is kept in parts by"}.`;
}

/** A table BigQuery names whose columns Novi did not get, for `why`: a sync keeps what it has of it. */
export const unreadTable = (
  place: Dataset,
  name: string,
  own: string,
  why: string,
): IntrospectedTable => ({
  schema: schemaName(place, own),
  name,
  kind: "table",
  description: null,
  rowEstimate: null,
  columns: [],
  foreignKeys: [],
  partitionKey: [],
  sortKey: [],
  mainTime: null,
  unread: why,
});

/**
 * A table's resource (`tables.get`) as Novi lists it, one with no columns as
 * not read; undefined for one no query of Novi's can read: a view written in
 * BigQuery's legacy SQL, which GoogleSQL does not read. `own` is the project
 * statements run in.
 */
export function readTable(
  table: JsonObject,
  place: Dataset,
  name: string,
  own: string,
): IntrospectedTable | undefined {
  if (flagOf(objectOf(table.view).useLegacySql) === true) return undefined;
  const columns = columnsOf(readFields(table.schema));
  if (columns.length === 0) {
    return unreadTable(place, name, own, "BigQuery gives this table no columns.");
  }
  const { key, required, arrived } = partitioning(table);
  const clustered = listOf(objectOf(table.clustering).fields).flatMap(
    (field) => textOf(field) ?? [],
  );
  // Looked for before the arrival time joins the columns: that one is not the table's own, and the
  // newest rows have none yet.
  const mainTime = timeOfKeys(columns, key, clustered);
  if (arrived) {
    columns.push({
      name: ARRIVED,
      databaseType: "TIMESTAMP",
      baseType: "datetime",
      temporalStorage: "instant",
      // Rows that arrived in the last minutes have none yet.
      nullable: true,
      primaryKey: false,
      declaredPrimaryKey: false,
      position: 0,
      description: "When the row arrived, in UTC, cut to the part of the table it is kept in.",
    });
  }
  if (new Set(columns.map((column) => column.name)).size < columns.length) {
    throw new UnreadableAnswer("Two of its fields have one name.");
  }
  const constraints = objectOf(table.tableConstraints);
  const declared = new Set(listOf(objectOf(constraints.primaryKey).columns));
  columns.forEach((column, index) => {
    column.position = index;
    column.declaredPrimaryKey = declared.has(column.name);
  });
  const described = textOf(table.description);
  const says = [described, required ? filterNeeded(key) : undefined].filter(
    (sentence) => sentence !== undefined,
  );
  const kind = KINDS[textOf(table.type) ?? "TABLE"] ?? "table";
  return {
    schema: schemaName(place, own),
    name,
    kind,
    description: says.length === 0 ? null : says.join("\n"),
    // A view and an external table say none, or none that means anything.
    rowEstimate: kind === "view" || kind === "external" ? null : (countOf(table.numRows) ?? null),
    columns,
    foreignKeys: foreignKeysOf(constraints, own),
    partitionKey: key,
    sortKey: clustered,
    mainTime,
  };
}

/** The foreign keys of one column a table declares; BigQuery enforces none. */
function foreignKeysOf(constraints: JsonObject, own: string): IntrospectedTable["foreignKeys"] {
  return listOf(constraints.foreignKeys).flatMap((entry) => {
    const { referencedTable, columnReferences } = objectOf(entry);
    const target = objectOf(referencedTable);
    const [pair, ...more] = listOf(columnReferences).map(objectOf);
    const project = textOf(target.projectId);
    const dataset = textOf(target.datasetId);
    const table = textOf(target.tableId);
    const from = textOf(pair?.referencingColumn);
    const to = textOf(pair?.referencedColumn);
    if (more.length > 0 || !project || !dataset || !table || !from || !to) return [];
    return [
      {
        column: from,
        references: { schema: schemaName({ project, dataset }, own), table, column: to },
        enforced: false,
      },
    ];
  });
}
