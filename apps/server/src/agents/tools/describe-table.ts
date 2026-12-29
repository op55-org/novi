import { describeTableInput, describeTableOutput, toRelationInfo } from "@novi/core";
import { mainTimeColumn } from "@novi/query";
import { eq } from "drizzle-orm";
import { tableWithFields } from "../../datasources/metadata.ts";
import { dataSources } from "../../db/schema.ts";
import { functionsOf } from "../../pipeline/pipeline.ts";
import { engineTakes } from "../answers.ts";
import { defineTool, refuse } from "../registry.ts";

/** One table: its fields with their types and meanings, its keys, and what its engine supports. */
export const describeTable = defineTool({
  name: "describe_table",
  title: "Describe a table",
  description:
    "Describes one table the person may see: each field's name, type, and meaning (its semantic type), whether it may be missing, the table's keys and the tables its foreign keys point to, its main time column and whether it counts as large, and what its data source's engine supports: whether questions can be built on it, the functions a query document may call there, and the languages a query may be written in by hand. Use the field names in query documents. Where the person may run queries on it, a query of another data source may join it by naming its data source (see check_query). A table with more fields than one answer holds is described in parts: `part` says which these are, and where the next begins.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  whole: true,
  askForLess: "Ask for its fields from a later one on with `fieldsFrom`.",
  input: describeTableInput,
  output: describeTableOutput,
  async handler(context, input) {
    const table = await tableWithFields(context.services, context.checker, input.tableId);
    const [source] = await context.services.db
      .select({ engine: dataSources.engine })
      .from(dataSources)
      .where(eq(dataSources.id, table.datasourceId));
    const engine = source ? context.services.engines.get(source.engine) : undefined;
    const driver = engine?.driver;
    const fields = table.fields.map((field) => {
      const profile = field.fingerprint;
      return {
        name: field.name,
        ...(field.storedAs === undefined ? {} : { storedAs: field.storedAs }),
        displayName: field.displayName,
        description: field.description,
        databaseType: field.databaseType,
        baseType: field.baseType,
        semanticType: field.semanticType,
        nullable: field.nullable,
        primaryKey: field.primaryKey || field.declaredPrimaryKey,
        foreignKey: field.foreignKey
          ? {
              usable: !table.keyIssues?.fields.includes(field.id),
              schema: field.foreignKey.schema,
              table: field.foreignKey.table,
              field: field.foreignKey.column,
            }
          : null,
        visibility: field.visibility,
        profile: profile
          ? {
              distinctCount: profile.distinctCount,
              nullShare: profile.nullShare,
              min: profile.min,
              max: profile.max,
              sampledAt: profile.sampledAt,
              values: profile.complete ? (profile.values ?? null) : null,
            }
          : null,
      };
    });
    const from = input.fieldsFrom ?? 0;
    if (from > 0 && from >= fields.length) {
      throw refuse(
        "invalid-request",
        `The table has ${fields.length} fields, counted from 0: \`fieldsFrom\` is past the last. Describe it from its first field again.`,
      );
    }
    const answer = (
      given: typeof fields,
      part?: { fieldsFrom: number; fieldCount: number; nextFieldsFrom: number | null },
    ) => ({
      data: {
        table: {
          id: table.id,
          dataSourceId: table.datasourceId,
          schema: table.schema,
          name: table.name,
          displayName: table.displayName,
          description: table.description,
          kind: table.kind,
          rowEstimate: table.rowEstimate,
          large: table.large,
          // One a question can use, not only the one stored: a column may have gone since.
          mainTime: mainTimeColumn(toRelationInfo(table))?.name ?? null,
          access: table.access.level === "query" ? ("query" as const) : ("view" as const),
          rowsLimited: table.access.rowsLimited,
          partitionKey: table.partitionKey,
          sortKey: table.sortKey,
          fields: given,
        },
      },
      ...(part ? { part } : {}),
      engine: {
        name: driver?.displayName ?? "an engine this server does not have",
        ...engineTakes(engine),
        sql: driver?.capabilities.native ?? false,
        ...(engine?.dialect
          ? functionsOf(context.services.pipeline, engine.dialect)
          : { functions: [] }),
      },
      note: part
        ? `Fields ${part.fieldsFrom + 1} to ${part.fieldsFrom + given.length} of ${part.fieldCount}.${part.nextFieldsFrom === null ? "" : " Pass `part.nextFieldsFrom` as `fieldsFrom` for the next."}`
        : "",
    });
    if (input.fieldsFrom === undefined) {
      const whole = answer(fields);
      if (context.room.takenBy(whole) <= context.room.bytes) return whole;
    }
    // Each field by what it adds to an answer without any, whose numbers are as long as they get.
    const fieldCount = fields.length;
    const longest = { fieldsFrom: fieldCount, fieldCount, nextFieldsFrom: fieldCount };
    const bare = context.room.takenBy(answer([], longest));
    let taken = bare;
    let next = from;
    for (const field of fields.slice(from)) {
      taken += context.room.takenBy(answer([field], longest)) - bare + 1;
      if (next > from && taken > context.room.bytes) break;
      next++;
    }
    return answer(fields.slice(from, next), {
      fieldsFrom: from,
      fieldCount,
      nextFieldsFrom: next < fieldCount ? next : null,
    });
  },
});
