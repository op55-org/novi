/**
 * The HTTP API's route contracts, area by area. The server mounts each
 * contract with its handler; the web app calls them with a typed client.
 * Every path starts with `/api/v1/`.
 */
export * from "./activity.ts";
export * from "./agent-apps.ts";
export * from "./agents.ts";
export * from "./auth.ts";
export * from "./base-map.ts";
export * from "./collections.ts";
export * from "./common.ts";
export * from "./dashboards.ts";
export * from "./datasources.ts";
export * from "./deletion.ts";
export * from "./history.ts";
export * from "./metadata.ts";
export * from "./people.ts";
export * from "./permissions.ts";
export * from "./public-links.ts";
export * from "./questions.ts";
export * from "./runs.ts";
export * from "./search.ts";
export * from "./settings.ts";
export * from "./sign-in.ts";
export * from "./subscriptions.ts";
export * from "./uploads.ts";
