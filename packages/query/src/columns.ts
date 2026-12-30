import type {
  BaseType,
  ColumnDecoding,
  ColumnExpr,
  ColumnInfo,
  FieldDisplay,
  FieldOrigin,
  FieldRef,
  MetadataProvider,
  QueryColumn,
  RelationInfo,
  TimeUnit,
} from "@novi/core";
import { keyClassification, typeFamily } from "@novi/core";
import { columnLabel, exprText, humanize } from "./display.ts";
import { fieldTransfer } from "./keys.ts";
import type { Binning, From, ResolvedExpr, ResolvedNamed, ScopeColumn } from "./resolved.ts";
import { columnType } from "./types.ts";

/**
 * Columns: the scope columns a stage can read, and the descriptions of the
 * columns a stage returns (`QueryColumn`s, as `describe()` gives them).
 */

/** A column of a table, as a stage sees it. */
export function tableColumn(
  info: ColumnInfo,
  relation: RelationInfo,
  from: From,
  ref: ColumnExpr,
  outputName: string,
  prefix?: string,
  datasourceId?: string,
): ScopeColumn {
  const field: FieldOrigin = { schema: relation.schema, table: relation.name, column: info.name };
  if (from.kind === "via") field.via = [...from.path];
  if (datasourceId !== undefined) field.datasourceId = datasourceId;
  return {
    ref,
    name: info.name,
    outputName,
    displayName: info.displayName,
    prefix,
    baseType: columnType(info),
    semanticType: info.semanticType,
    visibility: info.visibility,
    from,
    read: { type: "table", info },
    field,
    display: info.display ?? undefined,
  };
}

/** A column of a subquery (a saved question, or the stage before), read by position. */
export function describedColumn(
  description: QueryColumn,
  index: number,
  from: From,
  ref: ColumnExpr,
  outputName: string,
  prefix?: string,
  field: FieldOrigin | undefined = description.field,
): ScopeColumn {
  return {
    ref,
    name: description.name,
    outputName,
    displayName: description.displayName,
    prefix,
    baseType: description.baseType,
    semanticType: description.semanticType ?? null,
    visibility: "visible",
    from,
    read: { type: "position", index, description },
    field,
    display: description.display,
  };
}

/** Semantic types of values people group by, whatever their base type. */
const DIMENSION_SEMANTICS = new Set([
  "key",
  "foreign-key",
  "category",
  "name",
  "title",
  "email",
  "url",
  "image-url",
  "latitude",
  "longitude",
  "country",
  "region",
  "city",
  "postal-code",
  "created-at",
  "updated-at",
  "birth-date",
]);

/** Semantic types an aggregate of the column keeps: a sum of amounts is still an amount. */
const MEASURE_SEMANTICS = new Set(["currency", "percentage", "quantity", "score", "duration"]);

/**
 * Whether charts should group by a column or measure it: keys, foreign keys,
 * categories, text, booleans, and times are dimensions; other numbers are
 * measures.
 */
export function rawRole(
  baseType: BaseType,
  semanticType: string | null | undefined,
  info?: Pick<ColumnInfo, "primaryKey" | "foreignKey">,
): "dimension" | "measure" {
  if (semanticType && DIMENSION_SEMANTICS.has(semanticType)) return "dimension";
  if (info?.primaryKey || info?.foreignKey) return "dimension";
  return typeFamily(baseType) === "number" ? "measure" : "dimension";
}

/** Whether a column's values name rows, its own table's or another's: they are told apart and counted, not added up. */
export const isKey = ({ semanticType }: { semanticType?: string | null | undefined }): boolean =>
  semanticType === "key" || semanticType === "foreign-key";

/** The column an expression reads unchanged, truncated, or binned; undefined otherwise. */
export function underlyingColumn(expr: ResolvedExpr): ScopeColumn | undefined {
  if (expr.kind === "column") return expr.column;
  if (expr.kind === "custom") return underlyingColumn(expr.definition);
  if (expr.kind === "call" && (expr.fn.name === "time-bucket" || expr.fn.name === "bin")) {
    const arg = expr.args[0];
    return arg ? underlyingColumn(arg) : undefined;
  }
  return undefined;
}

/** The truncation unit and bins an expression applies, if it is a `time-bucket` or `bin`. */
function unitAndBinning(expr: ResolvedExpr): { unit?: TimeUnit; binning?: Binning } {
  if (expr.kind === "custom") return unitAndBinning(expr.definition);
  if (expr.kind !== "call") return {};
  if (expr.fn.name === "time-bucket") return { unit: expr.options.unit as TimeUnit };
  if (expr.fn.name === "bin" && expr.binning) return { binning: expr.binning };
  return {};
}

/** What a column passed through from a subquery says it is, kept as it travels. */
const passedThrough = (column: ScopeColumn): QueryColumn | undefined =>
  column.read.type === "position" ? column.read.description : undefined;

