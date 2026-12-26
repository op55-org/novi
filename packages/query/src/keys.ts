import type {
  ColumnInfo,
  KeyTypes,
  MetadataProvider,
  QueryColumn,
  TemporalStorage,
} from "@novi/core";
import { type KeyColumn, keyClassification, keyMatch } from "@novi/core";
import type { ScopeColumn } from "./resolved.ts";
import type { ScopeEntry } from "./scope.ts";
import { compatible } from "./types.ts";

/** Given for a missing or hidden link without disclosing whether its target exists. */
export const LINK_UNAVAILABLE =
  "This link is unavailable. Ask an administrator to check the data model.";

export { type KeyColumn, keyMatch } from "@novi/core";

/** The stored column behind a key. A bucket or a bin has lost its original values. */
export function keyField(column: ScopeColumn, metadata: MetadataProvider): ColumnInfo | undefined {
  if (column.read.type === "table") return column.read.info;
  const { description } = column.read;
  const field = column.field;
  if (!field || field.datasourceId !== undefined || description.unit || description.binning) return;
  const source = metadata
    .table({ schema: field.schema, table: field.table })
    ?.columns.find((info) => info.name === field.column);
  if (
    source &&
    description.kind === "breakout" &&
    (source.baseType !== description.baseType ||
      keyClassification(source, metadata.keyTypes)?.losesKeyOnGrouping)
  )
    return;
  return source;
}

function readsInstant(field: ColumnInfo, baseType: ColumnInfo["baseType"]) {
  const storage = field.temporalStorage;
  return storage &&
    (baseType === "datetime" || storage === "epoch-ms" || storage === "epoch-seconds")
    ? storage
    : undefined;
}

/** Loading a configured time compares instants only where that reading
 * preserves the stored key. Other fields keep their physical type. */
export function fieldTransfer(
  field: ColumnInfo,
  baseType: ColumnInfo["baseType"],
  rule: ReturnType<typeof keyClassification>,
) {
  const storage = readsInstant(field, baseType);
  if (storage) return rule?.timeChecks?.[storage];
  return field.baseType === baseType && rule?.keepsKeyOnTransfer;
}

/** A join needs only the comparison type and a name for a diagnostic. */
export type JoinColumn = KeyColumn & {
  displayName: string;
  /** Undefined for a query output without a stored field, null for a field using its default. */
  temporalStorage?: TemporalStorage | null;
  /** A known source reader can rule out a match before materialization. */
  transferable?: boolean;
  /** The stored representation behind a loaded time. */
  keyReading?: string | undefined;
  keyForm?: QueryColumn["keyForm"];
};

/** Identity projections keep their field. Native outputs and materialized
 * inputs have a reported storage type of their own. Absence of both is
 * never evidence that the author chose a conversion. */
export function joinColumn(
  column: ScopeColumn,
  metadata: MetadataProvider,
  combined: boolean,
): JoinColumn | "calculation" {
  const { baseType, displayName } = column;
  const output = column.read.type === "position" ? column.read.description : undefined;
  if (output?.calculated || output?.kind === "aggregation" || output?.unit || output?.binning)
    return "calculation";
  const field = keyField(column, metadata);
  // The first pass knows the local source's readers. Other inputs
  // supply their own proof when the plan resolves over loaded columns.
  if (combined) {
    const key: JoinColumn = { baseType, displayName, databaseType: null, transferable: true };
    if (column.field?.datasourceId === undefined && field && metadata.keyTypes) {
      const rule = fieldTransfer(field, baseType, keyClassification(field, metadata.keyTypes));
      key.transferable = !!rule;
      const storage = readsInstant(field, baseType);
      if (storage && typeof rule === "string") {
        key.keyReading = rule;
        key.keyForm = { storage };
      }
    }
    return key;
  }
  if (field) return field;
  const databaseType = output?.databaseType ?? null;
  if (
    output?.kind === "breakout" &&
    keyClassification(
      { baseType, databaseType, exactGrouping: output.exactGrouping },
      metadata.keyTypes,
    )?.losesKeyOnGrouping
  )
    return { baseType, displayName, databaseType: null };
  // A calendar field configured as an epoch arrives in the input
  // table as an instant. Compare it in that physical type.
  return {
    baseType: output?.keyReading ? "datetime" : baseType,
    databaseType,
    displayName,
    keyReading: output?.keyReading,
    keyForm: output?.keyForm,
  };
}

/** Whether the values of the two sides are known to be written apart. No
 * spelling is that of a type with one alone, such as a day. A side that
 * holds no value is not written at all, so it cannot differ. */
function writtenApart(left: JoinColumn["keyForm"], right: JoinColumn["keyForm"]) {
  if (left?.empty || right?.empty) return false;
  return (left?.spelling ?? "") !== (right?.spelling ?? "");
}

/** Scope and resolution distinguish an author's calculation from an
 * unknown column. Only the former uses expression compatibility. */
export function joinFits(
  left: Pick<ScopeEntry, "baseType" | "stored">,
  right: Pick<ScopeEntry, "baseType" | "stored">,
  types?: KeyTypes,
) {
  if (left.stored === "calculation" || right.stored === "calculation")
    return compatible(left.baseType, right.baseType);
  if (left.stored?.transferable === false || right.stored?.transferable === false) return false;
  if (left.stored?.keyForm?.lost || right.stored?.keyForm?.lost) return false;
  if (writtenApart(left.stored?.keyForm, right.stored?.keyForm)) return false;
  if (
    left.stored?.keyReading !== right.stored?.keyReading &&
    !(
      left.stored?.transferable &&
      right.stored?.transferable &&
      (!left.stored.keyReading || !right.stored.keyReading)
    )
  )
    return false;
  if (
    !types &&
    left.stored?.transferable &&
    right.stored?.transferable &&
    left.baseType === "datetime" &&
    right.baseType === "datetime"
  )
    return true;
  return !!(left.stored && right.stored && keyMatch(left.stored, right.stored, types));
}

/** Explain only what the source or the actual load established about a failed pair. */
export function joinRefusal(left: JoinColumn, right: JoinColumn, a: string, b: string) {
  const message = `${a} and ${b} cannot be matched exactly.`;
  if (left.keyForm?.lost || right.keyForm?.lost) {
    const side = left.keyForm?.lost ? `left column ${a}` : `right column ${b}`;
    return `${message} Some stored values in the ${side} could not be loaded in one exact format. Check the values and their format at the source.`;
  }
  const unit = (form: JoinColumn["keyForm"]) =>
    form?.storage === "epoch-ms"
      ? "milliseconds"
      : form?.storage === "epoch-seconds"
        ? "seconds"
        : "date and time text";
  if (left.keyReading !== right.keyReading && left.keyForm?.storage && right.keyForm?.storage)
    return `${message} The left column stores ${unit(left.keyForm)} and the right stores ${unit(right.keyForm)}. Choose columns with the same time format.`;
  if (writtenApart(left.keyForm, right.keyForm))
    return `${message} The stored time formats differ. Use the same spelling on both sides.`;
  return `${message} Convert one side in a custom column before joining.`;
}
