import { type connect as connectPlain, isIP, type Socket } from "node:net";
import { type ConnectionOptions, connect, type TLSSocket } from "node:tls";
import {
  createConnectContext,
  type HostLookup,
  outboundCause,
  outboundSocket,
  SIGN_IN_CALLER,
} from "@novi/connectors";
import { Client, ResultCodeError } from "ldapts";
import { SignInError } from "../providers.ts";
import { type LdapSettings, portOf } from "./settings.ts";

/**
 * One connection to a directory, for one sign-in or one check, held to
 * what every connection of Novi's is:
 *
 * - It goes through the outbound module, to the address the operator's
 *   host rules checked and no other. `ldapts` is handed that socket and
 *   can open none itself: it would otherwise connect again, by name, when
 *   one closes.
 * - It is encrypted before anything is sent on it, from its start or by
 *   StartTLS, and the certificate must be for the host the administrator
 *   entered and signed by an authority of the system's or the one they
 *   gave. Only where the administrator chose so is it left open.
 * - All of it, from looking the name up to the last answer, has one time
 *   limit, and what the directory may send has a bound.
 *
 * What can go wrong is thrown as a `SignInError` in Novi's words: never
 * the directory's, which `ldapts` puts in its errors' messages.
 */

export interface ConnectionLimits {
  /** The longest the whole exchange may take, in milliseconds. */
  timeoutMs: number;
  /** The most bytes the directory may send in it. */
  maxBytes: number;
  /** Name resolution, for tests; the system's when absent. */
  lookup?: HostLookup | undefined;
}

/** How far a connection got before it failed. */
type Stage = "connecting" | "securing" | "asking";

type Place = Pick<LdapSettings, "host" | "security" | "port" | "caCertificate">;

/** A directory that cannot be used as it is set up, in words for the administrator. */
export const misconfigured = (said: string) => new SignInError("invalid-response", null, said);

/** The result code of a directory's answer (RFC 4511, appendix A), if that is what an error is. */
export const resultCode = (error: unknown): number | null =>
  error instanceof ResultCodeError ? error.code : null;

/** Opens a connection, has `use` ask what it needs on it, and closes it, whatever happened. */
export async function withDirectory<T>(
  allowedHosts: readonly string[],
  place: Place,
  limits: ConnectionLimits,
  use: (client: Client) => Promise<T>,
): Promise<T> {
  const { resolveHost } = createConnectContext({
    allowedHosts,
    ...(limits.lookup ? { lookup: limits.lookup } : {}),
  });
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), limits.timeoutMs);
  let socket: Socket | undefined;
  let client: Client | undefined;
  let stage: Stage = "connecting";
  let received = 0;
  const count = (chunk: Buffer) => {
    received += chunk.length;
    if (received > limits.maxBytes) socket?.destroy();
  };
  try {
    // The signal stays with the socket, so the time limit ends whatever is under way on it.
    socket = await outboundSocket(
      place.host,
      portOf(place),
      { caller: SIGN_IN_CALLER, resolveHost },
      deadline.signal,
    );
    // An error with nobody asking anything (the time limit, after the answer) is no one's.
    socket.on("error", () => {});
    if (place.security !== "plain") stage = "securing";
    client = await opened(socket, place, count);
    stage = "asking";
    return await use(client);
  } catch (error) {
    if (error instanceof SignInError) throw error;
    if (received > limits.maxBytes) {
      throw misconfigured(`${place.host} sent more than Novi reads in one sign-in.`);
    }
    if (deadline.signal.aborted) {
      const seconds = Math.max(1, Math.round(limits.timeoutMs / 1000));
      throw unreachable(
        `${place.host} did not answer within ${seconds} second${seconds === 1 ? "" : "s"}.`,
      );
    }
    throw connectionProblem(error, place, stage, socket?.destroyed === true);
  } finally {
    await client?.unbind().catch(() => {});
    clearTimeout(timer);
    socket?.destroy();
  }
}

/** How the certificate is checked: against the host as entered, whatever address it led to. */
function certificateChecks({ host, caCertificate }: Place): ConnectionOptions {
  const name = host.replace(/\.$/, "");
  return {
    host: name,
    rejectUnauthorized: true,
    // An address is no server name (RFC 6066, 3); the certificate is checked for it all the same.
    ...(isIP(name) ? {} : { servername: name }),
    ...(caCertificate === null ? {} : { ca: caCertificate }),
  };
}

/** A client on `socket`, encrypted as the administrator chose. Every byte received goes to `count`. */
async function opened(
  socket: Socket,
  place: Place,
  count: (chunk: Buffer) => void,
): Promise<Client> {
  const checks = certificateChecks(place);
  const ready = place.security === "tls" ? await encrypted(socket, checks) : socket;
  ready.on("data", count);
  let given = false;
  const client = new Client({
    // Named nowhere: the one connection it is given is open already.
    url: "ldap://localhost",
    createConnection: (() => {
      if (given) throw new Error("The connection closed.");
      given = true;
      return ready;
    }) as typeof connectPlain,
    createSecureConnection: ((options: ConnectionOptions) => {
      // From here on this socket's bytes are the encryption's, read by the socket on top of it.
      ready.off("data", count);
      return connect(options).on("data", count);
    }) as typeof connect,
  });
  if (place.security === "starttls") {
    try {
      await client.startTLS(checks);
    } catch (error) {
      if (resultCode(error) === null) throw error;
      throw misconfigured(
        `${place.host} does not offer STARTTLS. Choose TLS from the start, or have it turned on there.`,
      );
    }
  }
  return client;
}

/** A TLS handshake on a socket that is open. */
function encrypted(socket: Socket, options: ConnectionOptions): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = connect({ ...options, socket });
    // Stays: an error after the handshake is told by the close that follows it.
    secure.on("error", reject);
    secure.once("close", () => reject(new Error("The connection closed.")));
    secure.once("secureConnect", () => resolve(secure));
  });
}

const unreachable = (said: string) => new SignInError("unreachable", null, said);

/** What a connection that failed is told as. Reads codes, never repeats a message. */
function connectionProblem(
  error: unknown,
  place: Place,
  stage: Stage,
  closed: boolean,
): SignInError {
  const { host } = place;
  const outbound = outboundCause(error);
  if (outbound) return unreachable(outbound.message);
  const result = resultCode(error);
  if (result !== null) {
    return misconfigured(`${host} answered with an error Novi does not expect here (${result}).`);
  }
  const code =
    typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return unreachable(
      `The certificate of ${host} is for another name. Enter the server by the name its certificate has.`,
    );
  }
  if (code === "CERT_HAS_EXPIRED") return unreachable(`The certificate of ${host} has expired.`);
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) {
    return unreachable(
      `Novi could not verify the certificate of ${host}. If your own authority signed it, paste that authority's certificate under Advanced options.`,
    );
  }
  if (stage === "securing") {
    // Most directories close a connection that speaks TLS where they do not.
    return unreachable(
      `${host} did not answer with TLS on port ${portOf(place)}. Check the port and the connection security.`,
    );
  }
  if (stage === "connecting") {
    return unreachable(
      `Novi could not connect to ${host} on port ${portOf(place)}. Check the server and the port, and that Novi's server may reach them.`,
    );
  }
  return closed
    ? unreachable(`The connection to ${host} broke.`)
    : misconfigured(`${host} did not answer as a directory does.`);
}
