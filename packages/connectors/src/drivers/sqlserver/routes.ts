import { type FormControl, type FormSpec, type FormValue, NoviError } from "@novi/core/engine";
import { parseAddress, unwrapAddress } from "../../addresses.ts";
import { textSetting } from "../../config.ts";
import { invalidSetting } from "../../errors.ts";
import { addressAllowed, type HostRule, nameAllowed, parseRule } from "../../host-rules.ts";
import { redact } from "../../message.ts";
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
 * | One under the same domain, which is what follows the source's first label and has two labels at least | `sales.database.windows.net` is sent on to `….worker.database.windows.net`; a listener to a replica beside it. |
 * | One the source names, itself or by its domain (`host-rules.ts`) | For any other. |
 *
 * The operator's own rules for hosts hold for each of them too
 * (`ConnectContext.resolveHost`).
 */

export interface SqlServerSettings extends ServerSettings {
  /** The hosts, besides the source's own and those beside it, that the server may send Novi on to. */
  routes: readonly HostRule[];
}

const ROUTES_KEY = "routedHosts";
const ROUTES_LABEL = "Hosts this server may send the connection on to";

const ROUTES: FormControl = {
  key: ROUTES_KEY,
  kind: "text",
  label: ROUTES_LABEL,
  placeholder: "replica.example.com or .example.com",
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
    .filter((entry) => entry !== "")
    .map((entry) => {
      const rule = parseRule(plain(entry));
      if (rule !== null) return rule;
      throw invalidSetting(
        `Under “${ROUTES_LABEL}”, “${entry.slice(0, 100)}” names no host. Enter one a line, without a port: replica.example.com, or .example.com for every host of a domain.`,
      );
    });
  return { ...settings, routes };
}

/**
 * The hosts beside one: every host under what follows its first label. None
 * for an address, and none where that is one label, since `example.com` is
 * not beside every other name under `com`.
 */
function beside(host: string): HostRule[] {
  const suffix = host.includes(".") ? host.slice(host.indexOf(".")) : "";
  if (parseAddress(host) !== null || !suffix.slice(1).includes(".")) return [];
  return [{ kind: "domain", suffix, includeSelf: false }];
}

/** Whether the source's name and password may be given to `host`, which its server sent Novi on to. */
export function mayGoOnTo({ host: own, routes }: SqlServerSettings, host: string): boolean {
  const [from, to] = [plain(own), plain(host)];
  if (to === from) return true;
  const address = parseAddress(to);
  return address === null
    ? nameAllowed(to, [...beside(from), ...routes])
    : addressAllowed(unwrapAddress(address), routes);
}

/**
 * A host the server sent Novi on to, as a message may name it. The name is
 * the server's text, which can hold anything, the source's password too: so
 * it is cleaned before it is cut, since a part of a password is not found.
 */
export const shownHost = ({ password }: SqlServerSettings, host: string): string =>
  redact(host, [password]).slice(0, 253);

/** The refusal to sign in at `host`; `again` where the server Novi was sent on to sent it on once more. */
export function notAllowed(settings: SqlServerSettings, host: string, again?: "again"): NoviError {
  const shown = `“${shownHost(settings, host)}”`;
  return new NoviError(
    "forbidden",
    again === undefined
      ? `The server at ${settings.host} sent Novi on to ${shown} to sign in there, and this data source does not say that it may. If ${shown} is one of your servers, add it under “${ROUTES_LABEL}” in the data source's advanced settings.`
      : `The server at ${settings.host} sent Novi on to another server, which sent it on again, to ${shown}. Novi follows a server once: enter the host that holds the database in the data source's settings.`,
  );
}
