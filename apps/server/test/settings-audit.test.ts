import {
  type AgentSettings,
  activityRoutes,
  agentAdminRoutes,
  type InstanceSettings,
  settingsRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { auditEvents } from "../src/db/schema.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A change of the instance settings, or of the agents', is recorded with
 * each setting it changed, from what to what, so lowering how long the
 * audit trail is kept leaves a line that says what was lost; a setting
 * core declares a secret is recorded as changed and no more. No setting is
 * a secret today, so the declarations are replaced here, and the routes,
 * the events, and the log are the server's own.
 */

const secrets = vi.hoisted(
  (): Record<string, boolean> => ({
    baseMap: false,
    siteName: false,
    reportTimeZone: false,
    weekStart: false,
    runsKeptDays: false,
    auditKeptDays: false,
    trashKeptDays: false,
    largeTableRows: false,
    largeTablePeriod: false,
  }),
);
const agentSecrets = vi.hoisted(
  (): Record<string, boolean> => ({
    enabled: false,
    results: false,
    rowsPerCall: false,
    tokenBudget: false,
    personBudget: false,
    requestsPerMinute: false,
    apps: false,
    tokenDefaultDays: false,
    tokenMaxDays: false,
  }),
);
vi.mock("@novi/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@novi/core")>()),
  INSTANCE_SETTING_SECRETS: secrets,
  AGENT_SETTING_SECRETS: agentSecrets,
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
  for (const key of Object.keys(agentSecrets)) agentSecrets[key] = false;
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

  it("records what counts as a large table, and the period one opens on, whole", async () => {
    const period = { amount: 3, unit: "month" as const };
    const event = await change({ largeTableRows: null, largeTablePeriod: period });
    expect(event.details).toEqual({
      changed: [
        { setting: "largeTableRows", from: 10_000_000, to: null },
        { setting: "largeTablePeriod", from: { amount: 30, unit: "day" }, to: period },
      ],
    });
    expect(await admin.ok(settingsRoutes.administer, {})).toMatchObject({
      largeTableRows: null,
      largeTablePeriod: period,
    });
    await change({ largeTableRows: 10_000_000, largeTablePeriod: { amount: 30, unit: "day" } });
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

describe("a change of the agents' settings, in the audit trail", () => {
  /** Changes the agents' settings as their page does; answers the event it recorded. */
  async function changeAgents(change: (settings: AgentSettings) => AgentSettings) {
    const earlier = new Set((await agentEvents()).map((event) => event.id));
    const current = await admin.ok(agentAdminRoutes.settings, {});
    await admin.ok(agentAdminRoutes.updateSettings, {
      body: { revision: current.revision, settings: change(current.settings) },
    });
    const recorded = (await agentEvents()).filter((event) => !earlier.has(event.id));
    expect(recorded).toHaveLength(1);
    const [event] = recorded;
    if (event === undefined) throw new Error("No agents.settings event was recorded.");
    return { event, before: current.settings };
  }
  function agentEvents() {
    return server.services.db
      .select({ id: auditEvents.id, details: auditEvents.details })
      .from(auditEvents)
      .where(eq(auditEvents.action, "agents.settings"));
  }

  it("records each setting changed with its value before and after, a budget whole, and none unchanged", async () => {
    const { event, before } = await changeAgents((settings) => ({
      ...settings,
      enabled: true,
      rowsPerCall: 250,
      tokenBudget: { ...settings.tokenBudget, statements: settings.tokenBudget.statements + 1 },
    }));
    expect(event.details).toEqual({
      changed: [
        { setting: "enabled", from: false, to: true },
        { setting: "rowsPerCall", from: before.rowsPerCall, to: 250 },
        {
          setting: "tokenBudget",
          from: before.tokenBudget,
          to: { ...before.tokenBudget, statements: before.tokenBudget.statements + 1 },
        },
      ],
    });
    const { events } = await admin.ok(activityRoutes.list, { query: { kind: "agents.settings" } });
    expect(events.find((listed) => listed.id === event.id)?.details).toEqual(event.details);
    expect((await changeAgents((settings) => settings)).event.details).toEqual({ changed: [] });
  });

  it("records a secret setting as changed, and neither of its values reaches the event or the log", async () => {
    agentSecrets.rowsPerCall = true;
    const logged = server.logs.lines.length;
    const { event } = await changeAgents((settings) => ({ ...settings, rowsPerCall: 1_717 }));
    expect(event.details).toEqual({ changed: [{ setting: "rowsPerCall", secret: true }] });
    expect(JSON.stringify(event)).not.toContain("1717");
    expect(JSON.stringify(server.logs.lines.slice(logged))).not.toContain("1717");
  });
});
