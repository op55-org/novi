import { baseTypeSchema } from "@novi/core";
import { type KeyColumn, keyMatch } from "@novi/query";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { AccessChecker } from "../access/checker.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { dataSources, fields, tables } from "../db/schema.ts";
import type { Services } from "../services.ts";

/** The stored type, independent of an administrator's display or time settings. */
export function keyColumn(field: { baseType: string; databaseType: string }): KeyColumn {
  const base = baseTypeSchema.safeParse(field.baseType);
  return { baseType: base.success ? base.data : "unknown", databaseType: field.databaseType };
}

/** The dialect of a source's engine; undefined for an engine this server does not have, or one without SQL. */
export async function sourceDialect(services: Pick<Services, "engines">, db: Executor, id: string) {
  const [source] = await db
    .select({ engine: dataSources.engine })
    .from(dataSources)
    .where(eq(dataSources.id, id));
  return source && services.engines.get(source.engine)?.dialect;
}

/** Unknown engines cannot promise any comparison. */
export async function sourceKeyTypes(
  services: Pick<Services, "engines">,
  db: Executor,
  id: string,
) {
  return (await sourceDialect(services, db, id))?.keyTypes ?? [];
}

/** Both ends of every active reference from a page of tables, or touching
 * one uploaded table. For an upload include all fields of the table so
 * removed fields and broken references are checked together. */
export function storedKeys(
  db: Executor,
  source: string,
  which: { ids: string[] } | { table: string },
) {
  const target = alias(tables, "key_table");
  const column = alias(fields, "key_field");
  return db
    .select({
      field: fields,
      displayName: tables.displayName,
      target: { id: target.id, schema: target.schema },
      column: { baseType: column.baseType, databaseType: column.databaseType },
    })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .leftJoin(
      target,
      and(
        eq(target.datasourceId, tables.datasourceId),
        eq(target.active, true),
        sql`${target.name} = ${fields.foreignKey}->>'table' and ${target.schema} is not distinct from ${fields.foreignKey}->>'schema'`,
      ),
    )
    .leftJoin(
      column,
      and(
        eq(column.tableId, target.id),
        eq(column.active, true),
        sql`${column.name} = ${fields.foreignKey}->>'column'`,
      ),
    )
    .where(
      and(
        eq(tables.datasourceId, source),
        eq(tables.active, true),
        eq(fields.active, true),
        "ids" in which
          ? and(isNotNull(fields.foreignKey), inIds(fields.tableId, which.ids))
          : or(eq(tables.name, which.table), sql`${fields.foreignKey}->>'table'=${which.table}`),
      ),
    )
    .orderBy(fields.id);
}

/** Fields needing attention in this part of the data model. A target the
 * reader cannot see contributes only to a count. */
export async function keyIssues(
  services: Pick<Services, "db" | "engines">,
  checker: AccessChecker,
  source: string,
  ids: string[],
) {
  const issues = new Map<string, { fields: string[]; hidden: number }>();
  const types = await sourceKeyTypes(services, services.db, source);
  for (const { field, target, column } of await storedKeys(services.db, source, { ids })) {
    if (column && keyMatch(keyColumn(field), keyColumn(column), types)) continue;
    const item = issues.get(field.tableId) ?? { fields: [], hidden: 0 };
    const visible =
      target && column
        ? (await checker.tableAccess(source, { tableId: target.id, schema: target.schema }))
            .level !== "none"
        : checker.isAdmin;
    if (visible) item.fields.push(field.id);
    else item.hidden++;
    issues.set(field.tableId, item);
  }
  return issues;
}
