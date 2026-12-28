# Environment variables

<!-- Written by `pnpm docs:reference` from the code. Change what it is written from, not this page. -->

Everything the server reads from its environment, once, as it starts. A
wrong value stops it with a message that names the variable. What an
administrator changes while Novi runs is under
[Settings](../admin/settings.md).

## The server

| Variable | Unset | What it is for |
| --- | --- | --- |
| `NOVI_PORT` | `3000` | The port it listens on. Takes a port number, 1 to 65,535. |
| `NOVI_HOST` | `localhost` | The name or address it listens on: `0.0.0.0` in a container. Takes a host name or address to listen on. |
| `NOVI_SITE_URL` | `http://localhost:<port>` | The address people open. Sign-in and every change are refused from any other. `https` makes cookies `Secure`. Takes an `http` or `https` address without a path. |
| `NOVI_TRUSTED_PROXIES` | None | The proxies whose `X-Forwarded-For` is believed. See [Behind a proxy](../../running.md#behind-a-proxy). Takes addresses and networks, separated by commas. |
| `NOVI_SIGN_IN_PROXIES` | None | The proxies whose word is taken for who a person is, and nothing else. See [Behind a proxy that signs people in](../../running.md#behind-a-proxy-that-signs-people-in). Takes addresses, and networks no wider than a `/24` (a `/64` for IPv6), separated by commas. |
| `NOVI_LOG_LEVEL` | `info` | The least important line logged. Logs are JSON, a line each. Takes one of debug, info, warn, error. |
| `NOVI_STOP_NOT_READY_SECONDS` | 2 with PostgreSQL, 0 without | How long a stopping server answers not ready, still serving, before it stops. See [Behind a proxy](../../running.md#behind-a-proxy). Takes a number of seconds, 0 to 300. |

## What it keeps

| Variable | Unset | What it is for |
| --- | --- | --- |
| `NOVI_DATA_DIR` | `.novi` | The folder of the embedded database, its lock, its key, and the `files` data sources may open. From the folder the server starts in, which is `apps/server` for `pnpm start`. Takes a folder. |
| `NOVI_DATABASE_URL` | The embedded database | Novi's own PostgreSQL database, 15 or later. See [With PostgreSQL](../../running.md#with-postgresql). Takes a `postgres://` address. |
| `NOVI_SECRET_KEY` | A key made in the data directory; required with `NOVI_DATABASE_URL` | The key that encrypts passwords and other secrets. `openssl rand -base64 32` makes one. Takes 32 bytes in base64; several, separated by commas, newest first. |
| `NOVI_SYNC_DIR` | `.novi/synced` | Where copies of synced sources and uploaded files are kept: the data directory's `synced` folder unless set. Several servers must share it. Takes a folder. |
| `NOVI_SYNC_WORK_DIR` | `NOVI_SYNC_DIR` | A folder on the server's own disk where syncs write their next copy, for a `NOVI_SYNC_DIR` on a network file system. See [Synced copies over a network](../../running.md#synced-copies-over-a-network). Takes a folder. |
| `NOVI_SESSION_IDLE_DAYS` | `7` | A sign-in ends after this long without use. Takes a number of days, up to 365. |
| `NOVI_SESSION_MAX_DAYS` | `30` | A sign-in ends this long after it began, used or not. Takes a number of days, up to 365. |

## What it may reach

Set out in [What data sources may reach](../../running.md#what-data-sources-may-reach).

| Variable | Unset | What it is for |
| --- | --- | --- |
| `NOVI_FILE_ROOTS` | None | Folders whose files may be data sources, besides `files` in the data directory. Takes folders, separated by commas. |
| `NOVI_ALLOWED_HOSTS` | Any host | The only places data sources, sign-in providers, and the mail relay may be at. Takes host names, `.example.com` for a domain, addresses, and networks, separated by commas. |
| `NOVI_SIGN_IN_LOOPBACK_HTTP` | `false` | `true` lets a sign-in provider on this machine be reached over plain `http`, to try one. Takes true or false. |
| `NOVI_SYNC_LOOPBACK_HTTP` | None | Places on this machine a synced source's service may be at, over plain `http`, to try one against a stand-in. Takes loopback addresses with their ports, separated by commas. |
| `NOVI_SYNC_SERVER_CREDENTIALS` | `false` | `true` lets a synced source sign in with the cloud role the server itself runs under. Takes true or false. |
| `NOVI_BASE_MAP_LOOPBACK_HTTP` | None | Places on the viewer's machine map tiles may come from over plain `http`, to try a tile service. Takes loopback addresses with their ports, separated by commas. |

## Questions

Set out in [Statements at once and memory](../../running.md#statements-at-once-and-memory).

| Variable | Unset | What it is for |
| --- | --- | --- |
| `NOVI_QUERY_TIMEOUT_SECONDS` | `300` | How long one question may run. Takes a number of seconds, 1 to 86,400. |
| `NOVI_QUERY_MAX_RESULT_MB` | 64, or less on a server with less memory | The largest answer; past it the answer is cut and says so. Takes a number of megabytes, 1 to 4096. |
| `NOVI_QUERY_HELD_RESULTS_MB` | Four times `NOVI_QUERY_MAX_RESULT_MB`, or less on a server with less memory | The answers a server holds at once, for everyone. Takes a number of megabytes, 1 or more. |
| `NOVI_QUERY_CACHE_MB` | 128, or less on a server with less memory | Each server's memory for answers kept to serve again. Takes a number of megabytes, 0 (no cache) to 65,536. |
| `NOVI_QUERY_SHARED_CACHE_MB` | `1024` | With PostgreSQL: answers kept in Novi's database for every server. Takes a number of megabytes, 1 or more. |
| `NOVI_VALUES_TIMEOUT_SECONDS` | `10` | How long listing a filter's values may take. Takes a number of seconds, 1 to 600. |
| `NOVI_TABLE_MAX_SKIP_ROWS` | `100000` | How far one jump of the scrollbar may go in a table that reads on from the database. Takes a whole number of rows, 1 to 10,000,000. |
| `NOVI_DOWNLOAD_MAX_ROWS` | `1000000` | The most rows a download holds. Takes a whole number of rows, 1 to 100,000,000. |
| `NOVI_DOWNLOAD_TIMEOUT_SECONDS` | `1800` | How long a download may take. Takes a number of seconds, 1 to 86,400. |

## Questions over several data sources

| Variable | Unset | What it is for |
| --- | --- | --- |
| `NOVI_COMBINE_MAX_VALUES` | `100000` | The values (rows times columns) one question may take from its data sources to combine. Takes a whole number of values, 1 to 5,000,000. |
| `NOVI_COMBINE_AT_ONCE` | `2` | How many a server combines at once. Takes a whole number of steps, 1 to 64. |
| `NOVI_COMBINE_MEMORY_MB` | `256` | The memory each may use. Takes a whole number of megabytes, 16 to 65,536. |

## Uploaded files

Set out in [Uploaded files](../../running.md#uploaded-files).

| Variable | Unset | What it is for |
| --- | --- | --- |
| `NOVI_UPLOAD_FILE_MB` | `200` | The largest file. Takes 1 to 10,240 MB. |
| `NOVI_UPLOAD_TOTAL_GB` | `10` | All files together, with their published copy. Takes 1 to 65,536 GB. |
| `NOVI_UPLOAD_COLUMNS` | `2000` | The most columns of a file, before any are left out. Takes 1 to 2000 columns. |
