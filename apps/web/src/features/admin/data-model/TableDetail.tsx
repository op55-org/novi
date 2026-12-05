import type { TableEdit, TableMetadata } from "@novi/core";
import { ArrowLeft, Info } from "lucide-react";
import { useId } from "react";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import { Link, Switch } from "../../../ui/index.ts";
import { EditedMark, InlineText, SaveError } from "./controls.tsx";
import { useMetadataEdits, useSaving } from "./edits.ts";
import { FieldItem } from "./FieldItem.tsx";
import { databaseName, rowEstimateText } from "./words.ts";

export interface TableDetailProps {
  datasourceId: string;
  table: TableMetadata;
  tables: readonly TableMetadata[];
}

/** What a kind of table is called. */
function kindLabel(kind: TableMetadata["kind"]): string {
  switch (kind) {
    case "table":
      return t("Table");
    case "view":
      return t("View");
    case "materialized-view":
      return t("Materialized view");
    case "external":
      return t("External table");
  }
}

/**
 * One table: its name and description edited in place, whether people see
 * it, and its fields in the database's order.
 */
export function TableDetail({ datasourceId, table, tables }: TableDetailProps) {
  const { saveTable, saveField } = useMetadataEdits(datasourceId);
  const id = useId();
  const edited = (key: TableEdit) => table.edited?.includes(key) === true;
  const of = (what: string) => t("{what} of {table}", { what, table: table.displayName });
  const putBack = (key: TableEdit, what: string) => () =>
    saveTable(table, { reset: [key] }, t("{what} put back to what sync found", { what }));
  const visible = useSaving(table.visible, (next) =>
    saveTable(
      table,
      { visible: next },
      t("Whether people see {table}", { table: table.displayName }),
    ),
  );
  const estimate = rowEstimateText(table.rowEstimate);
  const fields = [...table.fields].sort((a, b) => a.position - b.position);

  return (
    <article className="dm-table" aria-labelledby={`${id}-name`}>
      <Link
        to="/admin/data-model/$datasourceId"
        params={{ datasourceId }}
        className="dm-back"
        quiet
      >
        <ArrowLeft aria-hidden />
        {t("All tables")}
      </Link>
      <header className="dm-table__head">
        <h2 className="visually-hidden" id={`${id}-name`}>
          {table.displayName}
        </h2>
        <InlineText
          value={table.displayName}
          label={t("Display name of the table {name}", { name: databaseName(table) })}
          look="title"
          requiredMessage={t("A table needs a name people read.")}
          maxLength={255}
          describedBy={`${id}-db`}
          onSave={(text) => saveTable(table, { displayName: text }, of(t("Display name")))}
        />
        <p className="dm-table__db" id={`${id}-db`}>
          <span>{kindLabel(table.kind)}</span>
          <code>{databaseName(table)}</code>
          {estimate ? <span>{estimate}</span> : null}
        </p>
        <EditedMark
          edited={edited("displayName")}
          what={of(t("Display name"))}
          onPutBack={putBack("displayName", of(t("Display name")))}
        />
      </header>

      <div className="dm-property">
        <div className="dm-property__head">
          <span className="dm-label" id={`${id}-description`}>
            {t("Description")}
          </span>
          <EditedMark
            edited={edited("description")}
            what={of(t("Description"))}
            onPutBack={putBack("description", of(t("Description")))}
          />
        </div>
        <InlineText
          value={table.description ?? ""}
          label={of(t("Description"))}
          multiline
          placeholder={t("What one row of this table is, and what it is for")}
          onSave={(text) =>
            saveTable(table, { description: text === "" ? null : text }, of(t("Description")))
          }
        />
      </div>

      <div className="dm-property">
        <Switch
          checked={visible.shown}
          onCheckedChange={(next) => void visible.commit(next)}
          description={tRich(
            "Hidden tables are left out of Browse data and the question builder. Hiding tidies what people see; it does not protect data. To keep a table from a group, use {permissions}.",
            { permissions: <Link to="/admin/permissions">{t("Permissions")}</Link> },
          )}
        >
          {t("People see this table")}
        </Switch>
        <EditedMark
          edited={edited("visible")}
          what={t("Whether people see {table}", { table: table.displayName })}
          onPutBack={putBack(
            "visible",
            t("Whether people see {table}", { table: table.displayName }),
          )}
        />
        <SaveError
          error={visible.error}
          onRetry={() => void visible.retry()}
          onDiscard={visible.discard}
        />
      </div>

      <section className="dm-fields" aria-labelledby={`${id}-fields`}>
        <div className="dm-fields__head">
          <h3 className="dm-fields__title" id={`${id}-fields`}>
            {t("Fields")}
          </h3>
          <span className="app-item-meta">{t("{count} fields", { count: fields.length })}</span>
        </div>
        <p className="dm-note">
          <Info aria-hidden />
          <span>
            {tRich(
              "Hiding a field tidies what people see; it does not protect data. Anyone who may query this table can still read every field. To keep data from a group, use {permissions}, or give Novi a view without it.",
              { permissions: <Link to="/admin/permissions">{t("Permissions")}</Link> },
            )}
          </span>
        </p>
        <div className="dm-fields__columns" aria-hidden>
          <span>{t("Field")}</span>
          <span>{t("Meaning")}</span>
          <span>{t("Where it is shown")}</span>
        </div>
        {fields.length === 0 ? (
          <p className="dm-text dm-muted">{t("Sync found no fields in this table.")}</p>
        ) : (
          <ul className="dm-fields__list">
            {fields.map((field) => (
              <FieldItem
                key={field.id}
                field={field}
                table={table}
                tables={tables}
                save={saveField}
              />
            ))}
          </ul>
        )}
      </section>
    </article>
  );
}
