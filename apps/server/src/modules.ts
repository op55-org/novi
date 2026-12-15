import { registerAccessRoutes } from "./access/routes.ts";
import { registerAgents } from "./agents/routes.ts";
import { registerChannels } from "./channels/settings.ts";
import { registerContentRoutes } from "./content/routes.ts";
import { registerDatasourceRoutes } from "./datasources/routes.ts";
import type { Router } from "./http/router.ts";
import { registerJobs } from "./jobs/schedule.ts";
import { registerPipeline } from "./pipeline/routes.ts";
import type { Services } from "./services.ts";
import { registerSharing } from "./sharing/routes.ts";
import { registerSubscriptions } from "./subscriptions/routes.ts";
import { registerUploads } from "./uploads/routes.ts";

/**
 * The server's API areas beyond identity, and its background work. Each
 * module mounts its routes over its services; adding an area is adding a
 * line here.
 */
export function registerModules(router: Router, services: Services): void {
  registerAccessRoutes(router, services);
  registerChannels(router, services);
  registerSubscriptions(router, services);
  registerUploads(router, services);
  registerContentRoutes(router, services);
  registerDatasourceRoutes(router, services);
  registerPipeline(router, services);
  registerAgents(router, services);
  registerSharing(router, services);
  registerJobs(services);
}
