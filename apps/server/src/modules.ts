import type { Router } from "./http/router.ts";
import type { Services } from "./services.ts";

/**
 * The server's API areas beyond identity. Each module mounts its routes
 * over its services; adding an area is adding a line here.
 */
export function registerModules(_router: Router, _services: Services): void {}
