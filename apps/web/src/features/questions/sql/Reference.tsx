import { type Field, metadataRoutes, type TableSummary } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useListParts } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import {
  ErrorState,
  Loading,
  LoadMore,
  Skeleton,
  SkeletonText,
  TextField,
} from "../../../ui/index.ts";
import { activeFields, tableFieldsQuery } from "./source.ts";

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

/** How long typing rests before the list is searched, in milliseconds. */
const SEARCH_REST_MS = 250;

export function TableList({ datasourceId, onTable, onField, label, fieldFilter }: TableListProps) {
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(typed.trim()), SEARCH_REST_MS);
    return () => window.clearTimeout(timer);
  }, [typed]);
  const tables = useListParts(
    metadataRoutes.tableList,
    { params: { id: datasourceId }, query: search === "" ? {} : { q: search } },
    (answer) => answer.tables,
  );
  const listId = useId();
  return (
    <div className="sql-tables">
      <TextField
        size="compact"
        icon={<Search />}
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        aria-label={t("Search tables")}
        aria-controls={listId}
        placeholder={t("Search tables")}
      />
      {tables.isPending ? (
        <Loading label={t("Loading tables")}>
          <SkeletonText lines={4} />
        </Loading>
      ) : tables.error && tables.items.length === 0 ? (
        <ErrorState
          size="compact"
          title={t("Novi could not list the tables")}
          error={tables.error}
          onRetry={tables.refetch}
          headingLevel={3}
        />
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
                datasourceId={datasourceId}
                table={table}
                onTable={onTable}
                onField={onField}
                fieldFilter={fieldFilter}
              />
            ))}
          </ul>
          <LoadMore
            hasMore={tables.hasMore}
            onMore={tables.loadMore}
            loading={tables.loadingMore}
            failed={tables.moreFailed}
          />
        </>
      )}
    </div>
  );
}

function TableEntry({
  datasourceId,
  table,
  onTable,
  onField,
  fieldFilter,
}: {
  datasourceId: string;
  table: TableSummary;
  onTable: TableListProps["onTable"];
  onField: TableListProps["onField"];
  fieldFilter: TableListProps["fieldFilter"];
}) {
  const [open, setOpen] = useState(false);
  const fieldsId = useId();
  const fields = useQuery({ ...tableFieldsQuery(datasourceId, table.id), enabled: open });
  const shown = activeFields(fields.data?.tables.find((each) => each.id === table.id)).filter(
    (field) => fieldFilter?.(field) ?? true,
  );
  const where = table.schema ? `${table.schema}.${table.name}` : table.name;
  return (
    <li className="sql-tables__table">
      <div className="sql-tables__row">
        <button
          type="button"
          className="sql-tables__toggle"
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
            className="sql-tables__name"
            onClick={() => onTable(table)}
            title={table.displayName === table.name ? undefined : table.displayName}
          >
            {where}
          </button>
        ) : (
          <button type="button" className="sql-tables__name" onClick={() => setOpen(!open)}>
            {where}
          </button>
        )}
      </div>
      {open ? (
        <div id={fieldsId}>
          {fields.isPending ? (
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
                    className="sql-tables__field"
                    onClick={() => onField(table, field)}
                    title={field.displayName === field.name ? undefined : field.displayName}
                  >
                    <span>{field.name}</span>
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
