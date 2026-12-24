// Azure DevOps Boards' walkthrough, on a stand-in for its Analytics service.

export default [
  {
    name: "synced-source",
    after: "admin-people",
    script: "synced-source.steps",
    sizes: "desktop,phone",
    serve: { cwd: "packages/connectors", script: "test/support/analytics-serve.ts" },
  },
];
