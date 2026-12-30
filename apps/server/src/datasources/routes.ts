import { datasourceRoutes, metadataRoutes, searchRoutes } from "@novi/core";
import { accessFor } from "../access/checker.ts";
import { anyToAsk } from "../content/building.ts";
import { questionSources } from "../content/sources.ts";
import { whileWaited } from "../db/waited.ts";
import type { Router } from "../http/router.ts";
import type { Services } from "../services.ts";
import { countFormRequest, listFormChoices } from "./choices.ts";
import {
  createDatasource,
  deleteDatasource,
  describeDatasource,
  listDatasources,
  listEngines,
  requestSync,
  startOver,
  stopSync,
  testSaved,
  testSettings,
  updateDatasource,
} from "./datasources.ts";
import {
  searchTables,
  tableList,
  tablesWithFields,
  tableWithFields,
  updateField,
  updateTable,
} from "./metadata.ts";

/** Engines, data sources, connection tests, sync, metadata, and searching tables. */
export function registerDatasourceRoutes(router: Router, services: Services): void {
  router.route(datasourceRoutes.engines, async () => ({
    engines: listEngines(services),
    fileRoots: [services.config.filesDir, ...services.config.fileRoots],
    syncLoopback: services.config.syncLoopbackHttp.map((place) =>
      place.host.includes(":") ? `[${place.host}]:${place.port}` : `${place.host}:${place.port}`,
    ),
  }));
  router.route(datasourceRoutes.list, async ({ subject }) => ({
    datasources: await listDatasources(services, accessFor(services, subject)),
  }));
  router.route(datasourceRoutes.get, async ({ subject, params }) =>
    describeDatasource(services, accessFor(services, subject), params.id),
  );
  router.route(datasourceRoutes.create, async ({ subject, actor, body }) =>
    createDatasource(services, accessFor(services, subject), actor, body),
  );
  router.route(datasourceRoutes.update, async ({ subject, actor, params, body }) =>
    updateDatasource(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(datasourceRoutes.delete, async ({ actor, params }) => {
    await deleteDatasource(services, actor, params.id);
    return { ok: true as const };
  });
  router.route(datasourceRoutes.choices, async ({ subject, body, c }) => {
    await countFormRequest(services, subject, "choices");
    return listFormChoices(services, body, c.req.raw.signal);
  });
  router.route(datasourceRoutes.test, async ({ subject, body }) => {
    await countFormRequest(services, subject, "test");
    return testSettings(services, body);
  });
  router.route(datasourceRoutes.testSaved, async ({ subject, params }) => {
    await countFormRequest(services, subject, "test");
    return testSaved(services, params.id);
  });
  router.route(datasourceRoutes.sync, async ({ actor, params }) =>
    requestSync(services, actor, params.id),
  );
  router.route(datasourceRoutes.stopSync, async ({ actor, params }) => {
    await stopSync(services, actor, params.id);
    return { ok: true as const };
  });
  router.route(datasourceRoutes.startCopyOver, async ({ actor, params }) => {
    await startOver(services, actor, params.id);
    return { ok: true as const };
  });

  router.route(metadataRoutes.tableList, async ({ subject, params, query, c }) => {
    const waited = whileWaited(services, c.req.raw.signal);
    return tableList(waited, accessFor(waited, subject), params.id, query);
  });
  router.route(searchRoutes.tables, async ({ subject, query, c }) => {
    const waited = whileWaited(services, c.req.raw.signal);
    return searchTables(waited, accessFor(waited, subject), query);
  });
  router.route(metadataRoutes.questions, async ({ subject, params, query, c }) => {
    const waited = whileWaited(services, c.req.raw.signal);
    return questionSources(waited, accessFor(waited, subject), params.id, query);
  });
  router.route(metadataRoutes.anyToAsk, async ({ subject, c }) => {
    const waited = whileWaited(services, c.req.raw.signal);
    return { any: await anyToAsk(waited, accessFor(waited, subject)) };
  });
  router.route(metadataRoutes.table, async ({ subject, params }) =>
    tableWithFields(services, accessFor(services, subject), params.id),
  );
  router.route(metadataRoutes.tableFields, async ({ subject, params, body }) => ({
    tables: await tablesWithFields(services, accessFor(services, subject), params.id, {
      ids: body.tableIds,
      names: body.tables,
    }),
  }));
  router.route(metadataRoutes.updateTable, async ({ subject, actor, params, body }) =>
    updateTable(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(metadataRoutes.updateField, async ({ actor, params, body }) =>
    updateField(services, actor, params.id, body),
  );
}
