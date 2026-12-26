import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, subscriptionRoutes as routes } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { email } from "../src/channels/email.ts";
import { emailMessage } from "../src/channels/email-message.ts";
import { channelConfigs } from "../src/db/schema.ts";
import { createTestServer } from "./support/server.ts";
import { smtpServer } from "./support/smtp.ts";
import { waitFor } from "./support/waiting.ts";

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
    expect(saved.secrets).toEqual({ password: { set: true } });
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
      ).toContain("“Password” again");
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
    expect(cleared.secrets).toEqual({});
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

it.each(["hidden", "refuse", "pretend", "inject"] as const)(
  "never sends credentials or mail in clear text on %s STARTTLS",
  async (upgrade) => {
    const relay = await smtpServer({
      tls: "starttls",
      upgrade,
      key: readFileSync(key, "utf8"),
      cert: readFileSync(cert, "utf8"),
    });
    try {
      const channel = email({ allowedHosts: [], timeoutMs: 450 });
      await expect(
        channel.send(
          { ...settings, security: "starttls", port: relay.port },
          to,
          message,
          new AbortController().signal,
        ),
      ).rejects.toThrow();
      expect(relay.commands.join("\n")).not.toMatch(/^(AUTH|MAIL FROM|RCPT TO|DATA)/m);
      expect(relay.messages).toHaveLength(0);
    } finally {
      relay.close();
    }
  },
);

for (const [name, san, dates] of [
  ["other", "DNS:other.example.org", []],
  ["name only", "DNS:localhost", []],
  ["expired", "IP:127.0.0.1", ["-not_before", "20200101000000Z", "-not_after", "20200102000000Z"]],
  ["future", "IP:127.0.0.1", ["-not_before", "20400101000000Z", "-not_after", "20400102000000Z"]],
] as const) {
  it.each(["tls", "starttls"] as const)(
    `refuses a trusted ${name} certificate over %s`,
    async (tls) => {
      const file = join(folder, name);
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-key",
          key,
          "-subj",
          "/CN=localhost",
          "-addext",
          `subjectAltName=${san}`,
          "-out",
          file,
          ...dates,
        ],
        { stdio: "ignore" },
      );
      const ca = readFileSync(file, "utf8");
      const relay = await smtpServer({ tls, cert: ca, key: readFileSync(key, "utf8") });
      try {
        await expect(
          email({ allowedHosts: [], ca }).send(
            { ...settings, security: tls, port: relay.port },
            to,
            message,
            new AbortController().signal,
          ),
        ).rejects.toThrow(/TLS|certificate/);
        expect(relay.messages).toHaveLength(0);
      } finally {
        relay.close();
      }
    },
  );
}

it("bounds an unfinished greeting and closes the socket", async () => {
  const relay = await smtpServer({ flood: true });
  try {
    await expect(
      email({ allowedHosts: [] }).send(
        { ...settings, port: relay.port },
        to,
        message,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    await waitFor(() => relay.open === 0, "the end of the connection");
    expect(relay.flooded).toBeLessThan(8 * 1024 * 1024);
  } finally {
    relay.close();
  }
});

it("allows progress past one silence interval", async () => {
  // Six answers and more, each well within the interval and together past it.
  const relay = await smtpServer({ delayMs: 300 });
  try {
    await email({ allowedHosts: [], timeoutMs: 1_500 }).send(
      { ...settings, port: relay.port },
      to,
      message,
      new AbortController().signal,
    );
    expect(relay.messages).toHaveLength(1);
  } finally {
    relay.close();
  }
});

it("closes a conversation stopped during DATA", async () => {
  const relay = await smtpServer({ holdData: true });
  const controller = new AbortController();
  try {
    const sent = email({ allowedHosts: [] }).send(
      { ...settings, port: relay.port },
      to,
      message,
      controller.signal,
    );
    await waitFor(() => relay.commands.includes("DATA"), "the conversation's DATA");
    controller.abort();
    await expect(sent).rejects.toThrow();
    await waitFor(() => relay.open === 0, "the end of the connection");
  } finally {
    relay.close();
  }
});

it("keeps dots, line endings, fake headers and addresses inside one message", async () => {
  const relay = await smtpServer();
  try {
    const text =
      ["\r\n", "\n", "\r", "\r\r\n", "\n\r"]
        .map((e) => `foo${e}.${e}MAIL FROM:<other@example.org>${e}..abc`)
        .join("\r\n") +
      "\u0000\u2028" +
      "x".repeat(5000);
    const channel = email({ allowedHosts: [] });
    const input = { ...settings, port: relay.port, name: '"Copy" <other@example.org>, Other' };
    expect(() => channel.check({ ...input, name: "name\r\nBcc: other@example.org" })).toThrow();
    await channel.send(
      input,
      to,
      {
        ...message,
        subject: "one\r\nBcc: test\nX-Injected: yes",
        text,
        html: text,
        files: [{ filename: "rows.csv", contentType: "text/csv", content: Buffer.from(text) }],
        unsubscribe: "http://localhost/unsubscribe?token=test",
      },
      new AbortController().signal,
    );
    expect(relay.messages).toHaveLength(1);
    expect(relay.commands.filter((c) => c.startsWith("MAIL FROM"))).toEqual([
      "MAIL FROM:<novi@example.org>",
    ]);
    const wire = relay.messages[0] ?? "";
    expect(wire).not.toMatch(/\r(?!\n)|(?<!\r)\n|^(?:Bcc:|X-Injected:|List-Unsubscribe:)/im);
    expect(wire.match(/^From: .+$/gim)).toHaveLength(1);
    expect(wire).toContain(`Message-ID: <${message.id}@example.org>`);
  } finally {
    relay.close();
  }
});

it("includes both one-click headers over HTTPS", async () => {
  const relay = await smtpServer();
  try {
    const url = "https://novi.example.org/unsubscribe?token=a";
    await email({ allowedHosts: [] }).send(
      { ...settings, port: relay.port },
      to,
      { ...message, unsubscribe: url },
      new AbortController().signal,
    );
    expect(relay.messages[0]).toContain(`List-Unsubscribe: <${url}>`);
    expect(relay.messages[0]).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
  } finally {
    relay.close();
  }
});

it("leaves out a part that would exceed the encoded message limit", async () => {
  const relay = await smtpServer();
  try {
    const big = emailMessage(
      {
        id: newId(),
        token: "secret",
        origin: "http://localhost",
        report: {
          name: "Report",
          title: "Report",
          owner: "Owner",
          open: "http://localhost",
          parts: [{ kind: "csv", content: Buffer.alloc(8 * 1024 * 1024, 97) }],
        },
      },
      settings.from,
    );
    await email({ allowedHosts: [] }).send(
      { ...settings, port: relay.port },
      to,
      big,
      new AbortController().signal,
    );
    expect(Buffer.byteLength(relay.messages[0] ?? "")).toBeLessThanOrEqual(10 * 1024 * 1024);
    expect(relay.messages[0]).toContain("did not fit");
  } finally {
    relay.close();
  }
});
