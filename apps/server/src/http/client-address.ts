import { BlockList, isIP } from "node:net";

/**
 * The client's address. The peer's address is the client's unless the peer
 * is a proxy the operator listed in `NOVI_TRUSTED_PROXIES`; then the
 * `X-Forwarded-For` chain is read from the right, skipping trusted proxies,
 * and the first address that is not one is the client's. Headers from
 * anyone else are ignored, so a client cannot choose its own address (and
 * so dodge per-address rate limits).
 */

/** `::ffff:10.0.0.1` is `10.0.0.1`. */
function normalize(address: string): string {
  const trimmed = address.trim();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(trimmed);
  return mapped ? mapped[1]! : trimmed;
}

export type AddressResolver = (
  peer: string | null,
  forwardedFor: string | undefined,
) => string | null;

export function createAddressResolver(trustedProxies: readonly string[]): AddressResolver {
  const trusted = new BlockList();
  for (const entry of trustedProxies) {
    const [address, prefix] = entry.split("/") as [string, string | undefined];
    const type = isIP(address) === 6 ? "ipv6" : "ipv4";
    if (prefix === undefined) trusted.addAddress(address, type);
    else trusted.addSubnet(address, Number(prefix), type);
  }
  const isTrusted = (address: string) => {
    const family = isIP(address);
    return family !== 0 && trusted.check(address, family === 6 ? "ipv6" : "ipv4");
  };

  return (peer, forwardedFor) => {
    if (peer === null) return null;
    const client = normalize(peer);
    if (!isTrusted(client) || forwardedFor === undefined) return client;
    const chain = forwardedFor
      .split(",")
      .map(normalize)
      .filter((address) => isIP(address) !== 0);
    for (let index = chain.length - 1; index >= 0; index--) {
      const address = chain[index]!;
      if (!isTrusted(address)) return address;
    }
    return chain[0] ?? client;
  };
}

/** The peer address from the Node adapter's bindings (`env.incoming.socket`); null elsewhere. */
export function peerAddress(env: unknown): string | null {
  if (typeof env !== "object" || env === null || !("incoming" in env)) return null;
  const incoming = env.incoming;
  if (typeof incoming !== "object" || incoming === null || !("socket" in incoming)) return null;
  const socket = incoming.socket;
  if (typeof socket !== "object" || socket === null || !("remoteAddress" in socket)) return null;
  return typeof socket.remoteAddress === "string" ? socket.remoteAddress : null;
}
