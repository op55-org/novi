import { activityRoutes, permissionRoutes, userRoutes } from "@novi/core";
import { whileWaited } from "../db/waited.ts";
import type { Router } from "../http/router.ts";
import { policyProblems } from "../pipeline/policies.ts";
import type { Services } from "../services.ts";
import { listActivity } from "./activity.ts";
import { accessFor } from "./checker.ts";
import {
  explainAccess,
  listDataSchemas,
  readContentPermissions,
  readDataPermissions,
  replaceContentGrants,
  replaceDataGrants,
} from "./grants.ts";
import { invitationAccess } from "./invitations.ts";

/** The permissions screens' routes: administrators only, by their contracts. */
export function registerAccessRoutes(router: Router, services: Services): void {
  router.route(permissionRoutes.content, async () => readContentPermissions(services.db));
  router.route(permissionRoutes.replaceContent, async ({ body, actor }) =>
    replaceContentGrants(services, actor, body),
  );
  router.route(permissionRoutes.data, async ({ subject, params }) =>
    readDataPermissions(services.db, accessFor(services, subject), params.id),
  );
  router.route(permissionRoutes.dataSchemas, async ({ subject, params, query, c }) => {
    const waited = whileWaited(services, c.req.raw.signal);
    return listDataSchemas(waited, accessFor(waited, subject), params.id, query);
  });
  router.route(permissionRoutes.replaceData, async ({ subject, params, body, actor }) =>
    replaceDataGrants(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(permissionRoutes.explain, async ({ params }) =>
    explainAccess(services.db, params.id, params.userId, (datasourceId, limited, attributes) =>
      policyProblems(services, datasourceId, limited, attributes),
    ),
  );
  router.route(activityRoutes.list, async ({ subject, query }) =>
    listActivity(services, accessFor(services, subject), query),
  );
  router.route(userRoutes.invitationAccess, async ({ subject, query }) =>
    invitationAccess(services, accessFor(services, subject), query.groupIds),
  );
}
