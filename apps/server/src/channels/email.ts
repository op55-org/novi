import { isIP } from "node:net";
import { Readable } from "node:stream";
import {
  createConnectContext,
  type HostLookup,
  isLoopbackName,
  OutboundError,
  outboundSocket,
} from "@novi/connectors";
import { type FormValue, NoviError, newId } from "@novi/core";
import type SMTPConnection from "nodemailer/lib/smtp-connection";
import { z } from "zod";
import { messageText } from "../subscriptions/text.ts";
import { emailBudget, emailMessage, type Message } from "./email-message.ts";
import type { Channel } from "./registry.ts";

const line = z
  .string()
  .max(255)
  .refine((t) => !/[\r\n]/.test(t));
const settings = z.strictObject({
  host: line.refine((h) => isIP(h) !== 0 || z.hostname().safeParse(h).success),
  port: z.int().min(1).max(65535).default(587),
  security: z.enum(["tls", "starttls", "plain"]).default("starttls"),
  user: line.optional(),
  password: z.string().max(4096).optional(),
  from: z.email(),
  name: line.optional(),
  reply: z.union([z.email(), z.literal("")]).optional(),
});

function check(value: FormValue) {
  const parsed = settings.safeParse(value);
  if (!parsed.success)
    throw new NoviError("invalid-request", "Check the relay host, port and email addresses.");
  const s = parsed.data;
  if (s.security === "plain" && !isLoopbackName(s.host))
    throw new NoviError(
      "invalid-request",
      "Only a relay on this machine can use an unprotected connection. Choose TLS or STARTTLS.",
    );
  if (Boolean(s.user) !== Boolean(s.password))
    throw new NoviError(
      "invalid-request",
      "Enter both the user name and password, or leave both blank.",
    );
  return s;
}

function failure(error: unknown, timeout: boolean) {
  const code = error && typeof error === "object" && "code" in error ? error.code : "";
  const command = error && typeof error === "object" && "command" in error ? error.command : "";
  const problem = (kind: string, message: string) =>
    new NoviError("unavailable", message, { details: { kind } });
  const connection =
    "Novi could not connect to the relay or the connection closed. Check the host, port and security.";
  if (timeout || code === "ETIMEDOUT")
    return problem("timeout", "The relay took too long to answer. Check the port.");
  else if (error instanceof OutboundError)
    return problem(
      error.problem === "refused" ? "blocked" : "dns",
      error.problem === "refused"
        ? "This host is blocked. Check NOVI_ALLOWED_HOSTS and use localhost for a local relay."
        : "Novi could not resolve the host name. Check its spelling and DNS.",
    );
  else if (code === "EAUTH")
    return problem("sign-in", "The relay refused sign-in. Check the user name and password.");
  else if (command === "MAIL FROM")
    return problem("sender", "The relay refused the sender. Check the From address.");
  else if (command === "RCPT TO")
    return problem(
      "recipient",
      "The relay refused the recipient. Check that it accepts mail for this address.",
    );
  else if (
    code === "ETLS" ||
    (error instanceof Error && /certificate|TLS setup/i.test(error.message)) ||
    /CERT|SELF_SIGNED|VERIFY_LEAF/.test(String(code))
  )
    return problem(
      "tls",
      "Novi could not establish TLS. Check the security choice and that the certificate is trusted and matches the host.",
    );
  return problem("connection", connection);
}

/** SMTP through one checked connection, including any upgrade to TLS. */
interface RelayOptions {
  allowedHosts: readonly string[];
  lookup?: HostLookup;
  timeoutMs?: number;
  ca?: string;
}

/** Email delivery over a checked SMTP connection. */
export function email(options: RelayOptions) {
  return {
    id: "smtp",
    name: "Email",
    resetOn: ["host", "port", "security", "user"],
    form: {
      sections: [
        {
          controls: [
            { key: "host", kind: "text", label: "Host", required: true },
            {
              key: "port",
              kind: "number",
              label: "Port",
              min: 1,
              max: 65535,
              integer: true,
              default: 587,
              required: true,
            },
            {
              key: "security",
              kind: "choice",
              label: "Connection security",
              default: "starttls",
              options: [
                { value: "tls", label: "TLS from the start" },
                { value: "starttls", label: "Require STARTTLS" },
                { value: "plain", label: "Unprotected (this machine only)" },
              ],
            },
            { key: "user", kind: "text", label: "User name" },
            { key: "password", kind: "secret", label: "Password" },
            { key: "from", kind: "text", label: "From address", required: true },
            { key: "name", kind: "text", label: "From name" },
            { key: "reply", kind: "text", label: "Reply to" },
          ],
        },
      ],
    },
    check,
    destination: (person) => person.address,
    open(value, signal) {
      const settings = check(value);
      const relay = openRelay(settings, options, signal);
      return {
        close: relay.close,
        budget(open) {
          const encode = emailBudget(open, settings.from);
          return (part) => encode(part) !== null;
        },
        send: (target, delivery) => relay.send(target, emailMessage(delivery, settings.from)),
      };
    },
    async test(value, person, signal) {
      const address = this.destination(person);
      if (!address)
        throw new NoviError(
          "forbidden",
          "Sign in with your current address before sending a test.",
        );
      const text = "Novi can send messages with these settings.";
      await this.send(
        value,
        { email: address },
        { id: newId(), subject: "Test from Novi", text, html: `<p>${text}</p>`, files: [] },
        signal,
      );
    },
    async send(value: FormValue, to: { email: string }, message: Message, signal: AbortSignal) {
      const relay = openRelay(check(value), options, signal);
      try {
        await relay.send(to.email, message);
      } finally {
        relay.close();
      }
    },
  } satisfies Channel & {
    send(
      value: FormValue,
      to: { email: string },
      message: Message,
      signal: AbortSignal,
    ): Promise<void>;
  };
}

