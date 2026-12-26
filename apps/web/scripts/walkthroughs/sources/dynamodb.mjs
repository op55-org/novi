// Amazon DynamoDB's walkthrough, on a stand-in for the service.

export default [
  {
    name: "dynamodb-source",
    after: "admin-people",
    script: "dynamodb-source.steps",
    viewportOnly: true,
    // On a phone, where a long choice and its split have the least room.
    sizes: "phone",
    serve: { cwd: "packages/connectors", script: "test/support/dynamodb-serve.ts" },
  },
];
