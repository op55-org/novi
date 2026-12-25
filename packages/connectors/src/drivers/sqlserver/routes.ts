import { isIP } from "node:net";
import { type FormControl, type FormSpec, type FormValue, NoviError } from "@novi/core/engine";
import { textSetting } from "../../config.ts";
import { invalidSetting } from "../../errors.ts";
import {
  readServerSettings,
  type ServerFormOptions,
  type ServerSettings,
  serverForm,
} from "../server-settings.ts";

/**
 * Where a server may send Novi on to. SQL Server answers a sign-in with
 * another host and port where that is where the database is, and a client
 * signs in there again, with the same name and password: so a server decides
 * who is given the source's password next. It is given to a host the person
 * who saved it can be taken to have meant:
 *
 * | The host | Why |
 * | --- | --- |
 * | The source's own, on any port | A listener, or a proxy, of the same machine. |
 * | One under the same domain, which is what follows the source's first label | `sales.database.windows.net` is sent on to `….worker.database.windows.net`; a listener to a replica beside it. |
 * | One the source names | For any other. |
 *
 * The operator's own rules for hosts hold for each of them too
 * (`ConnectContext.resolveHost`).
 */

export interface SqlServerSettings extends ServerSettings {
  /** The hosts, besides the source's own domain, that the server may send Novi on to. */
  routes: readonly string[];
}

const ROUTES_KEY = "routedHosts";
const ROUTES_LABEL = "Hosts this server may send the connection on to";
/** A name of a host, or an address. */
const HOST = /^[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?$/;

const ROUTES: FormControl = {
  key: ROUTES_KEY,
  kind: "text",
  label: ROUTES_LABEL,
  placeholder: "replica.example.com",
  multiline: true,
  advanced: true,
};

/** The form of a server, and beside what is advanced in it, where it may send Novi on to. */
export function sqlserverForm(options: ServerFormOptions): FormSpec {
  const { sections } = serverForm(options);
  const last = sections.length - 1;
  return {
    sections: sections.map((section, index) =>
      index === last ? { ...section, controls: [ROUTES, ...section.controls] } : section,
    ),
  };
}

/** A host as two spellings of one are the same: in small letters, without the dot that ends a full name. */
const plain = (host: string): string => host.toLowerCase().replace(/\.$/, "");

export function readSqlServerSettings(
  config: FormValue,
  options: ServerFormOptions,
): SqlServerSettings {
  const settings = readServerSettings(config, options);
  if (/[\\,/]/.test(settings.host)) {
    throw invalidSetting(
      "Enter the host alone, as in db.example.com. For a named instance, give the port it listens on in the Port field: Novi does not ask the server for it.",
    );
  }
  const routes = (textSetting(config, ROUTES_KEY) ?? "")
    .split(/[\s,]+/)
    .filter((host) => host !== "")
    .map(plain);
  const wrong = routes.find((host) => !HOST.test(host) && isIP(host) === 0);
  if (wrong !== undefined) {
    throw invalidSetting(
      `Under “${ROUTES_LABEL}”, “${wrong.slice(0, 100)}” is not the name of a host. Enter one host a line, without a port.`,
    );
  }
  return { ...settings, routes };
}

/**
 * The domain a host is under: what follows its first label. None for an
 * address, and none where one label is left, since `example.com` is not
 * beside every other name under `.com`.
 */
function domainOf(host: string): string | null {
  const domain = isIP(host) === 0 ? host.slice(host.indexOf(".") + 1) : "";
  return host.includes(".") && domain.includes(".") ? domain : null;
}

/** Whether the source's name and password may be given to `host`, which its server sent Novi on to. */
export function mayGoOnTo({ host: own, routes }: SqlServerSettings, host: string): boolean {
  const [from, to] = [plain(own), plain(host)];
  const domain = domainOf(from);
  return (
    to === from ||
    routes.includes(to) ||
    (domain !== null && isIP(to) === 0 && to.endsWith(`.${domain}`))
  );
}

/** The refusal to sign in at `host`; `again` where the server Novi was sent on to sent it on once more. */
export function notAllowed(settings: SqlServerSettings, host: string, again?: "again"): NoviError {
  const shown = `“${host.slice(0, 253)}”`;
  return new NoviError(
    "forbidden",
    again === undefined
      ? `The server at ${settings.host} sent Novi on to ${shown} to sign in there, and this data source does not say that it may. If ${shown} is one of your servers, add it under “${ROUTES_LABEL}” in the data source's advanced settings.`
      : `The server at ${settings.host} sent Novi on to another server, which sent it on again, to ${shown}. Novi follows a server once: enter the host that holds the database in the data source's settings.`,
  );
}
