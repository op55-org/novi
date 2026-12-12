import { type FormSpec, type FormValue, NoviError } from "@novi/core";
import type {
  Pull,
  PullRequest,
  SyncedConnection,
  SyncedContext,
  SyncedKind,
  SyncedTable,
} from "../../types.ts";
import { type EntityTypes, parseMetadata, type TableSource, tableSources } from "./model.ts";
import { ANALYTICS_VERSION, type Credentials, literal, ODataClient, shownName } from "./odata.ts";
import { type PullScope, pullTable } from "./pulls.ts";

/**
 * Azure DevOps Boards as a synced source: work items, their history, and
 * the boards' cumulative flow, copied from Azure DevOps Analytics. See
 * `docs/running.md` ("Azure DevOps Boards") for what an administrator
 * needs, and `model.ts`, `pulls.ts`, and `odata.ts` for what is read and
 * how.
 */

export interface AzureDevOpsOptions {
  /** Where Azure DevOps Services serves Analytics. A test points it at a stand-in. */
  analyticsOrigin?: string | undefined;
  /** Where Microsoft Entra issues tokens. A test points it at a stand-in. */
  loginOrigin?: string | undefined;
  /** The clock, in epoch milliseconds. */
  now?: (() => number) | undefined;
}

const DEFAULT_BOARD_DAYS = 365;

const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "organization",
          kind: "text",
          label: "Organization",
          placeholder: "fabrikam",
          help: "As in dev.azure.com/fabrikam.",
          required: true,
          visibleWhen: { key: "where", in: ["services"] },
        },
        {
          key: "serverUrl",
          kind: "text",
          label: "Collection address",
          placeholder: "https://devops.example.com/tfs/DefaultCollection",
          help: "Azure DevOps Server 2020 or later.",
          required: true,
          visibleWhen: { key: "where", in: ["server"] },
        },
        {
          key: "signIn",
          kind: "choice",
          label: "Sign in with",
          options: [
            { value: "pat", label: "Personal access token" },
            { value: "entra", label: "Microsoft Entra service principal" },
          ],
          default: "pat",
        },
        {
          key: "token",
          kind: "secret",
          label: "Token",
          help: "With the Analytics (Read) scope. Everyone Novi lets see this data source sees all the token can read: Azure DevOps area permissions do not carry over.",
          required: true,
          visibleWhen: { key: "signIn", in: ["pat"] },
        },
        {
          key: "tenantId",
          kind: "text",
          label: "Tenant ID",
          required: true,
          visibleWhen: { key: "signIn", in: ["entra"] },
        },
        {
          key: "clientId",
          kind: "text",
          label: "Client ID",
          required: true,
          visibleWhen: { key: "signIn", in: ["entra"] },
        },
        {
          key: "clientSecret",
          kind: "secret",
          label: "Client secret",
          help: "Everyone Novi lets see this data source sees all the service principal can read: Azure DevOps area permissions do not carry over.",
          required: true,
          visibleWhen: { key: "signIn", in: ["entra"] },
        },
        {
          key: "projects",
          kind: "choice",
          label: "Projects",
          options: [
            { value: "all", label: "Every project the account can read" },
            { value: "chosen", label: "Chosen projects" },
          ],
          default: "all",
        },
        {
          key: "projectNames",
          kind: "listed",
          label: "Project names",
          list: "projects",
          requires: ["organization", "serverUrl", "token", "tenantId", "clientId", "clientSecret"],
          multiple: true,
          commas: true,
          required: true,
          visibleWhen: { key: "projects", in: ["chosen"] },
        },
        {
          key: "where",
          kind: "choice",
          label: "Service",
          options: [
            { value: "services", label: "Azure DevOps Services" },
            { value: "server", label: "Azure DevOps Server" },
          ],
          default: "services",
          advanced: true,
        },
        {
          key: "boardDays",
          kind: "number",
          label: "Days of board history",
          integer: true,
          min: 1,
          max: 1830,
          default: DEFAULT_BOARD_DAYS,
          advanced: true,
        },
      ],
    },
  ],
};

