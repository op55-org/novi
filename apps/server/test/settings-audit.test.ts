import { activityRoutes, type InstanceSettings, settingsRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { auditEvents } from "../src/db/schema.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A change of the instance settings is recorded with each setting it
 * changed, from what to what, so lowering how long the audit trail is kept
 * leaves a line that says what was lost; a setting core declares a secret
 * is recorded as changed and no more. No setting is a secret today, so the
 * declaration is replaced here, and the route, the event, and the log are
 * the server's own.
 */

const secrets = vi.hoisted(
  (): Record<string, boolean> => ({
    siteName: false,
    reportTimeZone: false,
    weekStart: false,
    runsKeptDays: false,
    auditKeptDays: false,
  }),
);
vi.mock("@novi/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@novi/core")>()),
  INSTANCE_SETTING_SECRETS: secrets,
}));

let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  server = await createTestServer();
  admin = await server.setupAdmin();
});
afterAll(() => server.stop());
afterEach(() => {
  for (const key of Object.keys(secrets)) secrets[key] = false;
});

/** Changes the settings given, at the revision they are at; answers the event it recorded. */
async function change(settings: Partial<InstanceSettings>) {
  const earlier = new Set((await events()).map((event) => event.id));
  const { revision } = await admin.ok(settingsRoutes.get, {});
  await admin.ok(settingsRoutes.update, { body: { revision, ...settings } });
  // The test's clock stands still: the event is the one that is new.
  const recorded = (await events()).filter((event) => !earlier.has(event.id));
  expect(recorded).toHaveLength(1);
  const [event] = recorded;
  if (event === undefined) throw new Error("No settings.update event was recorded.");
  return event;
}

/** The audit trail's records of changes to the settings. */
function events() {
  return server.services.db
    .select({ id: auditEvents.id, details: auditEvents.details })
    .from(auditEvents)
    .where(eq(auditEvents.action, "settings.update"));
}

describe("a change of the settings, in the audit trail", () => {
  it("records each setting changed with its value before and after, and none given unchanged", async () => {
    const event = await change({
      siteName: "Acme reports",
      reportTimeZone: "UTC",
      weekStart: 0,
      auditKeptDays: 30,
      runsKeptDays: null,
    });
    expect(event.details).toEqual({
      changed: [
        { setting: "siteName", from: "Novi", to: "Acme reports" },
        { setting: "weekStart", from: 1, to: 0 },
        { setting: "runsKeptDays", from: 90, to: null },
        { setting: "auditKeptDays", from: 730, to: 30 },
      ],
    });
    // Administrators read it as it was recorded.
    const { events } = await admin.ok(activityRoutes.list, { query: { kind: "settings.update" } });
    expect(events.find((listed) => listed.id === event.id)?.details).toEqual(event.details);

    const again = await change({ auditKeptDays: 30, siteName: "Acme reports" });
    expect(again.details).toEqual({ changed: [] });
    await change({ siteName: "Novi", weekStart: 1, auditKeptDays: 730, runsKeptDays: 90 });
  });

  it("records a secret setting as changed, and neither its old nor its new value reaches the event or the log", async () => {
    await change({ siteName: "Before 7f3a9c" });
    secrets.siteName = true;
    const logged = server.logs.lines.length;
    const event = await change({ siteName: "After 41be0d", auditKeptDays: 365 });
    expect(event.details).toEqual({
      changed: [
        { setting: "siteName", secret: true },
        { setting: "auditKeptDays", from: 730, to: 365 },
      ],
    });
    const { events } = await admin.ok(activityRoutes.list, { query: { kind: "settings.update" } });
    const listed = JSON.stringify(events.find((one) => one.id === event.id));
    const log = JSON.stringify(server.logs.lines.slice(logged));
    expect(log.length).toBeGreaterThan(2);
    for (const value of ["Before 7f3a9c", "After 41be0d"]) {
      expect(JSON.stringify(event)).not.toContain(value);
      expect(listed).not.toContain(value);
      expect(log).not.toContain(value);
    }
    // A secret given its own value again changed nothing.
    expect((await change({ siteName: "After 41be0d" })).details).toEqual({ changed: [] });
    secrets.siteName = false;
    await change({ siteName: "Novi", auditKeptDays: 730 });
  });
});
