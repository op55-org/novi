import { NoviError } from "@novi/core";
import type { ServiceResponse, SyncedContext } from "../../types.ts";

/**
 * Azure DevOps Analytics over OData: where the feed is, how Novi signs in to
 * it, how it reads a feed page by page, and what each refusal means to the
 * administrator who set the source up.
 *
 * - **Where.** Azure DevOps Services: `https://analytics.dev.azure.com/{organization}/`.
 *   Azure DevOps Server 2020 and later: the collection's address
 *   (`https://server/tfs/DefaultCollection/`). Under it, the organization's
 *   feed is `_odata/v2.0/` and a project's `{project}/_odata/v2.0/`.
 *   Version 2.0 is the latest released version of the feed (versions
 *   marked preview may change without notice), and Server 2020 has it.
 * - **Signing in.** A personal access token, sent as HTTP Basic with an
 *   empty user name; or a Microsoft Entra service principal, whose token
 *   Novi asks Entra for (client credentials, for the Azure DevOps resource
 *   `499b84ac-1321-427f-aa17-267ca6975798`) and keeps until shortly before
 *   it expires. Azure DevOps' own OAuth is not offered: Microsoft retires it.
 * - **Pages.** Analytics pages large answers itself (`@odata.nextLink`,
 *   whose `$skiptoken` Analytics designs per entity); Novi asks for pages
 *   of `pageRows` entities (`Prefer: odata.maxpagesize`), and follows the
 *   link only to the feed it asked, never elsewhere. A page holds at most
 *   what was asked for: the size Novi asked when the answer says it took
 *   the preference (`Preference-Applied`), else Analytics' own page
 *   (`ANALYTICS_PAGE_ROWS`). More is the service's failure, found by
 *   counting before the page is read, and so is a page past `PAGE_BYTES`.
 * - **Length.** Analytics refuses a GET longer than 3,000 characters (with
 *   a 404); a query whose `$select` would pass that is sent without it, and
 *   Novi keeps the properties it needs from the whole entity.
 */

/** The Azure DevOps resource a Microsoft Entra token is asked for. */
export const AZURE_DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";

/** The released version of the Analytics feed Novi reads. */
export const ANALYTICS_VERSION = "v2.0";

/** Analytics refuses longer GET requests. */
const MAX_URL = 3000;

/**
 * The most entities Novi asks Analytics to send in one page, with OData's
 * `Prefer: odata.maxpagesize`, and the most rows it hands the store at
 * once. What one page holds bounds what a sync holds at once.
 */
export const PAGE_ROWS = 1000;

/**
 * Analytics' own page, when it does not take Novi's preference: Microsoft's
 * documentation names no size; people who read the feed report pages of
 * 10,000.
 */
export const ANALYTICS_PAGE_ROWS = 10_000;

/**
 * About how large Novi asks a page to be, in bytes: a table's pages are
 * asked for at `PAGE_TARGET_BYTES` over its width (Analytics writes a
 * property in about 32 bytes), from 50 to `PAGE_ROWS` entities.
 */
const PAGE_TARGET_BYTES = 4 * 1024 * 1024;

/** The most entities Novi asks for in a page of a table `properties` wide. */
export function pageRows(properties: number): number {
  return Math.min(
    PAGE_ROWS,
    Math.max(50, Math.floor(PAGE_TARGET_BYTES / (Math.max(1, properties) * 32))),
  );
}

/**
 * The most bytes one page may be: a page of `ANALYTICS_PAGE_ROWS` entities
 * of an ordinary width (about 3 KB, a hundred properties), or of
 * `PAGE_ROWS` entities a thousand properties wide, with room to spare; the
 * pages Novi asks for are about `PAGE_TARGET_BYTES`.
 */
export const PAGE_BYTES = 32 * 1024 * 1024;

/**
 * The most bytes the metadata document may be: Microsoft allows 8,192
 * fields in an organization, which the six entity types that carry fields
 * describe in some 7 MB; four times that.
 */
export const METADATA_BYTES = 32 * 1024 * 1024;

/**
 * How many entities a page's text holds (objects in its top-level array),
 * counted front to back without reading it, stopping once past `most`.
 */
export function entitiesIn(text: string, most: number): number {
  const arrays: boolean[] = [];
  let inString = false;
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (inString) {
      if (code === 0x5c) index++;
      else if (code === 0x22) inString = false;
      continue;
    }
    if (code === 0x22) inString = true;
    else if (code === 0x7b || code === 0x5b) {
      if (code === 0x7b && arrays.length === 2 && arrays[1] === true && ++count > most) {
        return count;
      }
      arrays.push(code === 0x5b);
    } else if (code === 0x7d || code === 0x5d) arrays.pop();
  }
  return count;
}