/** A form's value, read and checked. */
interface Settings {
  base: URL;
  server: boolean;
  chosen: string[] | null;
  credentials: Credentials;
  boardDays: number;
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const invalid = (message: string) => new NoviError("invalid-request", message);

/** The projects named one per line (or by commas), each once. */
function projectNames(value: unknown): string[] {
  const names = text(value)
    .split(/[\n,]/)
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const seen = new Set<string>();
  return names.filter((name) => {
    const folded = name.toLowerCase();
    if (seen.has(folded)) return false;
    seen.add(folded);
    return true;
  });
}

function settings(config: FormValue, options: AzureDevOpsOptions): Settings {
  const server = config.where === "server";
  let base: URL;
  if (server) {
    const address = text(config.serverUrl);
    try {
      base = new URL(address.endsWith("/") ? address : `${address}/`);
    } catch {
      throw invalid(
        "The collection address is not a web address. Write it as https://server/tfs/DefaultCollection.",
      );
    }
    if (base.search !== "" || base.hash !== "" || base.username !== "" || base.password !== "") {
      throw invalid("Write the collection address without a query, a fragment, or a user name.");
    }
  } else {
    const organization = text(config.organization);
    // Azure DevOps names organizations with letters, digits, and hyphens.
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,49}$/.test(organization)) {
      throw invalid(
        "Write the organization's name as it is in dev.azure.com/organization: letters, digits, and hyphens.",
      );
    }
    base = new URL(
      `${organization}/`,
      `${(options.analyticsOrigin ?? "https://analytics.dev.azure.com").replace(/\/+$/, "")}/`,
    );
  }
  const chosen = config.projects === "chosen" ? projectNames(config.projectNames) : null;
  if (chosen !== null && chosen.length === 0)
    throw invalid("Name at least one project, or read every project.");
  let credentials: Credentials;
  if (config.signIn === "entra") {
    if (server) {
      throw invalid(
        "Azure DevOps Server does not take Microsoft Entra service principals. Sign in with a personal access token.",
      );
    }
    const tenantId = text(config.tenantId);
    const clientId = text(config.clientId);
    const clientSecret = typeof config.clientSecret === "string" ? config.clientSecret : "";
    if (!/^[A-Za-z0-9.-]+$/.test(tenantId))
      throw invalid("Write the tenant ID as Microsoft Entra shows it.");
    if (clientId === "" || clientSecret === "")
      throw invalid("Fill in the client ID and the client secret.");
    credentials = { kind: "entra", tenantId, clientId, clientSecret };
  } else {
    const token = typeof config.token === "string" ? config.token.trim() : "";
    if (token === "") throw invalid("Fill in the personal access token.");
    credentials = { kind: "pat", token };
  }
  const days = typeof config.boardDays === "number" ? config.boardDays : DEFAULT_BOARD_DAYS;
  return {
    base,
    server,
    chosen,
    credentials,
    boardDays: Math.min(1830, Math.max(1, Math.round(days))),
  };
}

class AzureDevOpsConnection implements SyncedConnection {
  readonly #settings: Settings;
  readonly #client: ODataClient;
  readonly #now: () => number;
  #types: EntityTypes | null = null;
  #sources: Map<string, TableSource> | null = null;
  #projects: string[] | null = null;

  constructor(settings: Settings, client: ODataClient, now: () => number) {
    this.#settings = settings;
    this.#client = client;
    this.#now = now;
  }

  /** The projects read, by their names in Azure DevOps: those chosen, or every one the account can read. */
  async #readProjects(signal: AbortSignal): Promise<string[]> {
    if (this.#projects !== null) return this.#projects;
    const chosen = this.#settings.chosen;
    const query: Record<string, string> = { $select: "ProjectName" };
    if (chosen !== null) {
      query.$filter = chosen.map((name) => `ProjectName eq ${literal(name)}`).join(" or ");
    }
    const names: string[] = [];
    let page = await this.#client.get(null, "Projects", query, signal);
    for (;;) {
      for (const project of page.value) {
        if (typeof project.ProjectName === "string") names.push(project.ProjectName);
      }
      if (page.nextLink === null) break;
      page = await this.#client.next(page.nextLink, null, signal);
    }
    if (chosen !== null) {
      const missing = chosen.find(
        (name) => !names.some((found) => found.toLowerCase() === name.toLowerCase()),
      );
      if (missing !== undefined) {
        throw new NoviError(
          "datasource-unavailable",
          `There is no project named ${shownName(missing)} that the account can read.`,
        );
      }
    }
    if (names.length === 0) {
      throw new NoviError(
        "datasource-unavailable",
        "The account can read no projects in this organization.",
      );
    }
    this.#projects = [...new Set(names)].sort((a, b) => a.localeCompare(b));
    return this.#projects;
  }

