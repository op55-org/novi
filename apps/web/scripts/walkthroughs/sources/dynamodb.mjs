// Amazon DynamoDB's walkthrough, on a stand-in for the service.

export default [
  {
    name: "dynamodb-source",
    after: "admin-people",
    script: "dynamodb-source.steps",
    viewportOnly: true,
    sizes: "desktop,phone",
    serve: { cwd: "packages/connectors", script: "test/support/dynamodb-serve.ts" },
  },
];
