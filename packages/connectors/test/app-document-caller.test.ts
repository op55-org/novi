import { describe, expect, it } from "vitest";
import {
  APP_DOCUMENT_CALLER,
  createConnectContext,
  type HostLookup,
  OutboundError,
  prepareOutbound,
  SERVICE_CALLER,
} from "../src/index.ts";

/**
 * Where the documents apps are identified by may be read. The address is
 * chosen by whoever asks to connect, so only public ones are reached, even
 * where the operator names a private one for data sources. Nothing is sent
 * in any of these.
 */

/** What each name resolves to; any other is not found. */
const NAMES: Record<string, string[]> = {
  "app.example": ["93.184.216.34"],
  "internal.example": ["10.1.2.3"],
  "shared.example": ["100.64.0.9"],
  "documentation.example": ["203.0.113.7"],
  "here.example": ["127.0.0.1"],
  localhost: ["127.0.0.1"],
  "metadata.example": ["169.254.169.254"],
  "ula.example": ["fd00::5"],
  "mapped.example": ["::ffff:10.1.2.3"],
};
const lookup: HostLookup = async (host) => {
  const found = NAMES[host];
  if (!found) throw new Error("not found");
  return found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};

/** What asking for `url` comes to: `reached`, or why it is refused. */
async function outcome(url: string, allowedHosts: string[] = [], caller = APP_DOCUMENT_CALLER) {
  const { resolveHost } = createConnectContext({ allowedHosts, lookup });
  try {
    await prepareOutbound(url, { caller, resolveHost, loopbackHttp: [] });
    return "reached";
  } catch (error) {
    if (!(error instanceof OutboundError)) throw error;
    return error.problem;
  }
}

describe("an app's document", () => {
  it("is read at a public address over https", async () => {
    expect(await outcome("https://app.example/client.json")).toBe("reached");
  });

  it.each([
    ["a private network's name", "https://internal.example/client.json"],
    ["a private address", "https://10.1.2.3/client.json"],
    ["a shared carrier address", "https://shared.example/client.json"],
    ["a documentation address", "https://documentation.example/client.json"],
    ["a unique local IPv6 address", "https://ula.example/client.json"],
    ["a private address written as IPv6", "https://mapped.example/client.json"],
    ["a name that leads to this machine", "https://here.example/client.json"],
    ["this machine", "https://127.0.0.1/client.json"],
    ["this machine by name", "https://localhost/client.json"],
    ["a cloud's metadata service", "https://metadata.example/client.json"],
  ])("is not read at %s, nor when the operator names it", async (_, url) => {
    expect(await outcome(url)).toBe("refused");
    const { hostname } = new URL(url);
    const named = [hostname, "10.0.0.0/8", "100.64.0.0/10", "203.0.113.0/24", "fd00::/8"];
    expect(await outcome(url, [...named, "127.0.0.0/8"])).toBe("refused");
  });

  it("is not reached where the operator's list leaves its host out", async () => {
    expect(await outcome("https://app.example/client.json", ["db.internal"])).toBe("refused");
    expect(await outcome("https://app.example/client.json", ["app.example"])).toBe("reached");
  });

  it("is not read over plain http", async () => {
    expect(await outcome("http://app.example/client.json")).toBe("insecure");
  });

  it("is stricter than a synced source's service, which the operator may put on a private network", async () => {
    const named = ["internal.example"];
    expect(await outcome("https://internal.example/x", named, SERVICE_CALLER)).toBe("reached");
    expect(await outcome("https://internal.example/x", named)).toBe("refused");
  });
});
