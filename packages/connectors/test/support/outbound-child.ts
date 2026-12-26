import { text } from "node:stream/consumers";
import { createConnectContext } from "../../src/context.ts";
import {
  type OutboundError,
  openOutbound,
  prepareOutbound,
  STORAGE_CALLER,
} from "../../src/outbound.ts";

// A process of its own, since Node reads NODE_EXTRA_CA_CERTS once as it
// starts: opens the address it is given on this machine with the authority
// it is given, and writes the answer's status, or why there was none.
const { url, ca } = JSON.parse(await text(process.stdin)) as { url: string; ca: string };
const { resolveHost } = createConnectContext({ allowedHosts: ["127.0.0.1"] });
const target = await prepareOutbound(url, {
  caller: STORAGE_CALLER,
  resolveHost,
  loopbackHttp: [],
});
const { signal } = new AbortController();
const said = await openOutbound(target, { signal, timeoutMs: 10_000, maxBytes: 1000, ca }).then(
  ({ status, body }) => {
    body.destroy();
    return String(status);
  },
  (error: OutboundError) => error.problem,
);
process.stdout.write(`${said}\n`);
