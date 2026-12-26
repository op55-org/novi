import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Driver } from "@novi/connectors";
import { datasourceRoutes, type FormSpec } from "@novi/core";
import { postgres } from "@novi/sql";
import { afterAll, beforeAll, expect, it } from "vitest";
import { dataSources } from "../src/db/schema.ts";
import { createFakeDriver, fakeState } from "./support/fake-driver.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A form's setting that holds certificates (a control's `certificates`),
 * given a private key by mistake: refused in words, on every way a form is
 * sent, and neither stored, passed on, answered with, nor logged.
 */

const state = fakeState();
const plain = createFakeDriver(state);
const form: FormSpec = {
  sections: [
    ...plain.form.sections,
    {
      controls: [
        { kind: "secret", key: "authority", label: "CA certificate (PEM)", certificates: true },
      ],
    },
  ],
};
const driver: Driver = { ...plain, form };

let server: TestServer;
let admin: TestClient;
let key = "";
let cert = "";

beforeAll(async () => {
  const folder = mkdtempSync(join(tmpdir(), "novi-pasted-"));
  const [keyFile, certFile] = [join(folder, "key"), join(folder, "cert")];
  try {
    const request = "req -x509 -newkey rsa:2048 -nodes -subj /CN=proxy.internal -days 1".split(" ");
    execFileSync("openssl", [...request, "-keyout", keyFile, "-out", certFile], {
      stdio: "ignore",
    });
    [key, cert] = [readFileSync(keyFile, "utf8"), readFileSync(certFile, "utf8")];
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  server = await createTestServer({ engines: [{ driver, dialect: postgres }] });
  admin = await server.setupAdmin();
});
afterAll(() => server.stop());

it("refuses a private key given for a certificate, and keeps none of it anywhere", async () => {
  state.password = "right";
  const settings = { host: "db.internal", database: "shop", password: "right" };
  const add = (name: string, authority: string) => ({
    body: { name, engine: "fake", access: "none" as const, settings: { ...settings, authority } },
  });
  const saved = await admin.ok(datasourceRoutes.create, add("Proxied", cert));
  expect(saved.secrets.authority).toEqual({ set: true });
  const stored = await server.services.db.select().from(dataSources);
  const connects = state.connects.length;

  const refusals = [];
  for (const authority of [key, `${cert}${key}`]) {
    refusals.push(
      await admin.fails(datasourceRoutes.create, add("Another", authority), "invalid-request"),
      await admin.fails(
        datasourceRoutes.test,
        { body: { engine: "fake", settings: { ...settings, authority } } },
        "invalid-request",
      ),
      await admin.fails(
        datasourceRoutes.update,
        {
          params: { id: saved.id },
          body: {
            settings: { ...settings, authority },
            settingsVersion: saved.settingsVersion,
          },
        },
        "invalid-request",
      ),
    );
  }
  for (const { message, details } of refusals) {
    expect(message).toMatch(/^CA certificate \(PEM\) holds a private key.*Paste only/);
    expect(details).toEqual({ field: "authority" });
  }
  // The one saved is as it was, no other was made, and no driver was given the key.
  expect(await server.services.db.select().from(dataSources)).toEqual(stored);
  expect(state.connects).toHaveLength(connects);
  const said = JSON.stringify([refusals, server.logs.lines]);
  for (const line of key.split("\n").filter((each) => each !== "" && !each.startsWith("-----"))) {
    expect(said).not.toContain(line);
  }
});
