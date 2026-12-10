import { readFileSync } from "node:fs";
import { authRoutes, meRoutes, userRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rateLimits, users } from "../src/db/schema.ts";
import { ensureSetupLink } from "../src/identity/accounts.ts";
import { COMMON_PASSWORD, isCommonPassword } from "../src/identity/common-passwords/index.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A password among the most used is refused wherever one is set (setup, an
 * invitation, a reset, a change), as an error of its field, compared as it
 * is hashed (normalized to NFC, otherwise exactly), and before anything is
 * counted; one set before is not checked when someone signs in with it.
 */

let server: TestServer;
beforeAll(async () => {
  server = await createTestServer();
});
afterAll(async () => {
  await server.stop();
});

const tokenOf = (url: string | undefined) => url?.split("#token=")[1] ?? "";

/** The refusal of a common password at `field`. */
function refusedAt(answer: { status: number; body: unknown }, field: string) {
  expect(answer.status).toBe(400);
  const { error } = answer.body as {
    error: { message: string; details: { issues: { path: string; message: string }[] } };
  };
  expect(error.message).toBe(COMMON_PASSWORD);
  expect(error.details.issues).toEqual([{ path: `body.${field}`, message: COMMON_PASSWORD }]);
}

describe("a common password", () => {
  let admin: TestClient;

  it("is refused at setup, and the same link then takes another", async () => {
    const token = tokenOf((await ensureSetupLink(server.services)) ?? undefined);
    const setup = (password: string) =>
      server.client().call(authRoutes.setup, {
        body: { token, email: "admin@example.com", name: "Ada Admin", password },
      });
    refusedAt(await setup("qwertyuiop"), "password");
    admin = server.client();
    await admin.ok(authRoutes.setup, {
      body: { token, email: "admin@example.com", name: "Ada Admin", password: "correct horse" },
    });
  });

  it("is refused from an invitation and a reset link, which stay usable", async () => {
    const invited = await admin.ok(userRoutes.create, {
      body: { email: "bo@example.com", name: "Bo" },
    });
    const invitation = tokenOf(invited.invitation?.url);
    const complete = (token: string, password: string) =>
      server.client().call(authRoutes.completeLink, { body: { token, password } });
    refusedAt(await complete(invitation, "football"), "password");
    expect((await complete(invitation, "a good password")).status).toBe(200);

    const reset = await admin.ok(userRoutes.passwordReset, { params: { id: invited.user.id } });
    refusedAt(await complete(tokenOf(reset.url), "superman"), "password");
    expect((await complete(tokenOf(reset.url), "another good password")).status).toBe(200);
  });

  it("is refused as a change, before the current password is checked or counted", async () => {
    const me = await admin.me();
    const change = (newPassword: string) =>
      admin.call(meRoutes.changePassword, {
        body: { currentPassword: "correct horse", newPassword },
      });
    refusedAt(await change("baseball"), "newPassword");
    const counted = await server.services.db.select().from(rateLimits);
    expect(counted.filter((row) => row.key.startsWith("password-check"))).toEqual([]);
    // Compared exactly: another way of writing it is not on the list.
    expect(isCommonPassword("Baseball and more")).toBe(false);
    expect((await change("Baseball and more")).status).toBe(200);
    expect(me.user.email).toBe("admin@example.com");
  });

  it("set before is not checked when someone signs in with it", async () => {
    const hash = await server.services.passwords.hash("football");
    await server.services.db
      .update(users)
      .set({ passwordHash: hash })
      .where(eq(users.email, "bo@example.com"));
    await server
      .client()
      .ok(authRoutes.signIn, { body: { email: "bo@example.com", password: "football" } });
  });
});

describe("the list of common passwords", () => {
  const list = readFileSync(
    new URL("../src/identity/common-passwords/passwords.txt", import.meta.url),
    "utf8",
  )
    .split("\n")
    .filter((line) => line !== "");

  it("holds 10,000 passwords Novi would otherwise take, each once, as they are hashed", () => {
    expect(list).toHaveLength(10_000);
    expect(new Set(list).size).toBe(10_000);
    for (const password of list) {
      expect(password.length).toBeGreaterThanOrEqual(8);
      expect(password.length).toBeLessThanOrEqual(256);
      expect(password.normalize("NFC")).toBe(password);
    }
    expect(list.slice(0, 3)).toEqual(["password", "12345678", "123456789"]);
  });
});
