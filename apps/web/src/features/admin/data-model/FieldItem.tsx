import {
  type Field,
  type FieldDisplay,
  type FieldEdit,
  type FieldRef,
  type FieldVisibility,
  type KeyTypes,
  metadataRoutes,
  type TableMetadata,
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
import type { FieldChange } from "./edits.ts";
import { FieldDisplayEditor, hasDisplayChoices } from "./FieldDisplayEditor.tsx";
import { type PendingSave, useModelSaves, usePendingSave, usePendingSaves } from "./saves.tsx";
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

/** Saves a change of one property of a field; `what` names it, a `note` says what it means. */
type SaveField = (
  property: FieldEdit,
  change: FieldChange,
  what: string,
  value: { shown: unknown } | null,
  note?: string,
) => void;

/** The value a control shows: a change not saved yet, or what is saved. */
function shownOf<T>(saved: T, pending: PendingSave | undefined): T {
  return pending?.value ? (pending.value.shown as T) : saved;
}

/** Whether a change of a property is on its way (not failed). */
const busyWith = (pending: PendingSave | undefined) =>
  pending !== undefined && pending.status !== "failed";

/** The properties shown only when the row is open. */
const CLOSED: readonly FieldEdit[] = ["description", "foreignKey", "display", "temporalStorage"];

export function FieldItem({ field, tableId, datasourceId, keyTypes, unusable }: FieldItemProps) {
  const saves = useModelSaves();
  const [open, setOpen] = useState(false);
  const id = useId();
  const thing = `field:${field.id}`;
  const edited = (key: FieldEdit) => field.edited?.includes(key) === true;
  const name = field.displayName;
  const labels = {
    displayName: t("Display name of {field}", { field: name }),
    meaning: t("Meaning of {field}", { field: name }),
    visibility: t("Where {field} is shown", { field: name }),
    description: t("Description of {field}", { field: name }),
  };
  const save: SaveField = (property, change, what, value, note) =>
    saves.saveField(field, tableId, property, change, what, { value, note });
  const putBack = (key: FieldEdit, what: string) => () =>
    save(key, { reset: [key] }, t("{what} put back to what sync found", { what }), null);

  const displayName = usePendingSave(thing, "displayName");
  const meaning = usePendingSave(thing, "semanticType");
  const visibility = usePendingSave(thing, "visibility");
  const meaningShown = shownOf(field.semanticType, meaning);
  const visibilityShown = shownOf(field.visibility, visibility);
  // A change in the closed part of the row that failed shows under the row while it is closed.
  const failedInside = useSyncFailed(thing);

  return (
    <li className="dm-field" data-visibility={field.visibility}>
      <div className="dm-field__row">
        <div className="dm-field__name">
          <InlineText
            value={field.displayName}
            pending={displayName}
            label={t("Display name of the field {name}", { name: field.name })}
            look="name"
            requiredMessage={t("A field needs a name people read.")}
            maxLength={255}
            describedBy={`${id}-db`}
            onSave={(text) =>
              save("displayName", { displayName: text }, labels.displayName, { shown: text })
            }
          />
          <p className="dm-field__db" id={`${id}-db`}>
            <code>{field.name}</code>
            <span className="dm-field__type">{field.databaseType}</span>
            {unusable ? <Badge>{t("Check link")}</Badge> : null}
            {field.primaryKey ? <Badge>{t("Primary key")}</Badge> : null}
          </p>
          <EditedMark
            edited={edited("displayName")}
            what={labels.displayName}
            busy={busyWith(displayName)}
            onPutBack={putBack("displayName", labels.displayName)}
          />
        </div>
        <div className="dm-field__cell">
          <Combobox
            size="compact"
            aria-label={labels.meaning}
            value={meaningShown ?? NO_MEANING}
            onValueChange={(value) => {
              const next = value === NO_MEANING ? null : value;
              save("semanticType", { semanticType: next }, labels.meaning, { shown: next });
            }}
            options={meaningChoices(meaningShown)}
            searchLabel={t("Search meanings")}
            emptyText={t("No meaning matches.")}
          />
          <EditedMark
            edited={edited("semanticType")}
            what={labels.meaning}
            busy={busyWith(meaning)}
            onPutBack={putBack("semanticType", labels.meaning)}
          />
          <SaveError save={meaning} />
        </div>
        <div className="dm-field__cell">
          <Select
            size="compact"
            aria-label={labels.visibility}
            value={visibilityShown}
            onValueChange={(value) => {
              const next = value as FieldVisibility;
              save(
                "visibility",
                { visibility: next },
                labels.visibility,
                { shown: next },
                next === "hidden" ? hidingNote() : undefined,
              );
            }}
            options={visibilityChoices()}
          />
          <EditedMark
            edited={edited("visibility")}
            what={labels.visibility}
            busy={busyWith(visibility)}
            onPutBack={putBack("visibility", labels.visibility)}
          />
          <SaveError save={visibility} />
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
          <DescriptionProperty
            field={field}
            label={labels.description}
            save={save}
            putBack={putBack("description", labels.description)}
          />
          <ForeignKey
            keyTypes={keyTypes}
            datasourceId={datasourceId}
            field={field}
            save={save}
            putBack={putBack("foreignKey", t("What {field} points to", { field: name }))}
          />
          {hasDisplayChoices(field) ? (
            <DisplayProperty
              field={field}
              save={save}
              putBack={putBack("display", t("How {field} is written", { field: name }))}
            />
          ) : null}
          <StorageProperty
            field={field}
            save={save}
            putBack={putBack("temporalStorage", t("How {field} stores times", { field: name }))}
          />
          <Sample field={field} />
        </div>
      ) : null}
    </li>
  );
}

