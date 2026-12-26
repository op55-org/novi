import { once } from "node:events";
import { createConnectContext, type OutboundCaller, outboundSocket } from "@novi/connectors";
import { type FormValue, NoviError } from "@novi/core";
import { type Channel, type ChannelRules, messageText, type Report } from "@novi/server";
import { z } from "zod";

/**
 * A channel of one's own: a pager gateway that takes one line of JSON for
 * each page and answers `ok`. Its connections go through the outbound
 * module, held to the operator's host rules.
 */

const GATEWAY: OutboundCaller = {
  reaching: "pager gateways",
  privateByDefault: true,
  decompress: false,
  honorsWaits: false,
};

const settingsSchema = z.strictObject({ host: z.string(), port: z.int(), key: z.string() });

/** What one page may hold of a report: its words, and how large its pictures are. */
const wordsOf = (part: Report["parts"][number]): string => {
  switch (part.kind) {
    case "heading":
    case "text":
      return messageText(part.text);
    case "picture":
      return `${part.title}: a picture of ${part.content.length} bytes. ${part.description}`;
    case "table":
      return part.lines.map((line) => line.join(" ")).join("; ");
    default:
      return "";
  }
};

export function pager({ allowedHosts }: ChannelRules): Channel {
  const { resolveHost } = createConnectContext({ allowedHosts });
  const check = (value: FormValue) => {
    const parsed = settingsSchema.safeParse(value);
    if (!parsed.success) {
      throw new NoviError("invalid-request", "Enter the gateway's host, port, and key.");
    }
    return parsed.data;
  };
  async function page(value: FormValue, line: Record<string, string>, signal: AbortSignal) {
    const { host, port, key } = check(value);
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    try {
      const socket = await outboundSocket(host, port, { caller: GATEWAY, resolveHost }, bounded);
      try {
        socket.write(`${JSON.stringify({ key, ...line })}\n`);
        const [answer] = await once(socket, "data", { signal: bounded });
        if (String(answer).trim() !== "ok") throw new Error("Refused.");
      } finally {
        socket.destroy();
      }
    } catch {
      // Nothing the gateway said, and no address, reaches the log or the page.
      throw new NoviError("unavailable", "The pager gateway did not take the page.", {
        details: { kind: "gateway" },
      });
    }
  }
  return {
    id: "pager",
    name: "Pager",
    form: {
      sections: [
        {
          controls: [
            { kind: "text", key: "host", label: "Gateway", required: true },
            { kind: "number", key: "port", label: "Port", required: true, integer: true },
            { kind: "secret", key: "key", label: "Key", required: true },
          ],
        },
      ],
    },
    resetOn: ["host", "port"],
    check,
    destination: (person) => person.address,
    test: (value, person, signal) =>
      page(value, { to: person.address ?? "", text: "A test from Novi." }, signal),
    open: (value, signal) => ({
      send: (to, { id, report, origin, token }) =>
        page(
          value,
          {
            id,
            to,
            text: [report.title, ...report.parts.map(wordsOf)].join("\n"),
            stop: `${origin}/unsubscribe#${token}`,
          },
          signal,
        ),
      close() {},
    }),
  };
}