/** How Novi signs in to Azure DevOps. */
export type Credentials =
  | { kind: "pat"; token: string }
  | { kind: "entra"; tenantId: string; clientId: string; clientSecret: string };

export interface ODataOptions {
  /** The collection's base address, ending in `/`. */
  base: URL;
  /** Where Microsoft Entra issues tokens (`https://login.microsoftonline.com`). */
  login: string;
  credentials: Credentials;
  service: SyncedContext;
  /** Whether it is Azure DevOps Server (for the words of errors). */
  server: boolean;
}

/** One page of a feed: its entities, and the link to the next page if there is one. */
export interface ODataPage {
  value: Record<string, unknown>[];
  nextLink: string | null;
}

/** Text for an OData literal in a filter: a string in single quotes. */
/** The most of a project's name an error shows, in characters. */
const NAME_SHOWN = 100;

/** A project's name as an error shows it: whole when short, cut with an ellipsis when long. */
export function shownName(name: string): string {
  const chars = Array.from(name);
  return chars.length <= NAME_SHOWN ? name : `${chars.slice(0, NAME_SHOWN - 1).join("")}…`;
}

export function literal(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

/** A path segment: a project's name as the feed's address takes it. */
export function segment(name: string): string {
  return encodeURIComponent(name);
}

/** A client of one collection's Analytics feed. */
export class ODataClient {
  readonly #options: ODataOptions;
  #token: { value: string; until: number } | null = null;

  constructor(options: ODataOptions) {
    this.#options = options;
  }

  /** The address of the organization's feed (`project` null) or a project's. */
  feed(project: string | null): URL {
    const path = project === null ? "" : `${segment(project)}/`;
    return new URL(`${path}_odata/${ANALYTICS_VERSION}/`, this.#options.base);
  }

  async #authorization(signal: AbortSignal): Promise<string> {
    const credentials = this.#options.credentials;
    if (credentials.kind === "pat") {
      return `Basic ${Buffer.from(`:${credentials.token}`, "utf8").toString("base64")}`;
    }
    if (this.#token !== null && Date.now() < this.#token.until) {
      return `Bearer ${this.#token.value}`;
    }
    const url = new URL(
      `${encodeURIComponent(credentials.tenantId)}/oauth2/v2.0/token`,
      this.#options.login.endsWith("/") ? this.#options.login : `${this.#options.login}/`,
    );
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      scope: `${AZURE_DEVOPS_RESOURCE}/.default`,
    }).toString();
    const response = await this.#options.service.fetch(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body,
      signal,
      maxBytes: 64 * 1024,
    });
    let answer: { access_token?: unknown; expires_in?: unknown } = {};
    try {
      answer = JSON.parse(response.text) as typeof answer;
    } catch {
      // Said below.
    }
    if (response.status !== 200 || typeof answer.access_token !== "string") {
      throw new NoviError(
        "datasource-unavailable",
        response.status === 400 || response.status === 401
          ? "Microsoft Entra did not accept the tenant ID, client ID, and secret. Check them, and that the secret has not expired."
          : "Microsoft Entra did not give Novi a token. Try again later.",
      );
    }
    // As secret as the client secret it was had for: taken out of every error and log.
    this.#options.service.heldSecret?.(answer.access_token);
    const seconds = typeof answer.expires_in === "number" ? answer.expires_in : 3600;
    // Kept until five minutes before it expires, so no request is sent with one about to.
    this.#token = {
      value: answer.access_token,
      until: Date.now() + Math.max(60, seconds - 300) * 1000,
    };
    return `Bearer ${answer.access_token}`;
  }

  /**
   * Reads one page: `entitySet` of the organization's feed or a project's,
   * with query options. `$select` is dropped when the address would be
   * longer than Analytics takes.
   */
  async get(
    project: string | null,
    entitySet: string,
    query: Record<string, string>,
    signal: AbortSignal,
    rows: number = PAGE_ROWS,
  ): Promise<ODataPage> {
    const url = new URL(entitySet, this.feed(project));
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    if (url.toString().length > MAX_URL && url.searchParams.has("$select")) {
      url.searchParams.delete("$select");
    }
    return this.#page(url, project, signal, rows);
  }

  /** Reads the page a feed's `@odata.nextLink` names, only if it is the same feed. */
  async next(
    link: string,
    project: string | null,
    signal: AbortSignal,
    rows: number = PAGE_ROWS,
  ): Promise<ODataPage> {
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      throw this.#strange();
    }
    const feed = this.feed(project);
    if (url.origin !== feed.origin || !url.pathname.startsWith(feed.pathname)) {
      throw new NoviError(
        "datasource-unavailable",
        "Azure DevOps sent a link to the next page that leads away from its feed, which Novi does not follow.",
      );
    }
    return this.#page(url, project, signal, rows);
  }

  /** The feed's metadata document (CSDL), which says what entities and properties it has. */
  async metadata(signal: AbortSignal): Promise<string> {
    const url = new URL("$metadata", this.feed(null));
    const response = await this.#send(url, null, signal, {
      accept: "application/xml",
      maxBytes: METADATA_BYTES,
    });
    return response.text;
  }

  #strange(): NoviError {
    return new NoviError(
      "datasource-unavailable",
      "Azure DevOps answered with something Novi cannot read. Check the organization or server address.",
    );
  }

  async #send(
    url: URL,
    project: string | null,
    signal: AbortSignal,
    options: { accept?: string; rows?: number; maxBytes: number },
  ): Promise<ServiceResponse> {
    const response = await this.#options.service.fetch(url.toString(), {
      headers: {
        authorization: await this.#authorization(signal),
        accept: options.accept ?? "application/json",
        "odata-maxversion": "4.0",
        ...(options.rows === undefined ? {} : { prefer: `odata.maxpagesize=${options.rows}` }),
      },
      signal,
      maxBytes: options.maxBytes,
    });
    if (response.status === 200) return response;
    throw this.#refusal(response, project);
  }

  async #page(
    url: URL,
    project: string | null,
    signal: AbortSignal,
    rows: number,
  ): Promise<ODataPage> {
    const response = await this.#send(url, project, signal, { rows, maxBytes: PAGE_BYTES });
    // What the page may hold: what Novi asked for where Analytics says it took the preference.
    const applied = (response.headers["preference-applied"] ?? "")
      .split(",")
      .some((each) => each.trim().toLowerCase() === `odata.maxpagesize=${rows}`);
    const most = applied ? rows : ANALYTICS_PAGE_ROWS;
    const count = entitiesIn(response.text, most);
    if (count > most) {
      throw new NoviError(
        "datasource-unavailable",
        `Azure DevOps sent a page of more items than Novi asked for (at most ${most.toLocaleString("en-US")}), so the sync stopped. The copy before is kept.`,
      );
    }
    let body: { value?: unknown; "@odata.nextLink"?: unknown };
    try {
      body = JSON.parse(response.text) as typeof body;
    } catch {
      throw this.#strange();
    }
    if (!Array.isArray(body.value)) throw this.#strange();
    const next = body["@odata.nextLink"];
    return {
      value: body.value as Record<string, unknown>[],
      nextLink: typeof next === "string" ? next : null,
    };
  }

  /** What a refusal means, in words an administrator can act on. */
  #refusal(response: ServiceResponse, project: string | null): NoviError {
    const pat = this.#options.credentials.kind === "pat";
    const where = project === null ? "the organization" : `the project ${shownName(project)}`;
    const service = this.#options.server ? "Azure DevOps Server" : "Azure DevOps";
    let said = "";
    try {
      const parsed = JSON.parse(response.text) as { error?: { message?: unknown } };
      if (typeof parsed.error?.message === "string") said = parsed.error.message.slice(0, 500);
    } catch {
      // Not JSON: nothing to quote.
    }
    if (said.includes("VS403496")) {
      // Asked of the organization's feed by an account that cannot read every project.
      return new NoviError(
        "datasource-unavailable",
        "The account cannot read every project in the organization. Choose the projects it can read.",
      );
    }
    switch (response.status) {
      case 401:
      case 203:
        return new NoviError(
          "datasource-unavailable",
          pat
            ? `${service} did not accept the personal access token. Check that it has not expired, belongs to this organization, and has the Analytics (Read) scope.`
            : `${service} did not accept the service principal. Check that it was added to the organization with Basic access.`,
        );
      case 403:
        return new NoviError(
          "datasource-unavailable",
          `The account may not read Analytics in ${where}. Give it the View analytics permission there (members of Contributors have it), and Basic access or higher.`,
        );
      case 404:
        return new NoviError(
          "datasource-unavailable",
          project === null
            ? `${service} has no Analytics feed at this address. Check the organization's name (or the server's address), and that Analytics is turned on.`
            : `${service} has no project named ${shownName(project)} that the account can read. Check the project's name.`,
        );
      case 410:
        return new NoviError(
          "datasource-unavailable",
          `${service} no longer serves the version of the Analytics feed this release of Novi reads. Update Novi.`,
        );
      case 400:
        return new NoviError(
          "datasource-unavailable",
          `${service} refused Novi's query of ${where}. Its Analytics may be older than Novi needs (Azure DevOps Server 2020 or later).`,
        );
      default:
        return new NoviError(
          "datasource-unavailable",
          response.status >= 500
            ? `${service} had a problem answering (${response.status}). The sync goes on from where it stopped next time.`
            : `${service} answered ${response.status}, which Novi did not expect.`,
        );
    }
  }
}
