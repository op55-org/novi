import { lookup } from "node:dns/promises";
import { createServer } from "node:net";

/**
 * Resolves `localhost` to the loopback address a test server listens on,
 * the name its certificate carries; every other name as the system does.
 */
export const localhostLookup = (host: string): Promise<{ address: string; family: number }[]> =>
  host === "localhost"
    ? Promise.resolve([{ address: "127.0.0.1", family: 4 }])
    : lookup(host, { all: true, verbatim: true });

/** A port of the loopback address that nothing listens on. */
export function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 1;
      server.close(() => resolve(port));
    });
  });
}
