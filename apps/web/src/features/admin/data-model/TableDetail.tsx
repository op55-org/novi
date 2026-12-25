import type { KeyTypes, TableEdit, TableMetadata } from "@novi/core";
import { databaseName } from "@novi/query";
import { ArrowLeft } from "lucide-react";
import { useId } from "react";
import { t } from "../../../i18n/index.ts";
import { ButtonLink, Link, Notice, Switch } from "../../../ui/index.ts";
import { EditedMark, InlineText, SaveError } from "./controls.tsx";
import type { TableChange } from "./edits.ts";
import { FieldItem } from "./FieldItem.tsx";
import { useModelSaves, usePendingSave } from "./saves.tsx";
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
  const saves = useModelSaves();
  const thing = `table:${table.id}`;
  const name = usePendingSave(thing, "displayName");
  const description = usePendingSave(thing, "description");
  const visible = usePendingSave(thing, "visible");
  const id = useId();
  const edited = (key: TableEdit) => table.edited?.includes(key) === true;
  const of = (what: string) => t("{what} of {table}", { what, table: table.displayName });
  const save = (
    property: TableEdit,
    change: TableChange,
    what: string,
    value: { shown: unknown } | null,
    note?: string,
  ) => saves.saveTable(table, property, change, what, { value, note });
  const putBack = (key: TableEdit, what: string) => () =>
    save(key, { reset: [key] }, t("{what} put back to what sync found", { what }), null);
  const whetherSeen = t("Whether people see {table}", { table: table.displayName });
  const shownVisible =
    visible?.value && typeof visible.value.shown === "boolean"
      ? visible.value.shown
      : table.visible;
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
            pending={name}
            label={t("Display name of the table {name}", { name: databaseName(table) })}
            look="title"
            requiredMessage={t("A table needs a name people read.")}
            maxLength={255}
            describedBy={`${id}-db`}
            onSave={(text) =>
              save("displayName", { displayName: text }, of(t("Display name")), { shown: text })
            }
          />
        )}
        <p className="dm-table__db" id={`${id}-db`}>
          <span>{kindLabel(table.kind)}</span>
          <code>{databaseName(table)}</code>
          {estimate ? <span>{estimate}</span> : null}
        </p>
        <EditedMark
          edited={edited("displayName")}
          what={of(t("Display name"))}
          busy={name !== undefined && name.status !== "failed"}
          onPutBack={putBack("displayName", of(t("Display name")))}
        />
      </header>

      {table.unread ? (
        <Notice title={t("The last sync could not read this table")}>{table.unreadReason}</Notice>
      ) : null}

      <div className="dm-property">
        <div className="dm-property__head">
          <span className="dm-label" id={`${id}-description`}>
            {t("Description")}
          </span>
          <EditedMark
            edited={edited("description")}
            what={of(t("Description"))}
            busy={description !== undefined && description.status !== "failed"}
            onPutBack={putBack("description", of(t("Description")))}
          />
        </div>
        <InlineText
          value={table.description ?? ""}
          pending={description}
          label={of(t("Description"))}
          multiline
          placeholder={t("What one row of this table is, and what it is for")}
          onSave={(text) =>
            save("description", { description: text === "" ? null : text }, of(t("Description")), {
              shown: text,
            })
          }
        />
      </div>

      <div className="dm-property">
        <Switch
          checked={shownVisible}
          onCheckedChange={(next) =>
            save(
              "visible",
              { visible: next },
              whetherSeen,
              { shown: next },
              next ? undefined : hidingNote(),
            )
          }
        >
          {t("People see this table")}
        </Switch>
        <EditedMark
          edited={edited("visible")}
          what={whetherSeen}
          busy={visible !== undefined && visible.status !== "failed"}
          onPutBack={putBack("visible", whetherSeen)}
        />
        <SaveError save={visible} />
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