function withOptional(
  column: QueryColumn,
  extra: {
    semanticType?: string | null | undefined;
    unit?: TimeUnit | undefined;
    binning?: Binning | undefined;
    field?: FieldOrigin | undefined;
    display?: FieldDisplay | null | undefined;
    exactGrouping?: true | undefined;
    keyReading?: string | undefined;
    keyForm?: QueryColumn["keyForm"];
    databaseType?: string | undefined;
    additive?: boolean | undefined;
    calculated?: boolean | undefined;
  },
): QueryColumn {
  if (extra.calculated) column.calculated = true;
  if (extra.additive) column.additive = true;
  if (extra.semanticType) column.semanticType = extra.semanticType;
  if (extra.unit) column.unit = extra.unit;
  if (extra.binning) column.binning = extra.binning;
  if (extra.field) column.field = extra.field;
  if (extra.display) column.display = extra.display;
  if (extra.exactGrouping) column.exactGrouping = extra.exactGrouping;
  if (extra.keyReading) column.keyReading = extra.keyReading;
  if (extra.keyForm) column.keyForm = extra.keyForm;
  if (extra.databaseType) column.databaseType = extra.databaseType;
  return column;
}

/** The description of a grouping; an automatic one's by the unit it takes, where that is certain. */
export function describeBreakout(named: ResolvedNamed): QueryColumn {
  const column = underlyingColumn(named.expr);
  const { unit, binning } = unitAndBinning(named.expr);
  const guessed = named.expr.kind === "call" && named.expr.automatic?.certain === false;
  const through = column && passedThrough(column);
  const plain = column && !unit && !binning;
  return withOptional(
    {
      name: named.name,
      displayName: named.displayName ?? exprText(named.expr, { quote: true, taken: true }),
      baseType: named.expr.type,
      kind: "breakout",
      role: "dimension",
    },
    {
      semanticType: column?.semanticType,
      unit: guessed ? undefined : (unit ?? through?.unit),
      binning: binning ?? through?.binning,
      field: column?.field,
      display: column?.display,
      exactGrouping: plain ? through?.exactGrouping : undefined,
      keyReading: plain ? through?.keyReading : undefined,
      keyForm: plain ? through?.keyForm : undefined,
      databaseType: plain ? through?.databaseType : undefined,
      calculated: !column || through?.calculated,
    },
  );
}

/**
 * Whether a measure's value over several groups together is the sum of
 * their values: an additive aggregate (a sum, a count), or a function of
 * such measures that keeps it so (`FunctionDef.additive`: one added to or
 * subtracted from another).
 */
function addsUp(expr: ResolvedExpr, known: Map<ResolvedExpr, boolean> = new Map()): boolean {
  if (expr.kind === "custom") {
    // Each custom column is decided once, however often it is used.
    const decided = known.get(expr.definition);
    if (decided !== undefined) return decided;
    const answer = addsUp(expr.definition, known);
    known.set(expr.definition, answer);
    return answer;
  }
  if (expr.kind !== "call" || expr.fn.additive !== true) return false;
  return expr.fn.kind === "aggregate" || expr.args.every((arg) => addsUp(arg, known));
}

/** The description of an aggregation. */
export function describeAggregation(named: ResolvedNamed): QueryColumn {
  const expr = named.expr;
  let semanticType: string | undefined;
  let display: FieldDisplay | undefined;
  if (expr.kind === "call" && expr.fn.kind === "aggregate" && expr.args.length > 0) {
    const column = expr.args[0] ? underlyingColumn(expr.args[0]) : undefined;
    if (expr.fn.keepsMeaning === true && column) {
      const temporal = typeFamily(column.baseType) === "temporal";
      if (temporal || (column.semanticType && MEASURE_SEMANTICS.has(column.semanticType))) {
        semanticType = column.semanticType ?? undefined;
      }
      display = column.display;
    }
  }
  return withOptional(
    {
      name: named.name,
      displayName: named.displayName ?? exprText(named.expr),
      baseType: expr.type,
      kind: "aggregation",
      role: "measure",
    },
    { semanticType, display, additive: addsUp(expr) },
  );
}

/** The description of a column an unaggregated stage returns. */
export function describeField(
  name: string,
  expr: ResolvedExpr,
  displayName: string | undefined,
): QueryColumn {
  if (
    expr.kind === "custom" &&
    (expr.definition.kind === "column" || expr.definition.kind === "custom")
  )
    return describeField(name, expr.definition, displayName ?? humanize(expr.name));
  if (expr.kind === "column") {
    const column = expr.column;
    const through = passedThrough(column);
    const info = column.read.type === "table" ? column.read.info : undefined;
    return withOptional(
      {
        name,
        displayName:
          displayName ?? columnLabel({ displayName: column.displayName, prefix: column.prefix }),
        baseType: column.baseType,
        kind: through?.kind ?? "raw",
        role: through?.role ?? rawRole(column.baseType, column.semanticType, info),
      },
      {
        semanticType: column.semanticType,
        unit: through?.unit,
        binning: through?.binning,
        field: column.field,
        display: column.display,
        exactGrouping: through?.exactGrouping,
        keyReading: through?.keyReading,
        keyForm: through?.keyForm,
        databaseType: through?.databaseType,
        calculated: through?.calculated,
      },
    );
  }
  const column = underlyingColumn(expr);
  const { unit, binning } = unitAndBinning(expr);
  return withOptional(
    {
      name,
      displayName: displayName ?? (expr.kind === "custom" ? humanize(expr.name) : exprText(expr)),
      baseType: expr.type,
      kind: "raw",
      ...(!column ? { calculated: true as const } : {}),
      role: unit || binning ? "dimension" : rawRole(expr.type, column?.semanticType),
    },
    {
      semanticType: column?.semanticType,
      unit,
      binning,
      field: column?.field,
      display: column?.display,
    },
  );
}