/** The failed changes of a field's closed part, kept current. */
function useSyncFailed(thing: string): PendingSave[] {
  const pending = usePendingSaves();
  return pending.filter(
    (each) =>
      each.thing === thing &&
      each.status === "failed" &&
      (CLOSED as readonly string[]).includes(each.property),
  );
}

function DescriptionProperty({
  field,
  label,
  save,
  putBack,
}: {
  field: Field;
  label: string;
  save: SaveField;
  putBack: () => void;
}) {
  const pending = usePendingSave(`field:${field.id}`, "description");
  return (
    <Property
      label={t("Description")}
      edited={field.edited?.includes("description") === true}
      what={label}
      busy={busyWith(pending)}
      onPutBack={putBack}
    >
      <InlineText
        value={field.description ?? ""}
        pending={pending}
        label={label}
        multiline
        placeholder={t("What this field holds, in a sentence")}
        onSave={(text) =>
          save("description", { description: text === "" ? null : text }, label, { shown: text })
        }
      />
    </Property>
  );
}

/**
 * A part of an opened field: its label (left out where its control brings
 * its own) and the mark of an edit.
 */
function Property({
  label,
  edited,
  what,
  busy,
  onPutBack,
  children,
}: {
  label?: string;
  edited: boolean;
  what: string;
  busy?: boolean;
  onPutBack: () => void;
  children: ReactNode;
}) {
  return (
    <div className="dm-property">
      {label || edited ? (
        <div className="dm-property__head">
          {label ? <span className="dm-label">{label}</span> : null}
          <EditedMark edited={edited} what={what} busy={busy} onPutBack={onPutBack} />
        </div>
      ) : null}
      {children}
    </div>
  );
}

/** A key's value in its select: the column it points to. */
const refValue = (ref: Pick<FieldRef, "schema" | "table" | "column">) =>
  JSON.stringify([ref.schema, ref.table, ref.column]);

/** The fields other tables' keys could point to: each table's primary key, else its fields that mean a key. */
function keyFields(table: TableMetadata): Field[] {
  const primary = table.fields.filter((field) => field.primaryKey);
  return primary.length > 0
    ? primary
    : table.fields.filter((field) => field.semanticType === "key");
}

/** A table's value in the first step of a key's choice: where it is. */
const placeValue = (place: { schema: string | null; name: string }) =>
  JSON.stringify([place.schema, place.name]);

/** How many tables one part of the choice of a key's table lists. */
const KEY_TABLES_PART = 50;

/**
 * What a field points to, chosen in two steps: the table, searched on the
 * server, then among its key columns, read through the page's cache. A
 * table with one key is chosen with it; a table with no key says so. Only
 * keys holding values that can be compared with the field's are offered:
 * the server saves no other, and a question could not follow one.
 */
