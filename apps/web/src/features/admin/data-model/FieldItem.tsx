import {
  type Field,
  type FieldEdit,
  type FieldRef,
  type FieldVisibility,
  type KeyTypes,
  metadataRoutes,
  type TemporalStorage,
  typeFamily,
} from "@novi/core";
import { databaseName, keyMatch } from "@novi/query";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { useListParts, useTables } from "../../../api/index.ts";
import { formatDate, formatDateTime } from "../../../i18n/format.ts";
import { locale, t } from "../../../i18n/index.ts";
import {
  Badge,
  Button,
  Combobox,
  IconButton,
  listEnd,
  Select,
  Skeleton,
} from "../../../ui/index.ts";

import { EditedMark, InlineText, SaveError } from "./controls.tsx";
import { type FieldChange, keyOf } from "./edits.ts";
import { FieldDisplayEditor, hasDisplayChoices } from "./FieldDisplayEditor.tsx";
import { type Property, shownOf, useFieldProperties, usePendingSaves } from "./saves.tsx";
import {
  hidingNote,
  meaningChoices,
  NO_MEANING,
  NOT_TIME,
  storageChoices,
  storagesFor,
  visibilityChoices,
} from "./words.ts";

/**
 * One field of a table: its name and what it means, where it is shown,
 * and, opened, its description, the key it points to, how its values are
 * written, how it stores times, and what a sample of it showed. Each is
 * labelled and nothing more: what they mean is in the documentation.
 */

export interface FieldItemProps {
  keyTypes: KeyTypes | undefined;
  unusable: boolean | undefined;
  field: Field;
  /** The table it is in. */
  tableId: string;
  /** The data source it is of, whose tables a key may point to. */
  datasourceId: string;
}

/** The properties shown only when the row is open. */
const CLOSED: readonly FieldEdit[] = ["description", "foreignKey", "display", "temporalStorage"];

export function FieldItem({ field, tableId, datasourceId, keyTypes, unusable }: FieldItemProps) {
  const property = useFieldProperties(field, tableId);
  const [open, setOpen] = useState(false);
  const id = useId();
  const named = { field: field.displayName };
  const displayName = property("displayName", t("Display name of {field}", named));
  const meaning = property("semanticType", t("Meaning of {field}", named));
  const visibility = property("visibility", t("Where {field} is shown", named));
  const description = property("description", t("Description of {field}", named));
  const meaningShown = shownOf(field.semanticType, meaning.pending);
  // A change in the closed part of the row that failed shows under the row while it is closed.
  const failedInside = usePendingSaves().filter(
    ({ target, status, property }) =>
      target.kind === "field" &&
      target.id === field.id &&
      status === "failed" &&
      (CLOSED as readonly string[]).includes(property),
  );

  return (
    <li className="dm-field" data-visibility={field.visibility}>
      <div className="dm-field__row">
        <div className="dm-field__name">
          <InlineText
            value={field.displayName}
            pending={displayName.pending}
            label={t("Display name of the field {name}", { name: field.name })}
            look="name"
            requiredMessage={t("A field needs a name people read.")}
            maxLength={255}
            describedBy={`${id}-db`}
            onSave={(text) => displayName.save({ displayName: text }, text)}
          />
          <p className="dm-field__db" id={`${id}-db`}>
            <code>{field.name}</code>
            <span className="dm-field__type">{field.databaseType}</span>
            {unusable ? <Badge>{t("Check link")}</Badge> : null}
            {field.primaryKey ? <Badge>{t("Primary key")}</Badge> : null}
          </p>
          <EditedMark property={displayName} />
        </div>
        <div className="dm-field__cell">
          <Combobox
            size="compact"
            aria-label={meaning.what}
            value={meaningShown ?? NO_MEANING}
            onValueChange={(value) => {
              const next = value === NO_MEANING ? null : value;
              meaning.save({ semanticType: next }, next);
            }}
            options={meaningChoices(meaningShown)}
            searchLabel={t("Search meanings")}
            emptyText={t("No meaning matches.")}
          />
          <EditedMark property={meaning} />
          <SaveError save={meaning.pending} />
        </div>
        <div className="dm-field__cell">
          <Select
            size="compact"
            aria-label={visibility.what}
            value={shownOf(field.visibility, visibility.pending)}
            onValueChange={(value) => {
              const next = value as FieldVisibility;
              visibility.save(
                { visibility: next },
                next,
                next === "hidden" ? hidingNote() : undefined,
              );
            }}
            options={visibilityChoices()}
          />
          <EditedMark property={visibility} />
          <SaveError save={visibility.pending} />
        </div>
        <IconButton
          className="dm-field__toggle ui-list-target ui-list-square"
          size="compact"
          variant="quiet"
          icon={<ChevronDown />}
          label={
            open
              ? t("Less about {field}", { field: field.displayName })
              : t("More about {field}", { field: field.displayName })
          }
          aria-expanded={open}
          aria-describedby={unusable ? `${id}-db` : undefined}
          aria-controls={`${id}-more`}
          data-open={open ? "" : undefined}
          onClick={() => setOpen(!open)}
        />
      </div>
      {!open && failedInside.length > 0 ? (
        <div className="dm-field__unsaved">
          {failedInside.map((pending) => (
            <SaveError key={pending.property} save={pending} />
          ))}
        </div>
      ) : null}
      {open ? (
        <div className="dm-field__more" id={`${id}-more`}>
          <PropertyPart label={t("Description")} property={description}>
            <InlineText
              value={field.description ?? ""}
              pending={description.pending}
              label={description.what}
              multiline
              placeholder={t("What this field holds, in a sentence")}
              onSave={(text) => description.save({ description: text === "" ? null : text }, text)}
            />
          </PropertyPart>
          <ForeignKey
            keyTypes={keyTypes}
            datasourceId={datasourceId}
            field={field}
            tableId={tableId}
          />
          {hasDisplayChoices(field) ? <DisplayProperty field={field} tableId={tableId} /> : null}
          <StorageProperty field={field} tableId={tableId} />
          <Sample field={field} />
        </div>
      ) : null}
    </li>
  );
}

