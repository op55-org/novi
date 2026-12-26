import { dashboardRoutes, type RouteInput } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

let server: TestServer;
let client: TestClient;
let collectionId: string;
beforeAll(async () => {
  server = await createTestServer();
  client = await server.setupAdmin();
  collectionId = (await client.me()).user.personalCollectionId;
});
afterAll(async () => await server?.stop());

const document = { parameters: [], tabs: [], cards: [], description: null };
it.each([
  ["plain name", { name: "" }, "body.name", "A name is needed."],
  ["missing name", {}, "body.name", "Invalid input: expected string, received undefined"],
  [
    "long description",
    { name: "Plain", description: "a".repeat(10001) },
    "body.description",
    "A description can be at most 10,000 characters.",
  ],
  ["unknown key", { name: "Plain", unexpected: true }, "body", 'Unrecognized key: "unexpected"'],
  ["empty document name", { ...document, name: "" }, "body.name", "A name is needed."],
  [
    "unknown document key",
    { ...document, name: "Plain", unexpected: true },
    "body",
    'Unrecognized key: "unexpected"',
  ],
  [
    "long document description",
    { ...document, name: "Plain", description: "a".repeat(10001) },
    "body.description",
    "A description can be at most 10,000 characters.",
  ],
  [
    "invalid document tab",
    { ...document, name: "Plain", tabs: [{ id: "wrong", name: "Tab" }] },
    "body.tabs.0.id",
    expect.any(String),
  ],
] as const)(
  "keeps the strict create schema's issue for %s",
  async (_which, fields, path, message) => {
    const body = { collectionId, ...fields } as RouteInput<typeof dashboardRoutes.create>["body"];
    const result = await client.call(dashboardRoutes.create, { body });
    expect(result).toMatchObject({
      status: 400,
      body: { error: { code: "invalid-request", details: { issues: [{ path, message }] } } },
    });
  },
);