function ForeignKey({
  keyTypes,
  datasourceId,
  field,
  save,
  putBack,
}: {
  datasourceId: string;
  keyTypes: KeyTypes | undefined;
  field: Field;
  save: SaveField;
  putBack: () => void;
}) {
  const label = t("Points to");
  const what = t("What {field} points to", { field: field.displayName });
  const pending = usePendingSave(`field:${field.id}`, "foreignKey");
  const saved: FieldRef | null =
    field.foreignKey === null
      ? null
      : {
          schema: field.foreignKey.schema,
          table: field.foreignKey.table,
          column: field.foreignKey.column,
        };
  const commit = (next: FieldRef | null) =>
    save(
      "foreignKey",
      {
        foreignKey: next,
        // A field that points to another table's key is a foreign key.
        ...(next !== null && field.semanticType !== "foreign-key"
          ? { semanticType: "foreign-key" }
          : {}),
      },
      what,
      { shown: next },
    );
  const shown = shownOf(saved, pending);
  // A table chosen whose key is not chosen yet.
  const [chosen, setChosen] = useState<{ schema: string | null; name: string } | null>(null);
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
  const everyKey = target ? keyFields(target) : [];
  const keys = everyKey.filter((key) => !!keyMatch(field, key, keyTypes));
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
      <Property label={label} edited={false} what={what} onPutBack={putBack}>
        <p className="dm-text">{t("{target}, declared by the database", { target: targetText })}</p>
      </Property>
    );
  }
  const keyValue = shown && !chosen && !reason ? refValue(shown) : null;
  const tableName = target?.displayName ?? place?.name ?? "";

  return (
    <Property
      label={label}
      edited={field.edited?.includes("foreignKey") === true}
      what={what}
      onPutBack={putBack}
      busy={busyWith(pending)}
    >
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
            disabled={busyWith(pending)}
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
            setChosen({ schema, name });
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
        ) : reason && !keys.length ? null : targetField && !reason && !keys.length ? (
          <p className="dm-text">{targetField.displayName}</p>
        ) : target === undefined ? (
          <p className="dm-text dm-muted">{t("{table} is not here.", { table: tableName })}</p>
        ) : everyKey.length === 0 ? (
          <p className="dm-text dm-muted">
            {t("{table} has no key to point to. Mark one of its fields as a key first.", {
              table: tableName,
            })}
          </p>
        ) : keys.length === 0 ? (
          <p className="dm-text dm-muted">
            {t("{field} cannot point to {table}. No key matches its stored values exactly.", {
              field: field.displayName,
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
    </Property>
  );
}

function DisplayProperty({
  field,
  save,
  putBack,
}: {
  field: Field;
  save: SaveField;
  putBack: () => void;
}) {
  const what = t("How {field} is written", { field: field.displayName });
  const pending = usePendingSave(`field:${field.id}`, "display");
  return (
    <Property
      edited={field.edited?.includes("display") === true}
      what={what}
      busy={busyWith(pending)}
      onPutBack={putBack}
    >
      <FieldDisplayEditor
        field={field}
        display={shownOf<FieldDisplay | null>(field.display, pending)}
        onChange={(next) => save("display", { display: next }, what, { shown: next })}
      />
      <SaveError save={pending} />
    </Property>
  );
}

function StorageProperty({
  field,
  save,
  putBack,
}: {
  field: Field;
  save: SaveField;
  putBack: () => void;
}) {
  const what = t("How {field} stores times", { field: field.displayName });
  const pending = usePendingSave(`field:${field.id}`, "temporalStorage");
  const storage = { shown: shownOf<TemporalStorage | null>(field.temporalStorage, pending) };
  const { kinds, optional } = storagesFor(field.baseType);
  if (kinds.length === 0 && field.temporalStorage === null) return null;
  const words = storageChoices();
  const values = [...kinds];
  if (storage.shown !== null && !values.includes(storage.shown)) values.unshift(storage.shown);
  const options = [
    ...(optional ? [{ value: NOT_TIME, label: t("It does not hold times") }] : []),
    ...values.map((kind) => ({
      value: kind,
      label: words[kind].label,
      description: words[kind].description,
    })),
  ];
  return (
    <Property
      label={t("Times stored as")}
      edited={field.edited?.includes("temporalStorage") === true}
      what={what}
      busy={busyWith(pending)}
      onPutBack={putBack}
    >
      <Select
        size="compact"
        aria-label={what}
        value={storage.shown ?? NOT_TIME}
        onValueChange={(value) => {
          const next = value === NOT_TIME ? null : (value as TemporalStorage);
          save("temporalStorage", { temporalStorage: next }, what, { shown: next });
        }}
        options={options}
      />
      <SaveError save={pending} />
    </Property>
  );
}

/** What Novi learned from a sample of the field's values, said as a sample. */
function Sample({ field }: { field: Field }) {
  const print = field.fingerprint;
  const numbers = new Intl.NumberFormat(locale());
  const percent = new Intl.NumberFormat(locale(), { style: "percent", maximumFractionDigits: 1 });
  if (print === null) {
    return (
      <Property label={t("Sample")} edited={false} what="" onPutBack={() => undefined}>
        <p className="dm-text dm-muted">{t("Not sampled yet.")}</p>
      </Property>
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
    <Property label={t("Sample")} edited={false} what="" onPutBack={() => undefined}>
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
    </Property>
  );
}