/**
 * A part of an opened field: its label (left out where its control brings
 * its own) and the mark of an edit.
 */
function PropertyPart({
  label,
  property,
  children,
}: {
  label?: string;
  property?: Property<FieldChange>;
  children: ReactNode;
}) {
  return (
    <div className="dm-property">
      {label || property?.edited ? (
        <div className="dm-property__head">
          {label ? <span className="dm-label">{label}</span> : null}
          {property ? <EditedMark property={property} /> : null}
        </div>
      ) : null}
      {children}
    </div>
  );
}

/** A key's value in its select: the column it points to. */
const refValue = (ref: Pick<FieldRef, "schema" | "table" | "column">) =>
  JSON.stringify([ref.schema, ref.table, ref.column]);

/** A table's value in the first step of a key's choice: where it is. */
const placeValue = (place: { schema: string | null; name: string }) =>
  JSON.stringify([place.schema, place.name]);

/** How many tables one part of the choice of a key's table lists. */
const KEY_TABLES_PART = 50;

/**
 * What a field points to, chosen in two steps: the table, searched on the
 * server, then any active column the field matches exactly. A single
 * match is selected with its table. Keep the edit's starting values
 * while the choice of a table waits for its columns.
 */
function ForeignKey({
  keyTypes,
  datasourceId,
  field,
  tableId,
}: Pick<FieldItemProps, "keyTypes" | "datasourceId" | "field" | "tableId">) {
  const what = t("What {field} points to", { field: field.displayName });
  const property = useFieldProperties(field, tableId)("foreignKey", what);
  const { pending } = property;
  const shown = shownOf(keyOf(field), pending);
  // A table chosen whose key is not chosen yet.
  const [chosen, setChosen] = useState<{
    schema: string | null;
    name: string;
    field: Field;
  } | null>(null);
  const started = useFieldProperties(chosen?.field ?? field, tableId)("foreignKey", what);
  const commit = (next: FieldRef | null) =>
    started.save(
      {
        foreignKey: next,
        // A field that points to another table's key is a foreign key.
        ...(next !== null && field.semanticType !== "foreign-key"
          ? { semanticType: "foreign-key" }
          : {}),
      },
      next,
    );
  const place = chosen ?? (shown ? { schema: shown.schema, name: shown.table } : null);
  const [search, setSearch] = useState("");

  const found = useListParts(
    metadataRoutes.tableList,
    {
      params: { id: datasourceId },
      query: { limit: KEY_TABLES_PART },
    },
    (answer) => answer.tables,
    { search },
  );
  const [entry] = useTables(
    place ? [{ datasourceId, schema: place.schema, table: place.name }] : [],
  );
  const target = entry?.data ?? undefined;
  const keys = target?.fields.filter((key) => key.active && !!keyMatch(field, key, keyTypes)) ?? [];
  const targetField =
    shown && !chosen ? target?.fields.find((f) => f.name === shown.column) : undefined;
  const declared =
    field.foreignKey?.declaredBy === "database" && !field.edited?.includes("foreignKey");
  const reason =
    !shown || chosen || !entry?.isSuccess
      ? null
      : !target
        ? t("The table is missing.")
        : !targetField
          ? t("The column is missing.")
          : !keyMatch(field, targetField, keyTypes)
            ? t("Their stored values cannot be matched exactly.")
            : null;

  const tableOptions = [
    ...(search.trim() || found.isPending || found.firstError
      ? []
      : [{ value: "", label: t("Nothing") }]),
    ...found.items.map((candidate) => ({
      value: placeValue(candidate),
      label: candidate.displayName,
      description: databaseName(candidate),
      group: candidate.schema ?? undefined,
      keywords: candidate.name,
    })),
  ];
  const keyOptions = keys.map((key) => ({
    value: refValue({
      schema: target?.schema ?? null,
      table: target?.name ?? "",
      column: key.name,
    }),
    label: key.displayName,
    keywords: key.name,
  }));
  // A table with one key is chosen with it: there is nothing more to choose.
  const only = chosen && keys.length === 1 && target ? keys[0] : undefined;
  useEffect(() => {
    if (!only || !target) return;
    setChosen(null);
    commit({ schema: target.schema, table: target.name, column: only.name });
  }, [only]);
  if (declared && !pending && shown && targetField && !reason) {
    const targetText = `${target?.displayName ?? shown.table} → ${targetField.displayName}`;
    return (
      <PropertyPart label={t("Points to")}>
        <p className="dm-text">{t("{target}, declared by the database", { target: targetText })}</p>
      </PropertyPart>
    );
  }
  const keyValue = shown && !chosen && !reason ? refValue(shown) : null;
  const tableName = target?.displayName ?? place?.name ?? "";

  return (
    <PropertyPart label={t("Points to")} property={property}>
      {reason && shown ? (
        <p className="dm-text" role="alert">
          {t("{field} points to {target}. {reason}", {
            field: field.displayName,
            target: `${databaseName({ schema: shown.schema, name: shown.table })} → ${shown.column}`,
            reason,
          })}{" "}
          {declared ? t("The database declares this link. ") : null}
          <Button
            size="compact"
            variant="quiet"
            disabled={property.busy}
            onClick={() => commit(null)}
          >
            {t("Clear link")}
          </Button>
        </p>
      ) : null}
      <div className="dm-key">
        <Combobox
          size="compact"
          aria-label={what}
          value={place ? placeValue(place) : ""}
          options={tableOptions}
          currentLabel={place ? `${tableName} (${databaseName(place)})` : t("Nothing")}
          searchLabel={t("Search tables")}
          emptyText={found.isPending ? t("Looking for tables…") : t("No table matches.")}
          onSearch={setSearch}
          more={listEnd({ list: found, failure: t("Tables could not be listed.") })}
          onValueChange={(value) => {
            if (value === "") {
              setChosen(null);
              return commit(null);
            }
            const parsed: unknown = JSON.parse(value);
            if (!Array.isArray(parsed) || parsed.length !== 2) return;
            const [schema, name] = parsed;
            if ((schema !== null && typeof schema !== "string") || typeof name !== "string") return;
            setChosen({ schema, name, field });
          }}
        />
        {place === null ? null : entry === undefined || entry.isPending ? (
          <Skeleton width={120} height={28} />
        ) : entry.isError ? (
          <p className="dm-text dm-muted" role="status">
            {t("Novi could not read {table}.", { table: tableName })}{" "}
            <Button size="compact" variant="quiet" onClick={() => void entry.refetch()}>
              {t("Retry")}
            </Button>
          </p>
        ) : reason && !keys.length ? null : target === undefined ? (
          <p className="dm-text dm-muted">{t("{table} is not here.", { table: tableName })}</p>
        ) : keys.length === 0 ? (
          <p className="dm-text dm-muted">
            {t("No column in {table} matches exactly.", {
              table: tableName,
            })}
          </p>
        ) : (
          <Combobox
            size="compact"
            aria-label={t("Key of {table} that {field} points to", {
              table: tableName,
              field: field.displayName,
            })}
            value={keyValue}
            currentLabel={reason ? undefined : targetField?.displayName}
            placeholder={t("Choose its key")}
            options={keyOptions}
            searchLabel={t("Search keys")}
            emptyText={t("No key matches.")}
            onValueChange={(value) => {
              const parsed: unknown = JSON.parse(value);
              if (!Array.isArray(parsed) || parsed.length !== 3) return;
              const [schema, name, column] = parsed;
              if (
                (schema !== null && typeof schema !== "string") ||
                typeof name !== "string" ||
                typeof column !== "string"
              )
                return;
              setChosen(null);
              commit({ schema, table: name, column });
            }}
          />
        )}
      </div>
      <SaveError save={pending} />
    </PropertyPart>
  );
}

