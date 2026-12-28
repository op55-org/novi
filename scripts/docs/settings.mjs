/**
 * The words of the settings reference (`docs/guide/reference/settings.md`):
 * what each environment variable the server reads is for. What it accepts
 * comes from the server's own refusal, and that it is read at all, and
 * that the default said here is the server's, from `loadConfig`
 * (`scripts/docs-reference.mjs`), so a variable added, dropped, or given
 * another default fails the check until its words follow.
 *
 * `default` is a value the variable could be set to, checked to change
 * nothing; `unset` says in words what being unset means, where no value does.
 */

export const SETTINGS = [
  {
    title: "The server",
    settings: [
      { name: "NOVI_PORT", default: "3000", holds: "The port it listens on." },
      {
        name: "NOVI_HOST",
        default: "localhost",
        holds: "The name or address it listens on: `0.0.0.0` in a container.",
      },
      {
        name: "NOVI_SITE_URL",
        unset: "`http://localhost:<port>`",
        accepts: "an `http` or `https` address without a path",
        holds:
          "The address people open. Sign-in and every change are refused from any other. `https` makes cookies `Secure`.",
      },
      {
        name: "NOVI_TRUSTED_PROXIES",
        unset: "None",
        accepts: "addresses and networks, separated by commas",
        holds:
          "The proxies whose `X-Forwarded-For` is believed. See [Behind a proxy](../../running.md#behind-a-proxy).",
      },
      {
        name: "NOVI_SIGN_IN_PROXIES",
        unset: "None",
        accepts:
          "addresses, and networks no wider than a `/24` (a `/64` for IPv6), separated by commas",
        holds:
          "The proxies whose word is taken for who a person is, and nothing else. See [Behind a proxy that signs people in](../../running.md#behind-a-proxy-that-signs-people-in).",
      },
      {
        name: "NOVI_LOG_LEVEL",
        default: "info",
        holds: "The least important line logged. Logs are JSON, a line each.",
      },
      {
        name: "NOVI_STOP_NOT_READY_SECONDS",
        unset: "2 with PostgreSQL, 0 without",
        holds:
          "How long a stopping server answers not ready, still serving, before it stops. See [Behind a proxy](../../running.md#behind-a-proxy).",
      },
    ],
  },
  {
    title: "What it keeps",
    settings: [
      {
        name: "NOVI_DATA_DIR",
        default: ".novi",
        accepts: "a folder",
        holds:
          "The folder of the embedded database, its lock, its key, and the `files` data sources may open. From the folder the server starts in, which is `apps/server` for `pnpm start`.",
      },
      {
        name: "NOVI_DATABASE_URL",
        unset: "The embedded database",
        accepts: "a `postgres://` address",
        holds:
          "Novi's own PostgreSQL database, 15 or later. See [With PostgreSQL](../../running.md#with-postgresql).",
      },
      {
        name: "NOVI_SECRET_KEY",
        unset: "A key made in the data directory; required with `NOVI_DATABASE_URL`",
        accepts: "32 bytes in base64; several, separated by commas, newest first",
        holds:
          "The key that encrypts passwords and other secrets. `openssl rand -base64 32` makes one.",
      },
      {
        name: "NOVI_SYNC_DIR",
        default: ".novi/synced",
        accepts: "a folder",
        holds:
          "Where copies of synced sources and uploaded files are kept: the data directory's `synced` folder unless set. Several servers must share it.",
      },
      {
        name: "NOVI_SYNC_WORK_DIR",
        unset: "`NOVI_SYNC_DIR`",
        accepts: "a folder",
        holds:
          "A folder on the server's own disk where syncs write their next copy, for a `NOVI_SYNC_DIR` on a network file system. See [Synced copies over a network](../../running.md#synced-copies-over-a-network).",
      },
      {
        name: "NOVI_SESSION_IDLE_DAYS",
        default: "7",
        holds: "A sign-in ends after this long without use.",
      },
      {
        name: "NOVI_SESSION_MAX_DAYS",
        default: "30",
        holds: "A sign-in ends this long after it began, used or not.",
      },
    ],
  },
  {
    title: "What it may reach",
    intro:
      "Set out in [What data sources may reach](../../running.md#what-data-sources-may-reach).",
    settings: [
      {
        name: "NOVI_FILE_ROOTS",
        unset: "None",
        accepts: "folders, separated by commas",
        holds: "Folders whose files may be data sources, besides `files` in the data directory.",
      },
      {
        name: "NOVI_ALLOWED_HOSTS",
        unset: "Any host",
        accepts:
          "host names, `.example.com` for a domain, addresses, and networks, separated by commas",
        holds: "The only places data sources, sign-in providers, and the mail relay may be at.",
      },
      {
        name: "NOVI_SIGN_IN_LOOPBACK_HTTP",
        default: "false",
        holds:
          "`true` lets a sign-in provider on this machine be reached over plain `http`, to try one.",
      },
      {
        name: "NOVI_SYNC_LOOPBACK_HTTP",
        unset: "None",
        accepts: "loopback addresses with their ports, separated by commas",
        holds:
          "Places on this machine a synced source's service may be at, over plain `http`, to try one against a stand-in.",
      },
      {
        name: "NOVI_SYNC_SERVER_CREDENTIALS",
        default: "false",
        holds:
          "`true` lets a synced source sign in with the cloud role the server itself runs under.",
      },
      {
        name: "NOVI_BASE_MAP_LOOPBACK_HTTP",
        unset: "None",
        accepts: "loopback addresses with their ports, separated by commas",
        holds:
          "Places on the viewer's machine map tiles may come from over plain `http`, to try a tile service.",
      },
    ],
  },
  {
    title: "Questions",
    intro:
      "Set out in [Statements at once and memory](../../running.md#statements-at-once-and-memory).",
    settings: [
      {
        name: "NOVI_QUERY_TIMEOUT_SECONDS",
        default: "300",
        holds: "How long one question may run.",
      },
      {
        name: "NOVI_QUERY_MAX_RESULT_MB",
        unset: "64, or less on a server with less memory",
        holds: "The largest answer; past it the answer is cut and says so.",
      },
      {
        name: "NOVI_QUERY_HELD_RESULTS_MB",
        unset: "Four times `NOVI_QUERY_MAX_RESULT_MB`, or less on a server with less memory",
        holds: "The answers a server holds at once, for everyone.",
      },
      {
        name: "NOVI_QUERY_CACHE_MB",
        unset: "128, or less on a server with less memory",
        holds: "Each server's memory for answers kept to serve again.",
      },
      {
        name: "NOVI_QUERY_SHARED_CACHE_MB",
        default: "1024",
        holds: "With PostgreSQL: answers kept in Novi's database for every server.",
      },
      {
        name: "NOVI_VALUES_TIMEOUT_SECONDS",
        default: "10",
        holds: "How long listing a filter's values may take.",
      },
      {
        name: "NOVI_TABLE_MAX_SKIP_ROWS",
        default: "100000",
        holds:
          "How far one jump of the scrollbar may go in a table that reads on from the database.",
      },
      {
        name: "NOVI_DOWNLOAD_MAX_ROWS",
        default: "1000000",
        holds: "The most rows a download holds.",
      },
      {
        name: "NOVI_DOWNLOAD_TIMEOUT_SECONDS",
        default: "1800",
        holds: "How long a download may take.",
      },
    ],
  },
  {
    title: "Questions over several data sources",
    settings: [
      {
        name: "NOVI_COMBINE_MAX_VALUES",
        default: "100000",
        holds:
          "The values (rows times columns) one question may take from its data sources to combine.",
      },
      { name: "NOVI_COMBINE_AT_ONCE", default: "2", holds: "How many a server combines at once." },
      { name: "NOVI_COMBINE_MEMORY_MB", default: "256", holds: "The memory each may use." },
    ],
  },
  {
    title: "Uploaded files",
    intro: "Set out in [Uploaded files](../../running.md#uploaded-files).",
    settings: [
      { name: "NOVI_UPLOAD_FILE_MB", default: "200", holds: "The largest file." },
      {
        name: "NOVI_UPLOAD_TOTAL_GB",
        default: "10",
        holds: "All files together, with their published copy.",
      },
      {
        name: "NOVI_UPLOAD_COLUMNS",
        default: "2000",
        holds: "The most columns of a file, before any are left out.",
      },
    ],
  },
];
