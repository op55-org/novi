import { type Field, metadataRoutes, storedName, type TableSummary } from "@novi/core";
import { databaseName } from "@novi/query";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import { useId, useState } from "react";
import { addressOf, useListParts, useTables } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import {
  ErrorState,
  Loading,
  LoadMore,
  listEnd,
  Skeleton,
  SkeletonText,
  TextField,
} from "../../../ui/index.ts";
import { activeFields, useSqlSources } from "./source.ts";
import { sqlOf } from "./syntax.ts";

/**
 * A data source's tables, searched and read a part at a time, each opening
 * to its fields. In the editor's reference, choosing a name inserts it;
 * in a field filter's settings, choosing a field chooses it.
 */
export interface TableListProps {
  datasourceId: string;
  /** A table was chosen; absent where only fields are chosen. */
  onTable?: ((table: TableSummary) => void) | undefined;
  onField: (table: TableSummary, field: Field) => void;
  /** Labels the list: "Tables", "Fields". */
  label: string;
  /** Fields that may not be chosen are not offered: those of no fitting type, say. */
  fieldFilter?: ((field: Field) => boolean) | undefined;
}

export function TableList({ datasourceId, onTable, onField, label, fieldFilter }: TableListProps) {
  const { source } = useSqlSources(datasourceId);
  const syntax = source ? sqlOf(source)?.syntax : undefined;
  const [search, setSearch] = useState("");
  const tables = useListParts(
    metadataRoutes.tableList,
    { params: { id: datasourceId } },
    (answer) => answer.tables,
    { search },
  );
  const listId = useId();
  return (
    <div className="sql-tables">
      <TextField
        className="ui-list-search"
        size="compact"
        icon={<Search />}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        aria-label={t("Search tables")}
        aria-controls={listId}
        placeholder={t("Search tables")}
      />
      {tables.isPending ? (
        <Loading label={t("Loading tables")}>
          <SkeletonText lines={4} />
        </Loading>
      ) : tables.firstError && tables.items.length === 0 ? (
        listEnd({ list: tables, failure: t("Novi could not list the tables") })
      ) : tables.items.length === 0 ? (
        <p className="sql-tables__none">
          {search === "" ? t("No tables you can see.") : t("No table matches.")}
        </p>
      ) : (
        <>
          <ul className="sql-tables__list" id={listId} aria-label={label}>
            {tables.items.map((table) => (
              <TableEntry
                key={table.id}
                table={table}
                where={databaseName(table, syntax)}
                onTable={onTable}
                onField={onField}
                fieldFilter={fieldFilter}
              />
            ))}
          </ul>
          <LoadMore boundary={tables.boundary} />
        </>
      )}
    </div>
  );
}

function TableEntry({
  where,
  table,
  onTable,
  onField,
  fieldFilter,
}: {
  where: string;
  table: TableSummary;
  onTable: TableListProps["onTable"];
  onField: TableListProps["onField"];
  fieldFilter: TableListProps["fieldFilter"];
}) {
  const [open, setOpen] = useState(false);
  const fieldsId = useId();
  const [fields] = useTables([addressOf(table)], { enabled: open });
  const shown = activeFields(fields?.data ?? undefined).filter(
    (field) => fieldFilter?.(field) ?? true,
  );

  return (
    <li className="sql-tables__table">
      <div className="sql-tables__row">
        <button
          type="button"
          className="sql-tables__toggle ui-list-target ui-list-square"
          aria-expanded={open}
          aria-controls={fieldsId}
          aria-label={t("Fields of {table}", { table: where })}
          onClick={() => setOpen(!open)}
        >
          {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        </button>
        {onTable ? (
          <button
            type="button"
            className="sql-tables__name ui-list-target"
            onClick={() => onTable(table)}
            title={table.displayName === table.name ? undefined : table.displayName}
          >
            {where}
          </button>
        ) : (
          <button
            type="button"
            className="sql-tables__name ui-list-target"
            onClick={() => setOpen(!open)}
          >
            {where}
          </button>
        )}
      </div>
      {open ? (
        <div id={fieldsId}>
          {fields === undefined || fields.isPending ? (
            <Loading label={t("Loading fields")}>
              <Skeleton height={20} />
            </Loading>
          ) : fields.isError ? (
            <ErrorState
              size="compact"
              title={t("Novi could not list this table's fields")}
              error={fields.error}
              onRetry={() => void fields.refetch()}
              headingLevel={3}
            />
          ) : fields.data === null ? (
            <p className="sql-tables__none">{t("This table is not here or you cannot see it.")}</p>
          ) : shown.length === 0 ? (
            <p className="sql-tables__none">{t("No fields to choose.")}</p>
          ) : (
            <ul
              className="sql-tables__fields"
              aria-label={t("Fields of {table}", { table: where })}
            >
              {shown.map((field) => (
                <li key={field.id}>
                  <button
                    type="button"
                    className="sql-tables__field ui-list-target"
                    onClick={() => onField(table, field)}
                    title={field.displayName === storedName(field) ? undefined : field.displayName}
                  >
                    <span>{storedName(field)}</span>
                    <span className="sql-tables__type">{field.databaseType ?? field.baseType}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </li>
  );
}