function DisplayProperty({ field, tableId }: Pick<FieldItemProps, "field" | "tableId">) {
  const property = useFieldProperties(field, tableId)(
    "display",
    t("How {field} is written", { field: field.displayName }),
  );
  return (
    <PropertyPart property={property}>
      <FieldDisplayEditor
        field={field}
        display={shownOf(field.display, property.pending)}
        onChange={(next) => property.save({ display: next }, next)}
      />
      <SaveError save={property.pending} />
    </PropertyPart>
  );
}

function StorageProperty({ field, tableId }: Pick<FieldItemProps, "field" | "tableId">) {
  const property = useFieldProperties(field, tableId)(
    "temporalStorage",
    t("How {field} stores times", { field: field.displayName }),
  );
  const shown = shownOf(field.temporalStorage, property.pending);
  const { kinds, optional } = storagesFor(field.baseType);
  if (kinds.length === 0 && field.temporalStorage === null) return null;
  const words = storageChoices();
  const values = [...kinds];
  if (shown !== null && !values.includes(shown)) values.unshift(shown);
  const options = [
    ...(optional ? [{ value: NOT_TIME, label: t("It does not hold times") }] : []),
    ...values.map((kind) => ({
      value: kind,
      label: words[kind].label,
      description: words[kind].description,
    })),
  ];
  return (
    <PropertyPart label={t("Times stored as")} property={property}>
      <Select
        size="compact"
        aria-label={property.what}
        value={shown ?? NOT_TIME}
        onValueChange={(value) => {
          const next = value === NOT_TIME ? null : (value as TemporalStorage);
          property.save({ temporalStorage: next }, next);
        }}
        options={options}
      />
      <SaveError save={property.pending} />
    </PropertyPart>
  );
}