type Settings = z.infer<typeof settings>;

/** Nodemailer, loaded with the first message. */
async function nodemailer() {
  const [composer, connection] = await Promise.all([
    import("nodemailer/lib/mail-composer"),
    import("nodemailer/lib/smtp-connection"),
  ]);
  return { MailComposer: composer.default, SMTPConnection: connection.default };
}
type Nodemailer = Awaited<ReturnType<typeof nodemailer>>;

async function compose(
  { MailComposer }: Nodemailer,
  s: Settings,
  address: string,
  message: Message,
) {
  const domain = s.from.slice(s.from.lastIndexOf("@") + 1);
  return new MailComposer({
    from: { address: s.from, name: messageText(s.name ?? "") },
    to: { address, name: "" },
    replyTo: s.reply || undefined,
    subject: messageText(message.subject),
    messageId: `<${message.id}@${domain}>`,
    text: message.text,
    html: message.html,
    attachments: message.files,
    disableFileAccess: true,
    disableUrlAccess: true,
    newline: "windows",
    ...(message.unsubscribe?.startsWith("https://")
      ? {
          headers: {
            "List-Unsubscribe": `<${message.unsubscribe}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
        }
      : {}),
  })
    .compile()
    .build();
}

/** One authenticated connection, reopened only after a disconnect. Send sequentially. */
export function openRelay(s: Settings, options: RelayOptions, signal: AbortSignal) {
  const { resolveHost } = createConnectContext(options);
  const silence = options.timeoutMs ?? 30_000;
  let connection: SMTPConnection | undefined;
  function close() {
    const current = connection;
    connection = undefined;
    current?.close();
  }

  // The socket keeps its creation signal. Disarm the lookup timer once
  // connected so it cannot close a later message on this connection.
  async function connect({ SMTPConnection }: Nodemailer, deadline: AbortSignal, limit: number) {
    const lookup = new AbortController();
    const timer = setTimeout(() => lookup.abort(), silence);
    const socket = await outboundSocket(
      s.host,
      s.port,
      {
        resolveHost,
        caller: {
          reaching: "mail relays",
          privateByDefault: true,
          decompress: false,
          honorsWaits: false,
        },
      },
      AbortSignal.any([signal, lookup.signal]),
    ).finally(() => clearTimeout(timer));
    if (deadline.aborted) {
      socket.destroy();
      deadline.throwIfAborted();
    }
    const client = new SMTPConnection({
      host: s.host,
      port: s.port,
      connection: socket,
      secure: s.security === "tls",
      requireTLS: s.security === "starttls",
      ignoreTLS: s.security === "plain",
      tls: {
        rejectUnauthorized: true,
        ...(options.ca ? { ca: options.ca } : {}),
        ...(isIP(s.host) ? {} : { servername: s.host }),
      },
      connectionTimeout: limit,
      greetingTimeout: limit,
      socketTimeout: silence,
      socketCloseTimeout: 0,
    });
    connection = client;
    client.on("error", () => {
      if (connection === client) connection = undefined;
    });
    client.on("end", () => {
      if (connection === client) connection = undefined;
    });
    await exchange(client, deadline, (done) => client.connect(done));
    if (s.user)
      await exchange(client, deadline, (done) =>
        client.login({ user: s.user, pass: s.password }, done),
      );
    return client;
  }
  return {
    close,
    async send(address: string, message: Message) {
      if (!z.email().safeParse(address).success)
        throw new NoviError("invalid-request", "Check the recipient’s email address.");
      signal.throwIfAborted();
      const library = await nodemailer();
      const bytes = await compose(library, s, address, message);
      const limit = 120_000 + Math.ceil(bytes.length / 32768) * 1000;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(limit)]);
      let submitted = false;
      try {
        const client = connection ?? (await connect(library, deadline, limit));
        const data = Readable.from([bytes]);
        // Nodemailer only reads the stream after permission to send DATA.
        data.once("end", () => {
          submitted = true;
        });
        await exchange(client, deadline, (done) =>
          client.send({ from: s.from, to: [address] }, data, done),
        );
      } catch (error) {
        close();
        if (
          submitted &&
          !(error instanceof Error && "responseCode" in error && Number(error.responseCode) >= 400)
        )
          throw new NoviError(
            "unavailable",
            "The relay closed without confirming delivery. A message may have arrived.",
            { details: { kind: "unknown" } },
          );
        throw failure(error, deadline.aborted);
      }
    },
  };
}

function exchange(
  client: SMTPConnection,
  signal: AbortSignal,
  start: (done: (error?: Error | null) => void) => void,
) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      done(signal.reason);
      client.close();
    };
    const end = () => done(new Error("Connection closed"));
    function done(error?: Error | null) {
      client.off("error", done);
      client.off("end", end);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    }
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    client.once("error", done);
    client.once("end", end);
    start(done);
  });
}
