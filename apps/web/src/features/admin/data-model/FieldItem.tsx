import {
  type Field,
  type FieldDisplay,
  type FieldEdit,
  type FieldRef,
  type FieldVisibility,
  type TableMetadata,
  type TemporalStorage,
  typeFamily,
} from "@novi/core";
import { columnLabel, foreignKeyLabel } from "@novi/query";
import { ChevronDown, KeyRound } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { formatDate, formatDateTime } from "../../../i18n/format.ts";
import { locale, t } from "../../../i18n/index.ts";
import { Badge, Combobox, IconButton, Select } from "../../../ui/index.ts";
import { EditedMark, InlineText, SaveError } from "./controls.tsx";
import type { FieldChange } from "./edits.ts";
import { useSaving } from "./edits.ts";
import { FieldDisplayEditor, hasDisplayChoices } from "./FieldDisplayEditor.tsx";
import {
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
 * written, how it stores times, and what a sample of it showed.
 */

export interface FieldItemProps {
  field: Field;
  table: TableMetadata;
  /** The source's tables, for the key a field points to. */
  tables: readonly TableMetadata[];
  /** Saves a change, rejecting with the server's error; `what` names it for the toast. */
  save: (field: Field, change: FieldChange, what: string) => Promise<unknown>;
}

export function FieldItem({ field, table, tables, save }: FieldItemProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const edited = (key: FieldEdit) => field.edited?.includes(key) === true;
  const of = (what: string) => t("{what} of {field}", { what, field: field.displayName });
  const putBack = (key: FieldEdit, what: string) => () =>
    save(field, { reset: [key] }, t("{what} put back to what sync found", { what: of(what) }));

  const meaning = useSaving<string | null>(field.semanticType, (next) =>
    save(field, { semanticType: next }, of(t("Meaning"))),
  );
  const visibility = useSaving<FieldVisibility>(field.visibility, (next) =>
    save(field, { visibility: next }, of(t("Where it is shown"))),
  );

  return (
    <li className="dm-field" data-visibility={field.visibility}>
      <div className="dm-field__row">
        <div className="dm-field__name">
          <InlineText
            value={field.displayName}
            label={t("Display name of the field {name}", { name: field.name })}
            look="name"
            requiredMessage={t("A field needs a name people read.")}
            maxLength={255}
            describedBy={`${id}-db`}
            onSave={(text) => save(field, { displayName: text }, of(t("Display name")))}
          />
          <p className="dm-field__db" id={`${id}-db`}>
            <code>{field.name}</code>
            <span className="dm-field__type">{field.databaseType}</span>
            {field.primaryKey ? (
              <Badge icon={<KeyRound aria-hidden />}>{t("Primary key")}</Badge>
            ) : null}
          </p>
          <EditedMark
            edited={edited("displayName")}
            what={of(t("Display name"))}
            onPutBack={putBack("displayName", t("Display name"))}
          />
        </div>
        <div className="dm-field__cell">
          <Combobox
            size="compact"
            aria-label={of(t("Meaning"))}
            value={meaning.shown ?? NO_MEANING}
            onValueChange={(value) => void meaning.commit(value === NO_MEANING ? null : value)}
            options={meaningChoices(meaning.shown)}
            searchLabel={t("Search meanings")}
            emptyText={t("No meaning matches.")}
            disabled={meaning.busy}
          />
          <EditedMark
            edited={edited("semanticType")}
            what={of(t("Meaning"))}
            onPutBack={putBack("semanticType", t("Meaning"))}
          />
          <SaveError
            error={meaning.error}
            onRetry={() => void meaning.retry()}
            onDiscard={meaning.discard}
          />
        </div>
        <div className="dm-field__cell">
          <Select
            size="compact"
            aria-label={of(t("Where it is shown"))}
            value={visibility.shown}
            onValueChange={(value) => void visibility.commit(value as FieldVisibility)}
            options={visibilityChoices()}
            disabled={visibility.busy}
          />
          <EditedMark
            edited={edited("visibility")}
            what={of(t("Where it is shown"))}
            onPutBack={putBack("visibility", t("Where it is shown"))}
          />
          <SaveError
            error={visibility.error}
            onRetry={() => void visibility.retry()}
            onDiscard={visibility.discard}
          />
        </div>
        <IconButton
          className="dm-field__toggle"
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
      {open ? (
        <div className="dm-field__more" id={`${id}-more`}>
          <Property
            label={t("Description")}
            edited={edited("description")}
            what={of(t("Description"))}
            onPutBack={putBack("description", t("Description"))}
          >
            <InlineText
              value={field.description ?? ""}
              label={of(t("Description"))}
              multiline
              placeholder={t("What this field holds, in a sentence")}
              onSave={(text) =>
                save(field, { description: text === "" ? null : text }, of(t("Description")))
              }
            />
          </Property>
          <ForeignKey
            field={field}
            table={table}
            tables={tables}
            save={save}
            putBack={putBack("foreignKey", t("Points to"))}
          />
          {hasDisplayChoices(field) ? (
            <DisplayProperty
              field={field}
              save={save}
              putBack={putBack("display", t("How values are written"))}
              of={of}
            />
          ) : null}
          <StorageProperty
            field={field}
            save={save}
            putBack={putBack("temporalStorage", t("How times are stored"))}
            of={of}
          />
          <Sample field={field} />
        </div>
      ) : null}
    </li>
  );
}

/** A labelled part of an opened field, with the mark of an edit. */
function Property({
  label,
  edited,
  what,
  onPutBack,
  help,
  children,
}: {
  label: string;
  edited: boolean;
  what: string;
  onPutBack: () => Promise<unknown>;
  help?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="dm-property">
      <div className="dm-property__head">
        <span className="dm-label">{label}</span>
        <EditedMark edited={edited} what={what} onPutBack={onPutBack} />
      </div>
      {children}
      {help ? <p className="dm-help">{help}</p> : null}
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

function ForeignKey({
  field,
  table,
  tables,
  save,
  putBack,
}: {
  field: Field;
  table: TableMetadata;
  tables: readonly TableMetadata[];
  save: FieldItemProps["save"];
  putBack: () => Promise<unknown>;
}) {
  const label = t("Points to");
  const what = t("{what} of {field}", { what: label, field: field.displayName });
  const key = useSaving<FieldRef | null>(
    field.foreignKey === null
      ? null
      : {
          schema: field.foreignKey.schema,
          table: field.foreignKey.table,
          column: field.foreignKey.column,
        },
    (next) =>
      save(
        field,
        {
          foreignKey: next,
          // A field that points to another table's key is a foreign key.
          ...(next !== null && field.semanticType !== "foreign-key"
            ? { semanticType: "foreign-key" }
            : {}),
        },
        what,
      ),
  );
  const shown = key.shown;
  const target = shown
    ? tables.find(
        (candidate) => candidate.schema === shown.schema && candidate.name === shown.table,
      )
    : undefined;
  const targetField = target?.fields.find((candidate) => candidate.name === shown?.column);
  const example = target?.fields.find(
    (candidate) => !candidate.primaryKey && candidate.semanticType !== "key",
  );
  const declared =
    field.foreignKey?.declaredBy === "database" && field.edited?.includes("foreignKey") !== true;

  const targetText = shown
    ? `${target?.displayName ?? shown.table} → ${targetField?.displayName ?? shown.column}`
    : null;
  const effect =
    shown && example
      ? t(
          "People building a question on {table} can use the fields of {target} too, such as “{example}”.",
          {
            table: table.displayName,
            target: target?.displayName ?? shown.table,
            example: columnLabel({
              prefix: foreignKeyLabel(field.displayName),
              displayName: example.displayName,
            }),
          },
        )
      : t(
          "When a field points to another table's key, people building a question on {table} can use that table's fields too, without a join.",
          { table: table.displayName },
        );

  if (declared && targetText) {
    return (
      <Property label={label} edited={false} what={what} onPutBack={putBack} help={effect}>
        <p className="dm-text">
          {t("{target}. The database declares this key.", { target: targetText })}
        </p>
      </Property>
    );
  }

  const options = [
    { value: "", label: t("Nothing") },
    ...tables.flatMap((candidate) =>
      keyFields(candidate).map((keyField) => ({
        value: refValue({ schema: candidate.schema, table: candidate.name, column: keyField.name }),
        label: `${candidate.displayName} → ${keyField.displayName}`,
        group: candidate.schema ?? undefined,
        keywords: `${candidate.name} ${keyField.name}`,
      })),
    ),
  ];
  if (shown && !options.some((option) => option.value === refValue(shown))) {
    options.push({
      value: refValue(shown),
      label: targetText ?? "",
      group: undefined,
      keywords: "",
    });
  }
  return (
    <Property
      label={label}
      edited={field.edited?.includes("foreignKey") === true}
      what={what}
      onPutBack={putBack}
      help={effect}
    >
      <Combobox
        size="compact"
        aria-label={what}
        value={shown ? refValue(shown) : ""}
        options={options}
        searchLabel={t("Search tables and keys")}
        emptyText={t("No key matches.")}
        disabled={key.busy}
        onValueChange={(value) => {
          if (value === "") return void key.commit(null);
          const parsed: unknown = JSON.parse(value);
          if (!Array.isArray(parsed) || parsed.length !== 3) return;
          const [schema, name, column] = parsed;
          if (
            (schema !== null && typeof schema !== "string") ||
            typeof name !== "string" ||
            typeof column !== "string"
          )
            return;
          void key.commit({ schema, table: name, column });
        }}
      />
      <SaveError error={key.error} onRetry={() => void key.retry()} onDiscard={key.discard} />
    </Property>
  );
}

function DisplayProperty({
  field,
  save,
  putBack,
  of,
}: {
  field: Field;
  save: FieldItemProps["save"];
  putBack: () => Promise<unknown>;
  of: (what: string) => string;
}) {
  const what = of(t("How values are written"));
  const display = useSaving<FieldDisplay | null>(field.display, (next) =>
    save(field, { display: next }, what),
  );
  return (
    <Property
      label={t("How values are written")}
      edited={field.edited?.includes("display") === true}
      what={what}
      onPutBack={putBack}
      help={t("Everywhere this field appears: tables, charts, and filters.")}
    >
      <FieldDisplayEditor
        field={field}
        display={display.shown}
        disabled={display.busy}
        onChange={(next) => void display.commit(next)}
      />
      <SaveError
        error={display.error}
        onRetry={() => void display.retry()}
        onDiscard={display.discard}
      />
    </Property>
  );
}

function StorageProperty({
  field,
  save,
  putBack,
  of,
}: {
  field: Field;
  save: FieldItemProps["save"];
  putBack: () => Promise<unknown>;
  of: (what: string) => string;
}) {
  const what = of(t("How times are stored"));
  const storage = useSaving<TemporalStorage | null>(field.temporalStorage, (next) =>
    save(field, { temporalStorage: next }, what),
  );
  const { kinds, optional } = storagesFor(field.baseType);
  if (kinds.length === 0 && field.temporalStorage === null) return null;
  const words = storageChoices();
  const values = [...kinds];
  if (storage.shown !== null && !values.includes(storage.shown)) values.unshift(storage.shown);
  const options = [
    ...(optional
      ? [
          {
            value: NOT_TIME,
            label: t("It does not hold times"),
            description: t("Novi reads it as it is."),
          },
        ]
      : []),
    ...values.map((kind) => ({
      value: kind,
      label: words[kind].label,
      description: words[kind].description,
    })),
  ];
  const family = typeFamily(field.baseType);
  return (
    <Property
      label={t("How times are stored")}
      edited={field.edited?.includes("temporalStorage") === true}
      what={what}
      onPutBack={putBack}
      help={
        family === "temporal"
          ? t(
              "Sync reads this from the database. Change it only when the database does not say how its times are kept.",
            )
          : t(
              "A number or text can hold times, such as seconds since 1970. Say so here, and Novi groups and filters it as a time.",
            )
      }
    >
      <Select
        size="compact"
        aria-label={what}
        value={storage.shown ?? NOT_TIME}
        disabled={storage.busy}
        onValueChange={(value) =>
          void storage.commit(value === NOT_TIME ? null : (value as TemporalStorage))
        }
        options={options}
      />
      <SaveError
        error={storage.error}
        onRetry={() => void storage.retry()}
        onDiscard={storage.discard}
      />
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
      <Property label={t("What a sample showed")} edited={false} what="" onPutBack={async () => {}}>
        <p className="dm-text dm-muted">
          {t(
            "Novi has not sampled this field yet. Samples are taken after a sync, when sampling is on for the data source.",
          )}
        </p>
      </Property>
    );
  }
  const isTime = typeFamily(field.baseType) === "temporal" || field.temporalStorage !== null;
  const value = (number: number) =>
    isTime ? formatDateTime(new Date(number).toISOString()) : numbers.format(number);
  const source =
    print.complete === true && typeof print.sampleRows === "number"
      ? t("From all {count} rows of the table, read {date}.", {
          count: print.sampleRows,
          date: formatDate(print.sampledAt),
        })
      : typeof print.sampleRows === "number"
        ? t("From a sample of {count} rows, taken {date}. The rest of the table may differ.", {
            count: print.sampleRows,
            date: formatDate(print.sampledAt),
          })
        : t("From a sample taken {date}. The rest of the table may differ.", {
            date: formatDate(print.sampledAt),
          });
  const facts: { term: string; value: string }[] = [];
  if (print.distinctCount !== null)
    facts.push({ term: t("Different values"), value: numbers.format(print.distinctCount) });
  if (print.nullShare !== null)
    facts.push({ term: t("Missing"), value: percent.format(print.nullShare) });
  if (print.min !== null) facts.push({ term: t("Smallest"), value: value(print.min) });
  if (print.max !== null) facts.push({ term: t("Largest"), value: value(print.max) });
  const listed = print.values ?? [];
  return (
    <Property label={t("What a sample showed")} edited={false} what="" onPutBack={async () => {}}>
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
