import { activityRoutes, permissionRoutes, userRoutes } from "@novi/core";
import type { Router } from "../http/router.ts";
import { policyProblems } from "../pipeline/policies.ts";
import type { Services } from "../services.ts";
import { listActivity } from "./activity.ts";
import { accessFor } from "./checker.ts";
import {
  explainAccess,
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
  router.route(permissionRoutes.data, async ({ params }) =>
    readDataPermissions(services.db, params.id),
  );
  router.route(permissionRoutes.replaceData, async ({ params, body, actor }) =>
    replaceDataGrants(services, actor, params.id, body),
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