/**
 * The column a key refers to: from the table's metadata, or, for a column of
 * a saved question or an earlier stage, from the field it comes from.
 */
export function foreignKeyOf(
  column: ScopeColumn,
  metadata: MetadataProvider,
): FieldRef | undefined {
  // A key leads within its own data source: one of another data source's table leads nowhere here.
  if (column.field?.datasourceId !== undefined) return undefined;
  if (column.read.type === "table") return column.read.info.foreignKey ?? undefined;
  const field = column.field;
  if (!field) return undefined;
  const table = metadata.table({ schema: field.schema, table: field.table });
  return table?.columns.find((info) => info.name === field.column)?.foreignKey ?? undefined;
}

interface TransferSource extends Pick<MetadataProvider, "keyTypes" | "table"> {
  checkedTransfer?: Partial<Record<BaseType, string>> | undefined;
}

/** What must hold for a column to serve as a key after loading.
 * An undeclared SQL output needs a check of every value at the source. */
function transferRule(column: QueryColumn, source: TransferSource): boolean | string | undefined {
  const origin = column.field;
  const field = origin && source.table(origin)?.columns.find((info) => info.name === origin.column);
  const stored = field ?? { baseType: column.baseType, databaseType: column.databaseType ?? null };
  const rule = keyClassification(stored, source.keyTypes);
  if (rule) {
    if (
      column.kind === "breakout" &&
      (rule.losesKeyOnGrouping || stored.baseType !== column.baseType)
    )
      return false;
    return field ? fieldTransfer(field, column.baseType, rule) : rule.keepsKeyOnTransfer;
  }
  if (!origin && !column.databaseType && column.kind === "raw" && !column.calculated)
    return source.checkedTransfer?.[column.baseType];
}

/** The name of the check an input needs, only for a key the rest compares. */
export function transferChecks(
  columns: readonly QueryColumn[],
  keys: ReadonlySet<string>,
  source: TransferSource,
) {
  if (keys.size === 0) return;
  return columns.map((column) => {
    if (!keys.has(column.name)) return undefined;
    const rule = transferRule(column, source);
    return typeof rule === "string" ? rule : undefined;
  });
}

/** A loaded type is evidence for a key only if this column passed its
 * source's check on this load. The estimate runs before any rows arrive. */
export function loadedColumns(
  columns: readonly QueryColumn[],
  loaded: readonly { databaseType: string; time?: ColumnDecoding["time"] }[],
  source: TransferSource & {
    exactTextGrouping?: true | undefined;
    kept?:
      | readonly { transferCheck?: string; spelling?: string; empty?: true; lossy?: boolean }[]
      | "estimate"
      | undefined;
  },
): QueryColumn[] {
  return columns.map((column, i) => {
    const rule = transferRule(column, source);
    const kept = source.kept === "estimate" ? undefined : source.kept?.[i];
    const lost = kept?.lossy === true;
    const exact =
      !lost &&
      (rule === true ||
        (typeof rule === "string" && (source.kept === "estimate" || kept?.transferCheck === rule)));
    // The same instant can have different stored encodings. Even two
    // lossless readings must agree on that encoding before a join.
    const keyReading =
      (column.baseType === "datetime" || loaded[i]?.time === "instant") && typeof rule === "string"
        ? rule
        : undefined;
    const origin = column.field;
    const storage =
      keyReading && origin
        ? source.table(origin)?.columns.find((info) => info.name === origin.column)?.temporalStorage
        : undefined;
    const keyForm: NonNullable<QueryColumn["keyForm"]> = {};
    if (storage) keyForm.storage = storage;
    if (kept?.spelling !== undefined) keyForm.spelling = kept.spelling;
    if (kept?.empty && rule) keyForm.empty = true;
    if (lost) keyForm.lost = true;
    return {
      ...column,
      ...(keyReading ? { keyReading } : {}),
      ...(Object.keys(keyForm).length ? { keyForm } : {}),
      exactGrouping: exact && column.baseType === "string" ? source.exactTextGrouping : undefined,
      databaseType: exact ? loaded[i]?.databaseType : undefined,
    };
  });
}
