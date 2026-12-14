import { lookup } from "node:dns/promises";

/**
 * Resolves `localhost` to the loopback address a test server listens on,
 * the name its certificate carries; every other name as the system does.
 */
export const localhostLookup = (host: string): Promise<{ address: string; family: number }[]> =>
  host === "localhost"
    ? Promise.resolve([{ address: "127.0.0.1", family: 4 }])
    : lookup(host, { all: true, verbatim: true });
