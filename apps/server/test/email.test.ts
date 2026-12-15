import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, subscriptionRoutes as routes } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { email } from "../src/channels/email.ts";
import { channelConfigs } from "../src/db/schema.ts";
import { createTestServer } from "./support/server.ts";
import { smtpServer } from "./support/smtp.ts";

const folder = mkdtempSync(join(tmpdir(), "novi-cert-"));
const key = join(folder, "key"),
  cert = join(folder, "cert");
beforeAll(() => {
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
    ],
    { stdio: "ignore" },
  );
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const to = { name: "Reader", userId: newId(), email: "reader@example.org" };
const message = {
  id: newId(),
  subject: "Hello\r\nBcc: nobody@example.org",
  text: "test",
  html: "test",
  files: [],
};
const settings = {
  host: "127.0.0.1",
  user: "relay",
  password: "secret123",
  from: "novi@example.org",
  security: "plain",
};
it.each(["tls", "starttls"] as const)("checks the relay certificate over %s", async (tls) => {
  const ca = readFileSync(cert, "utf8");
  const server = await smtpServer({ tls, key: readFileSync(key, "utf8"), cert: ca });
  try {
    const channel = email({ allowedHosts: [], ca });
    const value = channel.check({ ...settings, port: server.port, security: tls });
    await channel.send(value, to, message, new AbortController().signal);
    expect(server.messages).toHaveLength(1);
    expect(server.messages[0]).not.toMatch(/^Bcc:/im);
    await expect(
      email({ allowedHosts: [] }).send(value, to, message, new AbortController().signal),
    ).rejects.toThrow(/certificate/);
  } finally {
    server.close();
  }
});
it.each([
  ["auth", /sign-in/],
  ["sender", /sender/],
  ["stall", /too long/],
  ["disconnect", /closed/],
] as const)("explains %s without relay text", async (fail, words) => {
  const server = await smtpServer({ fail });
  try {
    const channel = email({ allowedHosts: [], timeoutMs: fail === "stall" ? 150 : 3000 });
    const result = channel.send(
      channel.check({ ...settings, port: server.port }),
      to,
      message,
      new AbortController().signal,
    );
    await expect(result).rejects.toThrow(words);
    await expect(result).rejects.not.toThrow(/do-not-repeat/);
  } finally {
    server.close();
  }
});
it("only saves tested settings, binds secrets to the destination and never discloses them", async () => {
  const server = await createTestServer(),
    relay = await smtpServer();
  try {
    const admin = await server.setupAdmin();
    const [channel] = await admin.ok(routes.channels, {});
    if (!channel) throw new Error();
    const body = { id: channel.id, revision: 0, value: { ...settings, port: relay.port } };
    expect(channel.ready).toBe(false);
    const saved = await admin.ok(routes.test, { body });
    expect(saved.ready).toBe(true);
    expect(relay.messages).toHaveLength(1);
    expect(
      JSON.stringify([
        saved,
        await server.services.db.select().from(channelConfigs),
        server.logs.lines,
      ]),
    ).not.toContain(settings.password);
    const refused = await smtpServer({ fail: "auth" });
    try {
      const result = await admin.call(routes.test, {
        body: { ...body, revision: saved.revision, value: { ...body.value, port: refused.port } },
      });
      expect(result.status).toBe(503);
      expect(JSON.stringify(server.logs.lines)).toContain("sign-in");
      expect(JSON.stringify([result.body, server.logs.lines])).not.toMatch(
        /secret123|do-not-repeat/,
      );
      expect(await admin.ok(routes.channels, {})).toEqual([saved]);
    } finally {
      refused.close();
    }
    expect((await admin.call(routes.test, { body })).status).toBe(409);
    for (const change of [{ host: "localhost" }, { port: 123 }]) {
      expect(
        JSON.stringify(
          (
            await admin.call(routes.test, {
              body: {
                id: channel.id,
                revision: saved.revision,
                value: { ...saved.value, ...change },
              },
            })
          ).body,
        ),
      ).toContain("password again");
    }
    expect(
      (
        await admin.ok(routes.test, {
          body: { id: channel.id, revision: saved.revision, value: saved.value },
        })
      ).revision,
    ).toBe(2);
    const cleared = await admin.ok(routes.test, {
      body: {
        id: channel.id,
        revision: 2,
        value: {
          host: settings.host,
          port: relay.port,
          security: "plain",
          from: settings.from,
          password: null,
        },
      },
    });
    expect(cleared.secrets).toEqual([]);
    expect(cleared.value).not.toHaveProperty("user");
  } finally {
    relay.close();
    await server.stop();
  }
});

it("requires a local address for plain delivery and pins all connections to the outbound rules", async () => {
  const abort = new AbortController();
  const relay = await smtpServer();
  try {
    const channel = email({ allowedHosts: ["other.example.org"] });
    await expect(
      channel.send({ ...settings, port: relay.port }, to, message, abort.signal),
    ).rejects.toThrow(/blocked/);
    await expect(
      channel.send(
        { ...settings, host: "other.example.org", port: relay.port },
        to,
        message,
        abort.signal,
      ),
    ).rejects.toThrow(/unprotected/);
    const badName = email({
      allowedHosts: [],
      lookup: async () => {
        throw new Error("do-not-repeat");
      },
    });
    await expect(
      badName.send(
        { ...settings, port: relay.port, host: "missing.example.org", security: "tls" },
        to,
        message,
        abort.signal,
      ),
    ).rejects.toThrow(/resolve/);
    expect(relay.messages).toHaveLength(0);
  } finally {
    relay.close();
  }
});

it("tries checked alternatives from one lookup of localhost", async () => {
  const relay = await smtpServer();
  let calls = 0;
  try {
    const channel = email({
      allowedHosts: [],
      lookup: async () => {
        calls++;
        return [
          { address: "::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ];
      },
    });
    await channel.send(
      { ...settings, host: "localhost", port: relay.port },
      to,
      message,
      new AbortController().signal,
    );
    expect(calls).toBe(1);
    expect(relay.messages).toHaveLength(1);
  } finally {
    relay.close();
  }
});
it.each([
  ["localhost", "192.0.2.1"],
  ["relay.example.org", "127.0.0.1"],
])("refuses a loopback mismatch for %s", async (host, address) => {
  const channel = email({ allowedHosts: [], lookup: async () => [{ address, family: 4 }] });
  await expect(
    channel.send(
      { ...settings, host, port: 3203, security: "tls" },
      to,
      message,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/blocked/);
});
