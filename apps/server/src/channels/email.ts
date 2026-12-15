import { isIP } from "node:net";
import {
  createConnectContext,
  type HostLookup,
  isLoopbackName,
  OutboundError,
  outboundSocket,
} from "@novi/connectors";
import { type FormValue, NoviError } from "@novi/core";
import { createTransport } from "nodemailer";
import { z } from "zod";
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
    return problem("timeout", "The relay took too long to answer. Check the port and try again.");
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
export function email(options: {
  allowedHosts: readonly string[];
  lookup?: HostLookup;
  timeoutMs?: number;
  ca?: string;
}): Channel {
  const { resolveHost } = createConnectContext(options);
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
    async send(value, to, message, signal) {
      const s = check(value);
      if (!z.email().safeParse(to.email).success)
        throw new NoviError("invalid-request", "Check the recipient’s email address.");
      const ms = options.timeoutMs ?? 30000;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
      try {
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
          deadline,
        );
        try {
          deadline.throwIfAborted();
          const transport = createTransport({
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
            ...(s.user ? { auth: { user: s.user, pass: s.password } } : {}),
            connectionTimeout: ms,
            greetingTimeout: ms,
            socketTimeout: ms,
            disableFileAccess: true,
            disableUrlAccess: true,
          });
          await transport.sendMail({
            from: { address: s.from, name: s.name ?? "" },
            to: { address: to.email, name: "" },
            replyTo: s.reply || undefined,
            subject: message.subject.replace(/[\r\n]+/g, " "),
            messageId: `<${message.id}@novi.invalid>`,
            text: message.text,
            html: message.html,
            attachments: message.files,
            ...(message.unsubscribe
              ? {
                  headers: {
                    "List-Unsubscribe": `<${message.unsubscribe}>`,
                    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
                  },
                }
              : {}),
          });
        } finally {
          socket.destroy();
        }
      } catch (error) {
        throw failure(error, deadline.aborted);
      }
    },
  };
}
