/**
 * The site's pages, in the sidebar's order, grouped by who reads them.
 *
 * A page is a file of `docs/`, or one section of a long file. `running.md`
 * and `extending.md` stay whole in the repository, where the code's
 * comments, the other documents, and the tests that hold their examples
 * point into them; the site gives each of their sections an address of its
 * own. The site's build fails when a section of either is on no page.
 */

export interface PageSource {
  /** The page's address, without a leading slash: `run/backups`; empty for the first page. */
  path: string;
  /** The file it is made of, under `docs/`. */
  file: string;
  /** The heading of the section it is; without it, the whole file. */
  section?: string;
  /** The heading within that section it is, one level down. */
  part?: string;
  /** Whether only what stands before the section's first subheading is on it, its parts having pages of their own. */
  opening?: boolean;
  /** What the sidebar calls it, where its title is too long for one. */
  label?: string;
}

export interface PageGroup {
  title: string;
  /** Closed in the sidebar until one of its pages is open. */
  closed?: boolean;
  pages: PageSource[];
}

const guide = (path: string, label?: string): PageSource => ({
  path,
  file: `guide/${path}.md`,
  ...(label === undefined ? {} : { label }),
});

const section =
  (file: string) =>
  (path: string, heading: string, label?: string): PageSource => ({
    path,
    file,
    section: heading,
    ...(label === undefined ? {} : { label }),
  });
const running = section("running.md");
const extending = section("extending.md");

/** A part of "Connecting data sources" with a page of its own. */
const connecting = (path: string, part: string): PageSource => ({
  path: `connect/${path}`,
  file: "running.md",
  section: "Connecting data sources",
  part,
});

export const GROUPS: PageGroup[] = [
  {
    title: "Start",
    pages: [
      { path: "", file: "guide/README.md", label: "What Novi is" },
      running("run/try-it", "Try it"),
      running("run/first-administrator", "The first administrator"),
      guide("questions/first-question", "Your first question"),
    ],
  },
  {
    title: "Ask questions",
    pages: [
      guide("questions/build-a-question"),
      guide("questions/more-data", "More tables"),
      guide("questions/formulas", "Formulas"),
      guide("questions/questions-on-questions", "Build on a saved question"),
      guide("questions/charts"),
      guide("questions/chart-settings"),
      guide("questions/read-an-answer"),
      guide("questions/look-into-a-value"),
      guide("questions/download", "Download"),
      guide("questions/upload-a-file"),
    ],
  },
  {
    title: "Make dashboards",
    pages: [
      guide("dashboards/build"),
      guide("dashboards/filters", "Add filters"),
      guide("dashboards/read"),
      guide("dashboards/subscriptions", "Email on a schedule"),
    ],
  },
  {
    title: "Keep and share",
    pages: [
      guide("share/collections", "Collections and the trash"),
      guide("share/with-others", "Share"),
      guide("share/history", "Earlier versions"),
    ],
  },
  {
    title: "Write SQL",
    pages: [
      guide("sql/editor", "Write a question"),
      guide("sql/variables", "Variables"),
      guide("sql/reuse", "SQL and the builder"),
    ],
  },
  {
    title: "Your account",
    pages: [
      guide("account/signing-in"),
      guide("account/your-account"),
      guide("account/agents", "Agents that work as you"),
    ],
  },
  {
    title: "Administer",
    closed: true,
    pages: [
      guide("admin/first-steps"),
      guide("admin/data-sources"),
      guide("admin/data-model"),
      guide("admin/people", "People"),
      guide("admin/groups", "Groups"),
      guide("admin/permissions", "Permissions"),
      guide("admin/access-examples"),
      running("admin/single-sign-on", "Single sign-on"),
      guide("admin/settings"),
      running("admin/email", "Email and subscriptions"),
      running("admin/public-links", "Public links"),
      running("admin/agents", "Agents"),
      guide("admin/activity", "Activity"),
    ],
  },
  {
    title: "Connect data",
    closed: true,
    pages: [
      { ...running("connect", "Connecting data sources", "Overview"), opening: true },
      connecting("postgresql", "PostgreSQL"),
      connecting("mysql", "MySQL and MariaDB"),
      connecting("sqlite", "SQLite"),
      connecting("duckdb", "DuckDB"),
      connecting("clickhouse", "ClickHouse"),
      connecting("redshift", "Amazon Redshift"),
      connecting("influxdb", "InfluxDB"),
      connecting("azure-devops", "Azure DevOps Boards"),
      connecting("dynamodb", "Amazon DynamoDB"),
      connecting("uploaded-files", "Uploaded files"),
      connecting("encryption", "Encryption"),
      connecting("stopping-queries", "Stopping queries"),
      connecting("links-and-indexes", "Type changes and indexes for links"),
      connecting("engine-hosts", "Engine hosts"),
      connecting("temporary-storage", "Temporary storage for downloads"),
    ],
  },
  {
    title: "Run Novi",
    closed: true,
    pages: [
      { path: "run", file: "running.md", opening: true, label: "Overview" },
      running("run/postgresql", "With PostgreSQL"),
      running("run/memory", "Statements at once and memory"),
      running("run/network", "What data sources may reach"),
      running("run/proxy", "Behind a proxy"),
      running("run/new-versions", "New versions"),
      running("run/backups", "Backups"),
      running("run/locked-out", "Locked out"),
      running("run/not-starting", "When Novi does not start"),
      running("run/aws", "On AWS"),
    ],
  },
  {
    title: "Look up",
    closed: true,
    pages: [
      guide("reference/charts"),
      guide("reference/functions"),
      guide("reference/engines"),
      guide("reference/settings"),
    ],
  },
  {
    title: "Extend Novi",
    closed: true,
    pages: [
      { path: "extend", file: "extending.md", opening: true, label: "Overview" },
      extending("extend/chart-type", "Adding a chart type"),
      extending("extend/data-source-engine", "Adding a data source engine"),
      extending("extend/synced-source", "Adding a synced source"),
      extending("extend/sign-in-provider", "Adding a sign-in provider"),
      extending("extend/channel", "Adding a channel"),
      extending("extend/agent-tool", "Adding a tool for agents"),
      extending("extend/web-fake", "Checking a web fake against the server"),
    ],
  },
];

/** Every page, in the sidebar's order. */
export const PAGES: PageSource[] = GROUPS.flatMap((group) => group.pages);
