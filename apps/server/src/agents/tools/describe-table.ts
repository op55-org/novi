import { describeTableInput, describeTableOutput } from "@novi/core";
import { isLargeTable } from "@novi/query";
import { eq } from "drizzle-orm";
import { tableWithFields } from "../../datasources/metadata.ts";
import { dataSources } from "../../db/schema.ts";
import { readInstanceSettings } from "../../services/settings.ts";
import { engineTakes } from "../answers.ts";
import { defineTool } from "../registry.ts";

/** One table: its fields with their types and meanings, its keys, and what its engine supports. */
export const describeTable = defineTool({
  name: "describe_table",
  title: "Describe a table",
  description:
    "Describes one table the person may see: each field's name, type, and meaning (its semantic type), whether it may be missing, the table's keys and the tables its foreign keys point to, its main time column and whether it counts as large, and what its data source's engine supports: whether questions can be built on it, the functions a query document may call there, and the languages a query may be written in by hand. Use the field names in query documents. Where the person may run queries on it, a query of another data source may join it by naming its data source (see check_query).",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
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
    const settings = await readInstanceSettings(context.services.db);
    const fields = table.fields.map((field) => {
      const profile = field.fingerprint;
      return {
        name: field.name,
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
              values: profile.complete ? (profile.values ?? null) : null,
            }
          : null,
      };
    });
    return {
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
          large: table.access.rowsLimited ? null : isLargeTable(table, settings),
          // A column an administrator chose may have left the table since.
          mainTime: table.fields.some((field) => field.name === table.mainTime)
            ? table.mainTime
            : null,
          access: table.access.level === "query" ? ("query" as const) : ("view" as const),
          rowsLimited: table.access.rowsLimited,
          partitionKey: table.partitionKey,
          sortKey: table.sortKey,
          fields,
        },
      },
      engine: {
        name: driver?.displayName ?? "an engine this server does not have",
        ...engineTakes(engine),
        sql: driver?.capabilities.native ?? false,
        functions: engine?.dialect
          ? [...context.services.pipeline.supported(engine.dialect)].sort()
          : [],
      },
      note: "",
    };
  },
});