/** What Novi learned from a sample of the field's values, said as a sample. */
function Sample({ field }: { field: Field }) {
  const print = field.fingerprint;
  const numbers = new Intl.NumberFormat(locale());
  const percent = new Intl.NumberFormat(locale(), { style: "percent", maximumFractionDigits: 1 });
  if (print === null) {
    return (
      <PropertyPart label={t("Sample")}>
        <p className="dm-text dm-muted">{t("Not sampled yet.")}</p>
      </PropertyPart>
    );
  }
  const isTime = typeFamily(field.baseType) === "temporal" || field.temporalStorage !== null;
  const value = (number: number) =>
    isTime ? formatDateTime(new Date(number).toISOString()) : numbers.format(number);
  const source =
    print.complete === true && typeof print.sampleRows === "number"
      ? t("All {count} rows, read {date}", {
          count: print.sampleRows,
          date: formatDate(print.sampledAt),
        })
      : typeof print.sampleRows === "number"
        ? t("{count} rows sampled {date}", {
            count: print.sampleRows,
            date: formatDate(print.sampledAt),
          })
        : t("Sampled {date}", { date: formatDate(print.sampledAt) });
  const facts: { term: string; value: string }[] = [];
  if (print.distinctCount !== null)
    facts.push({ term: t("Different values"), value: numbers.format(print.distinctCount) });
  if (print.nullShare !== null)
    facts.push({ term: t("Missing"), value: percent.format(print.nullShare) });
  if (print.min !== null) facts.push({ term: t("Smallest"), value: value(print.min) });
  if (print.max !== null) facts.push({ term: t("Largest"), value: value(print.max) });
  const listed = print.values ?? [];
  return (
    <PropertyPart label={t("Sample")}>
      <p className="dm-text dm-muted">{source}</p>
      {facts.length > 0 ? (
        <dl className="dm-facts">
          {facts.map((fact) => (
            <div key={fact.term}>
              <dt>{fact.term}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {listed.length > 0 ? (
        <p className="dm-text">
          {t("Its values: {values}", {
            values:
              listed.slice(0, 12).map(String).join(", ") +
              (listed.length > 12 ? t(", and {count} more", { count: listed.length - 12 }) : ""),
          })}
        </p>
      ) : null}
    </PropertyPart>
  );
}
