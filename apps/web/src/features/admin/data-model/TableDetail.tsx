import type { KeyTypes, TableMetadata } from "@novi/core";
import { databaseName } from "@novi/query";
import { ArrowLeft } from "lucide-react";
import { useId } from "react";
import { t } from "../../../i18n/index.ts";
import { ButtonLink, Link, Switch } from "../../../ui/index.ts";
import { EditedMark, InlineText, SaveError } from "./controls.tsx";
import { FieldItem } from "./FieldItem.tsx";
import { shownOf, useTableProperties } from "./saves.tsx";
import { hidingNote, rowEstimateText } from "./words.ts";

export interface TableDetailProps {
  keyTypes: KeyTypes | undefined;
  issues: TableMetadata["keyIssues"];
  datasourceId: string;
  /** The table as last read; what is not saved yet comes from the source's saves. */
  table: TableMetadata;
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
export function TableDetail({ datasourceId, table, keyTypes, issues }: TableDetailProps) {
  const property = useTableProperties(table);
  const of = (what: string) => t("{what} of {table}", { what, table: table.displayName });
  const name = property("displayName", of(t("Display name")));
  const description = property("description", of(t("Description")));
  const visible = property(
    "visible",
    t("Whether people see {table}", { table: table.displayName }),
  );
  const id = useId();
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
        {table.canManageUpload ? (
          <>
            <strong>{table.displayName}</strong>{" "}
            <ButtonLink to="/upload" search={{ table: table.id }}>
              {t("Manage table")}
            </ButtonLink>
          </>
        ) : (
          <InlineText
            value={table.displayName}
            pending={name.pending}
            label={t("Display name of the table {name}", { name: databaseName(table) })}
            look="title"
            requiredMessage={t("A table needs a name people read.")}
            maxLength={255}
            describedBy={`${id}-db`}
            onSave={(text) => name.save({ displayName: text }, text)}
          />
        )}
        <p className="dm-table__db" id={`${id}-db`}>
          <span>{kindLabel(table.kind)}</span>
          <code>{databaseName(table)}</code>
          {estimate ? <span>{estimate}</span> : null}
        </p>
        <EditedMark property={name} />
      </header>

      <div className="dm-property">
        <div className="dm-property__head">
          <span className="dm-label" id={`${id}-description`}>
            {t("Description")}
          </span>
          <EditedMark property={description} />
        </div>
        <InlineText
          value={table.description ?? ""}
          pending={description.pending}
          label={description.what}
          multiline
          placeholder={t("What one row of this table is, and what it is for")}
          onSave={(text) => description.save({ description: text === "" ? null : text }, text)}
        />
      </div>

      <div className="dm-property">
        <Switch
          checked={shownOf(table.visible, visible.pending)}
          onCheckedChange={(next) =>
            visible.save({ visible: next }, next, next ? undefined : hidingNote())
          }
        >
          {t("People see this table")}
        </Switch>
        <EditedMark property={visible} />
        <SaveError save={visible.pending} />
      </div>

      <section className="dm-fields" aria-labelledby={`${id}-fields`}>
        <div className="dm-fields__head">
          <h3 className="dm-fields__title" id={`${id}-fields`}>
            {t("Fields")}
          </h3>
          {issues ? (
            <span className="dm-unsaved-mark">
              {t("Links to fix ({count})", { count: issues.fields.length + issues.hidden })}
            </span>
          ) : null}
          <span className="app-item-meta">{t("{count} fields", { count: fields.length })}</span>
        </div>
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
                keyTypes={keyTypes}
                unusable={issues?.fields.includes(field.id)}
                key={field.id}
                field={field}
                tableId={table.id}
                datasourceId={datasourceId}
              />
            ))}
          </ul>
        )}
      </section>
    </article>
  );
}