  async #readSources(signal: AbortSignal): Promise<Map<string, TableSource>> {
    if (this.#sources !== null) return this.#sources;
    this.#types = parseMetadata(await this.#client.metadata(signal));
    this.#sources = tableSources(this.#types);
    return this.#sources;
  }

  async test(signal: AbortSignal): Promise<{ version: string }> {
    await this.#readProjects(signal);
    await this.#readSources(signal);
    return {
      version: `${this.#settings.server ? "Azure DevOps Server" : "Azure DevOps"} Analytics ${ANALYTICS_VERSION}`,
    };
  }

  async tables(signal: AbortSignal): Promise<SyncedTable[]> {
    const sources = await this.#readSources(signal);
    return [...sources.values()].map((source) => source.table);
  }

  async pull(table: SyncedTable, request: PullRequest): Promise<Pull> {
    const sources = await this.#readSources(request.signal);
    const source = sources.get(table.name);
    if (!source || this.#types === null) {
      throw new NoviError("not-found", `Azure DevOps Boards has no table named ${table.name}.`);
    }
    const scope: PullScope = {
      client: this.#client,
      types: this.#types,
      projects: await this.#readProjects(request.signal),
      chosen: this.#settings.chosen,
      boardDays: this.#settings.boardDays,
      now: this.#now,
    };
    return pullTable(source, scope, request);
  }

  async close(): Promise<void> {
    // Nothing is held between requests.
  }
}

/** Azure DevOps Boards, read from Analytics. */
export function azureDevOpsBoards(options: AzureDevOpsOptions = {}): SyncedKind {
  const clientFor = (read: Settings, context: SyncedContext) =>
    new ODataClient({
      base: read.base,
      login: options.loginOrigin ?? "https://login.microsoftonline.com",
      credentials: read.credentials,
      service: context,
      server: read.server,
    });
  return {
    id: "azure-devops-boards",
    displayName: "Azure DevOps Boards",
    form: FORM,
    // Analytics takes in changes within minutes, and a sync of changes costs a few requests a project.
    limits: { defaultIntervalMinutes: 60, minIntervalMinutes: 15 },
    // How one signs in, and whose access the copy is read with, ends a round (another person's token
    // sees other projects); days of board history are kept in the board's mark, read again from it.
    endsRound: ["signIn", "tenantId", "clientId", "boardDays"],
    scope(config) {
      const where = config.where === "server" ? "server" : "services";
      const place =
        where === "server"
          ? text(config.serverUrl).toLowerCase().replace(/\/+$/, "")
          : text(config.organization).toLowerCase();
      const chosen =
        config.projects === "chosen"
          ? projectNames(config.projectNames)
              .map((name) => name.toLowerCase())
              .sort()
          : null;
      return { where, place, projects: chosen };
    },
    async listChoices(config, context, { search, limit, signal }) {
      const read = settings({ ...config, projects: "all" }, options);
      const client = clientFor(read, context);
      const query: Record<string, string> = { $select: "ProjectName" };
      if (search !== "") query.$filter = `contains(ProjectName,${literal(search)})`;
      const page = await client.get(null, "Projects", query, signal, 500);
      const names = page.value.flatMap((project) =>
        typeof project.ProjectName === "string" ? [project.ProjectName] : [],
      );
      return {
        choices: names.slice(0, limit),
        more: page.nextLink === null ? Math.max(0, names.length - limit) : null,
      };
    },
    async connect(config, context: SyncedContext) {
      const read = settings(config, options);
      const client = clientFor(read, context);
      return new AzureDevOpsConnection(read, client, options.now ?? Date.now);
    },
  };
}
