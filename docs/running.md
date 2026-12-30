# Running Novi

How to start Novi, keep it running, and move it to a new version.
[Architecture: Deployment](architecture.md#deployment) describes the two
modes, and [Environment variables](guide/reference/settings.md) lists every
setting the server reads.

- [Try it](#try-it)
- [The first administrator](#the-first-administrator)
- [With PostgreSQL](#with-postgresql)
- [Statements at once and memory](#statements-at-once-and-memory)
- [What data sources may reach](#what-data-sources-may-reach)
- [Connecting data sources](#connecting-data-sources)
- [Single sign-on](#single-sign-on)
- [Email and subscriptions](#email-and-subscriptions)
- [Public links](#public-links)
- [Agents](#agents)
- [Deleting for good](#deleting-for-good)
- [Behind a proxy](#behind-a-proxy)
- [New versions](#new-versions)
- [Backups](#backups)
- [Locked out](#locked-out)
- [When Novi does not start](#when-novi-does-not-start)
- [On AWS](#on-aws)
- [Measuring](#measuring)

## Try it

One container, nothing else to install. Novi keeps everything in the `novi`
volume and comes with a sample data source.

```sh
docker build -f deploy/Dockerfile -t novi .
docker run --name novi -p 127.0.0.1:3000:3000 -v novi:/data novi
```

`-p 127.0.0.1:3000:3000` publishes Novi to this machine only. Without the
address, Docker publishes it on every network the machine is on. To keep
the data in a folder instead of a volume, make the folder writable by user
1000, which is who Novi runs as in the image. Give the container 384 MB of
memory or more: that is [enough for a small team](#how-small-a-server-can-be),
and 256 MB for light use.
[Questions on much data need more](#statements-at-once-and-memory).

From a checkout, without Docker (Node 22.18 or later, pnpm 12):

```sh
pnpm install
pnpm build
pnpm start
```

Either way Novi is at <http://localhost:3000>. This is embedded mode: one
process, with its database in the data directory, which `pnpm start` makes
at `apps/server/.novi`. It suits a trial or one
small team. For anything people depend on, use
[PostgreSQL](#with-postgresql). A first start from a checkout makes its
database, and takes about 1.1 GB of memory while it does; later ones take
half of that.

In embedded mode, what Novi says is saved is on the disk: a server that is
killed, a power cut, or a machine that stops loses none of it and leaves the
database whole. That holds as far as the disk keeps its word. One that says
it wrote what it still holds in a memory without power, or that breaks,
loses data all the same: take [backups](#backups), or use PostgreSQL. So may
a file system that cannot confirm the names of new files, as some shared
folders cannot: a power cut may lose the secret key or the whole database
there, and Novi warns of it in its log at each start. A file kept beside the
database, one people upload or the copy of a synced data source, may be
missing if a power cut comes just as it is put in its place. A disk that
fails to write stops the server, which says so in its log; start it again
once the disk is mended.

The files of the embedded database grow far more slowly once as much is
removed as is written: mostly once Novi has run for as long as it keeps
[runs](guide/admin/settings.md). From then on new records take the room of
those removed. The files may get a little smaller, seldom much: keeping
runs for fewer days slows their growth sooner and gives little of the disk
back.

## The first administrator

A new installation prints a setup link in its log:

```json
{"level":"warn","msg":"Novi is not set up yet. Open the setup link to create the first administrator; it works once.","setupUrl":"http://localhost:3000/setup#token=..."}
```

Open it and choose a name, an email, and a password. Until someone does, a
new link is printed at every start, and earlier ones keep working. After
setup, the link is closed for good; more people are added by invitation
from the admin screens.

- Whoever opens the link first becomes the administrator: until setup is
  done, treat the log as a secret.
- A new installation lets everyone save in the shared collections: Everyone
  may edit the root collection, so what one person saves there their
  colleagues can open. Narrow it in Admin, Permissions, Collections. Seeing
  a question still needs access to its data.
- The link is not printed when `NOVI_LOG_LEVEL` is `error`.

## With PostgreSQL

`deploy/compose.yaml` runs Novi with PostgreSQL as its application database.

```sh
install -m 600 deploy/example.env deploy/.env     # for you alone to read; then fill it in
docker compose -f deploy/compose.yaml up -d
docker compose -f deploy/compose.yaml logs novi   # the setup link
```

| In `deploy/.env` | Holds |
| --- | --- |
| `NOVI_SITE_URL` | The address people type, without a path: `https://bi.example.com`. |
| `NOVI_DB_PASSWORD` | The password of Novi's own database. Letters and digits (`openssl rand -hex 24`). |
| `NOVI_SECRET_KEY` | The key that encrypts data source passwords (`openssl rand -base64 32`). Keep a copy somewhere safe. |
| `NOVI_ALLOWED_HOSTS` | Optional: the only hosts data sources may connect to. |
| `NOVI_TRUSTED_PROXIES` | Optional: the [proxy in front of Novi](#behind-a-proxy). |
| `NOVI_SIGN_IN_PROXIES` | Optional: a [proxy that signs people in](#behind-a-proxy-that-signs-people-in), and nothing else. |
| `NOVI_PUBLISH` | Where Novi is published: `127.0.0.1:3000` by default, for a proxy on the same machine. |

- The compose file hands these and every other line of `deploy/.env` to
  Novi, so any [other setting](guide/reference/settings.md) goes there too.
  `deploy/example.env` has a line for each one most often set. A line left
  blank counts as not set, and one Novi does not know is
  [named in its log](#when-novi-does-not-start). `NOVI_DATA_DIR` alone has
  no effect there: in the container the folder is `/data`, on the `files`
  volume, which is what a [backup](#backups) holds.
- A setting given in the shell that runs `docker compose` wins over the
  file's. It reaches Novi for those in the table, `NOVI_DATABASE_URL`,
  `NOVI_HOST`, `NOVI_PORT`, and `NOVI_LOG_LEVEL`; write any other in
  `deploy/.env`.
- `NOVI_SITE_URL` must be exactly what is in the browser's address bar.
  Novi refuses sign-in and every change from any other origin, so a wrong
  value shows as "sign-in does not work".
- With your own PostgreSQL (15 or later), set `NOVI_DATABASE_URL` and
  `NOVI_SECRET_KEY` in `deploy/.env`, and take the `db` service, and the
  `depends_on` that waits for it, out of the compose file. Give Novi a
  database of its own; it creates its tables at startup.
- Any number of Novi containers may share one database. Give them one
  shared folder for `NOVI_SYNC_DIR` (a shared volume) if they serve
  [synced sources](#azure-devops-boards), including [uploads](#uploaded-files). Each copy and every uploaded part is a file there.
  Data sources on SQLite and DuckDB files need a folder of their own
  mounted at the same path on every server ([`NOVI_FILE_ROOTS`](#what-data-sources-may-reach)).

### What several servers share

Servers act as one installation through
the application database and, for synced sources, the sync folder.

| Shared | So that |
| --- | --- |
| A row per server, renewed every 2 seconds | Each knows which servers are up. One that stops is forgotten at once; one that dies, within 10 seconds. |
| Each data source's statement limit | The servers divide it among them. For a synced source each server has the limit for its own copy. Statements already running when the limit falls or a server loses its lease can finish. |
| Statements running | A statement asked for on several servers at once runs once, and the others wait for it. It may run again where it ends just as another server asks for it, or where its server dies or loses the database. |
| Cached results, sealed with `NOVI_SECRET_KEY` | A result computed on one server is served by all of them, up to `NOVI_QUERY_SHARED_CACHE_MB` (1 GB by default) in the database: tidied back to it every 10 seconds, or sooner when a server wrote a quarter of it, so between tidies it may hold about a quarter more per server. |

After a failover to a standby that was behind, restart the servers one
after another. Until then a data source may run more than its limit, or
keep places nobody uses, and a question may wait for a statement nobody
runs ([what differs, and for how long](architecture.md#several-servers)).
A restart does not bring back what people saved in the moments the standby
lacks, and an older kept result may be shown until it expires or somebody
presses Refresh.

Servers share results and statements only with servers whose first
`NOVI_SECRET_KEY` is the same: the stored keys of both are digests made
with it. Servers whose first keys differ share nothing of either, though
they still divide each source's statement limit. To change the key, put
the new key first and the old one after it (comma-separated) on every
server, and restart them; while some still have the old key first, each
side computes what it asks for itself. Keep the old key listed while
anything saved with it remains: a password or other secret is sealed
with the key that was first when it was saved, opens only while that key
is listed, and is sealed with the new key when it is entered again. The
[address of a public link](#who-can-read-the-addresses) is entered by
nobody, so its key is needed for as long as the link's address is.

Each server opens three kinds of connection: its pool (10), one for its
heartbeat, and one it listens for the others' signals on. A connection
pooler in front of PostgreSQL must pool by session. One that pools by
transaction gives each to any connection: the limits below, and the lock
that lets one server upgrade the schema at a time, may then hold for
another's work and not for Novi's. And where `LISTEN` does not get through,
the servers look five times a second while they wait, and a sync or a report
asked for begins within 5 seconds instead of at once.

### Limits on every connection

Novi sets these on each session as it
opens (by statements, so a pooler that refuses connection parameters
still works):

| Limit | Value | So that |
| --- | --- | --- |
| A statement (`statement_timeout`) | 60 seconds; 5 for a heartbeat, which the server also gives up itself | No statement holds a connection or a lock indefinitely |
| A transaction left idle (`idle_in_transaction_session_timeout`) | 5 seconds | A server frozen inside a transaction (a paused virtual machine, a stopped process) loses its session, and the locks it held |
| Isolation (`default_transaction_isolation`) | `read committed`, whatever the database's default | What a server reads after taking a lock or a row is what is committed then |
| Compiling statements (`jit`) | Off, on Novi's own database only | PostgreSQL does not compile the statements that find what a person may see, which run in milliseconds. It would while the tables have no statistics (some 60 ms in a new installation, a second from about 200 questions), and with them only where hundreds of questions are built on others |
| Waiting for a data source's lock while dividing places | 2 seconds, then tried again | A stuck rebalance holds up no other |
| Opening a connection | 10 seconds | |
| Keepalive | Probes after 10 seconds of silence | A connection to a database that went away is found lost |

### Settings of one data source

An administrator sets these in the source's form, under **Admin →
Data sources**, **Advanced options** (in brackets, the property that
`PATCH /api/v1/datasources/:id` takes):

| Setting | Default | Means |
| --- | --- | --- |
| **Queries at once** (`statementLimit`) | Empty: the engine's, which the field shows (16 unless the engine says) | How many queries Novi runs on the source at once, all servers together or on each server for a synced copy. Give a warehouse its number of slots, less any kept for others. A quarter of it (at least one) is kept for people's questions: downloads and profiling never take those places, and profiling runs one query at a time and never on a source limited to one. |
| **Keep results** (`cacheTtlSeconds`) | 5 minutes for a data source as it is added. An upgrade changes none: one added before this was the default keeps what it had, Off unless someone set it | How long a result is kept and served again, to anyone the access rules give the same rows. A change removes the results already kept. Within the last tenth of it (at most a minute), a result still asked for is computed again once while it is served. A synced source and uploaded files do not go by it: an answer from their copy is kept until the next copy, and is never older than it. There it is only for what can change by itself: SQL written by hand, and a calculation, filter, or row policy that reads the time now. |

The API takes them too, from an administrator who signed in, not a token.
This signs one in who has a password, and signs them out at the end. Put your site's
address in it, and save it as `source-settings.sh`:

```sh
#!/bin/sh
# Shows a data source's settings, or changes them:
#   sh source-settings.sh <id> ['{"revision": 1, "statementLimit": 5}']
set -eu
site=https://bi.example.com
source=${1:?give the id of a data source}
change=${2:-}

umask 077
work=
api() {
  curl --silent --show-error --fail-with-body \
    --cookie "$work/session" --cookie-jar "$work/session" \
    -H "Origin: $site" -H "X-Novi-Request: 1" -H "Content-Type: application/json" "$@"
}
finish() {
  trap '' HUP INT QUIT PIPE TERM # from here to the end nothing stops it
  if [ -t 0 ]; then stty echo; fi
  [ -n "$work" ] || return 0
  if [ -s "$work/session" ]; then
    api --max-time 5 -X POST "$site/api/v1/auth/sign-out" >/dev/null 2>&1 ||
      echo "Not signed out: Novi did not answer. Choose Sign out everywhere on your account." >&2
  fi
  rm -rf "$work"
}
trap finish EXIT
trap 'exit 130' HUP INT QUIT PIPE TERM
work=$(mktemp -d "${TMPDIR:-/tmp}/novi.XXXXXX")
: >"$work/session"

printf 'Email: ' >&2
IFS= read -r email
printf 'Password: ' >&2
if [ -t 0 ]; then stty -echo; fi
IFS= read -r password
if [ -t 0 ]; then stty echo; fi
echo >&2

json() { printf '%s' "$1" | sed 's/[\\"]/\\&/g'; }
printf '{"email": "%s", "password": "%s"}' "$(json "$email")" "$(json "$password")" |
  api -d @- "$site/api/v1/auth/sign-in" >/dev/null

if [ -n "$change" ]; then
  api -X PATCH -d "$change" "$site/api/v1/datasources/$source"
else
  api "$site/api/v1/datasources/$source"
fi
echo
```

The id is the end of the data source's address under **Admin → Data
sources**. Look first, then change:

```sh
sh source-settings.sh 0198c0de-0000-7000-8000-000000000000
sh source-settings.sh 0198c0de-0000-7000-8000-000000000000 \
  '{"revision": 1, "statementLimit": 5, "cacheTtlSeconds": 3600}'
```

`revision` is the one the first command shows; it grows with every change,
and a change based on an earlier one is refused. `null` puts
`statementLimit` back to its default, and is Off for `cacheTtlSeconds`.

The password is asked for, not shown, and never written to a file or seen in
the list of processes. The session is in a folder only you can read, which
goes when the script ends, however you stop it: once it is signing out, it
finishes, within five seconds. If the machine itself stops, or the script is
killed with `kill -9`, end the session with **Sign out everywhere** on your
account, and remove the folder, `novi.` and six letters in `$TMPDIR` or
`/tmp`.

A server's own `NOVI_QUERY_CACHE_MB` is memory for the small cached
results it serves most; "Connections at most" in a source's connection
form is still each server's pool.

A change to the limit waits for the live servers to pause starts at
that source. Statements already sent can finish. The saved limit
applies to everyone else, including those waiting for a connection or
for room. Raising it lets more through as soon as places are available.
If a server cannot confirm the pause, the save can be refused as busy.
Check that each server can reach the application database and try again.

A source with 50 runs in line refuses new arrivals. Readers already
admitted can return to that line after waiting elsewhere. Each server
admits at most the source's limit plus 100 at that source, counting
personal queues, refreshes and upkeep too. After a decrease there can
be more until some finish. A busy source leaves other sources their
own allowances.

### How small a server can be

The least the image was measured to do a small team's day on, on Linux with
the container held to these limits, on a new installation, each thing once
and one after another: opening and refreshing a dashboard of
eight cards, ten people at once, questions of 50,000 rows, a sync, a copy of
a synced source, an upload, a report with seven pictures, and a million rows
as a file.

| Mode | Memory | Processor | Healthy after | A dashboard | A report |
| --- | --- | --- | --- | --- | --- |
| PostgreSQL, its database elsewhere | 192 MB | 1 | 6 s | 0.8 s | 2 s |
| | 192 MB | 0.25 | 7 s | 3.5 s | 10 s |
| | 192 MB | 0.1 | 13 s | 7 to 8 s | 20 to 24 s |
| | 192 MB | 0.05 | 20 to 27 s | 15 to 18 s | 48 to 56 s |
| Embedded | 256 MB | 1 | 6 s | 0.5 s | 1.2 s |
| | 256 MB | 0.1 | 18 to 25 s | 7 s | 23 to 26 s |

- With less memory than this, processes are ended for want of it: at 160 MB
  with PostgreSQL, and at 224 MB embedded, not every step was done.
- **Where people open and refresh dashboards all day, give an embedded server
  384 MB.** That was measured on a database of 96 MB, with 4,000 questions and
  the record of 150,000 runs. For eight minutes ten people refreshed two
  dashboards of eight cards, one on the sample and one on an uploaded table,
  with one person's questions, lists, and saves in between. With 384 MB
  nothing ended, and all 18,800 cards of two such runs were answered.
- **With 320 MB the same use fills the memory within minutes.** Engine
  processes then ended in each of four runs, and some cards were refused: 189
  of 12,000 in one run, a handful at most in the others. The server itself
  went on.
- **An embedded server of 256 MB is for light use: one person at a time.** On
  that database one person's work was all answered, with another saving beside
  it and ten people refreshing one dashboard now and then. Ten people on both
  dashboards had a third or more of their cards refused, from the first minute
  on, and the server ended in one run of six. On a small database it ended in 2
  of 248 reports sent one after another, and in 6 of 64 sent while ten people
  refreshed dashboards.
- A server that ended is away until it is started again, so have the container
  do that by itself (Docker's `--restart unless-stopped`, as the compose file
  has).
- A quarter of a processor is the least on which all of it was done, each step
  within a minute, which is as long as was waited. With 0.1 the million rows
  as a file mostly take longer, and an embedded server of 256 MB refused the
  copy one time in two. With 0.05 the file always takes longer, and the copy
  and the report at times.
- Large answers of long texts and of numbers from databases (four people with
  62 MB each, 3.4 million numbers) ended no server with PostgreSQL and 256 MB
  or more, nor an embedded one with 512 MB. With less, some did: 192 MB with
  PostgreSQL and 256 MB embedded are for answers of ordinary size.
- Large answers of short texts, nearly all different, ended none of these
  either: one person's 60 MB, and four people's 15 MB or 60 MB each at once.
  Below 1 GB some of the last are refused as busy. They ended an embedded
  server of 320 MB one time in three.
- Large answers from files and synced sources need more: DuckDB reads those in
  a process of its own, beside the server. Give 1 GB or more: with it four
  people were answered 62 MB each at once, ten times of ten, but one person's
  four of that size ended the server three times of ten. With 512 MB both
  were refused each time.
- What a server holds of answers follows its memory
  ([below](#statements-at-once-and-memory)).

## Statements at once and memory

How many statements a server runs at once is bounded by each data
source's [queries at once](#with-postgresql) and each person's runs
(4 at once on each server), not by memory: a result holds what it has
grown to, not what it might grow to.

| A server holds at most | Set by |
| --- | --- |
| Results as sent (each value's JSON text), counted as they grow: running statements' rows, those their drivers read ahead included, results being written until their client has taken them, and a download of a question over several data sources until its file is read. In memory a value takes up to about twice its text, and a large one is held again while it is read and while it is written: up to three times the count in all (measured below). Long columns of short texts take about theirs; numbers with blanks among them take up to three times theirs before they are read or written | `NOVI_QUERY_HELD_RESULTS_MB`: four times `NOVI_QUERY_MAX_RESULT_MB` (256 MB) by default, or [fewer on a small server](#what-a-server-of-each-size-holds). One person holds at most half, except that a person's only result may grow to its own limit: set below twice `NOVI_QUERY_MAX_RESULT_MB`, one large result can hold more than half, and all of it when set no higher than that limit. |
| Beyond that, for each statement running: what its driver holds uncounted (below) | The engine |
| For each answer or file being written: what waits for its client to read, 256 kB and a piece of 64 kB, and the response's piece the socket has not taken yet | Fixed |
| For each download of one data source's rows: the batch read for it and not yet written, which ends with the row that takes it past 4 MB (a row is 64 MB at most), and as much again where the driver reads the next batch ahead (PostgreSQL's family); from Snowflake, the rows of the partition being read; not counted with the results above | 4 MB and a row, or twice that; 128 MB from Snowflake, past which the download is refused; a data source's `statementLimit` bounds how many are open |
| Cached results in its own memory | `NOVI_QUERY_CACHE_MB` (128 MB, or less on a small server) |

Where you set these, Novi takes them as they are. Give Node's heap at least three times `NOVI_QUERY_HELD_RESULTS_MB`, plus
`NOVI_QUERY_CACHE_MB`, plus 128 MB of the server's own: 1 GB with the
defaults (`NODE_OPTIONS=--max-old-space-size=1024`). The combining step
and DuckDB sources use memory of their own, outside the heap (below).

Measured with the defaults, on sixty statements at once over five
engines (values of 1 to 60 MB, rows of 1 MB): a server with a 1 GB heap
answered or refused each and lived. Its heap reached 777 MB (717 MB
after a collection) where single values were 60 MB, about three times
the 256 MB held, and stayed under 450 MB with values of 1 to 32 MB. Node's memory outside the heap (buffers being read and
written) stayed under 650 MB. The process at its peak used up to 1.1 GB
more than when idle, garbage not yet collected included: give the
machine or container the heap and about 1 GB more.

The image starts Node with settings for the memory the container may use, or
the machine's where that is less:

| Memory | Set at each start |
| --- | --- |
| Any | `MALLOC_ARENA_MAX=2`, `MALLOC_TRIM_THRESHOLD_=131072`, and `MALLOC_MMAP_THRESHOLD_=131072`: freed memory goes back to the system |
| 320 MB or more, embedded | `MALLOC_MMAP_THRESHOLD_=32768` in place of that one. Compiling and running the embedded database otherwise leaves the system's allocator with memory nothing uses. The server holds 60 to 90 MB less at rest and 70 to 100 less at its most, for about 6 % more of the processor over a day's work, most of it as the server starts and first uses its database. It changes nothing with PostgreSQL |
| 384 MB or less | Also `--max-semi-space-size=2` in `NODE_OPTIONS`: Node keeps 6 MB for new objects and not 48. It holds about 30 MB less, and takes more of the processor: about a quarter on long lists, three quarters on a download of a million rows. And `--wasm-num-compilation-tasks=1`: the embedded database's code is compiled by one task at a time |
| Less than 320 MB | `--max-semi-space-size=2` too, and in place of the other `--no-wasm-tier-up --no-wasm-dynamic-tiering`: the embedded database's code stays as it was first compiled. Everyday work takes about the same time. Long lists take about a third more, and counting a large table twice as long |

A variable you give the container yourself wins: with
`NODE_OPTIONS=--max-semi-space-size=16` a small container keeps Node's own
48 MB. These are the server's own: the processes it starts for engines get
no environment, and flags of their own. `pnpm start` sets none of this.

- A statement takes room for one batch of its rows and a small result
  (4.25 MB) once it holds its connection, and keeps a batch of room ahead
  of its rows as they arrive, where the server has it. With 256 MB held,
  60 statements run before the next waits for room, and with 64 MB, 15; a statement waiting
  for a connection holds none.
- A row with no room waits at the data source while its run asks for
  room, where the engine allows (below). A run that cannot have room (the
  server's memory is all held by results waiting to grow, or a row in
  hand had none) gives back what it holds and runs its statement once
  more with room for a whole result.
- A result that finds no room within what remains of its 15 seconds
  of waiting is refused whole ("The
  server is busy holding other large results…"), never cut. Its
  statement is stopped at its source.
- Where many large results are asked for at once, all of their
  statements start, the server's memory is soon held by results that
  cannot grow, and the last asked are sent back, one at a time, while
  the first asked finish on what they gave back. So such a load is
  answered a few results at a time, about in the order it was asked, and
  a statement sent back runs twice at its source.
  Measured: sixty results at the 64 MB limit, asked for at once, had
  their last answer after 18 to 31 seconds, and 48 to 60 of them were
  answered, the rest refused as above.
- Raise `NOVI_QUERY_HELD_RESULTS_MB` where many people read large results
  at once, and give the server the memory for it.

What each engine's driver holds uncounted, for each statement running:

| Engine | A row its run has no room for | Held beyond its run's room |
| --- | --- | --- |
| PostgreSQL, Redshift | Waits at the server: the driver reads a row's header and stops reading until it has room | A socket's read, 64 kB |
| MySQL, MariaDB | Waits at the server, the same way, by its packet's header | A socket's read, 64 kB; a row whose size once parsed passes its packet's (text with many characters to escape) is given room at once or dropped |
| SQL Server | Handed over whole by the client's library: given room at once, or dropped. The server cuts each long value at what the run may read, and a statement is stopped once one row has brought 1 MB more than that | The row that is arriving, and 1 MB |
| SQLite, DuckDB, synced sources, the combining step | Stays in the engine's own process while its room is asked for | The message a batch arrives in, while it is read: a batch (4 MB), or one row larger than that, held about twice more beside its rows for that moment (a row of 32 MB took 100 MB of the server's resident memory as it arrived, measured on macOS). What the engine itself holds is in [its own process](#engine-hosts) |
| ClickHouse, InfluxDB 3, BigQuery, Databricks, Snowflake, Trino, Amazon Athena | Waits at the server (Databricks' at its storage): the response is read on only with room for another piece | A socket's read and the stream's buffer, about 128 kB |

Of a message that is not a row (an error, a notice), every engine's
driver keeps the first 16 kB, however long the engine made it.

### What a server of each size holds

Not set, `NOVI_QUERY_MAX_RESULT_MB`, `NOVI_QUERY_HELD_RESULTS_MB` and
`NOVI_QUERY_CACHE_MB` follow the memory the server has. The log says at the
start (`info`) which of them are less than the defaults, and what they are
(`largestAnswerMb`, `heldResultsMb`, `cacheMb`).

| Memory of the container | Results held at once | Cached | The largest answer |
| --- | --- | --- | --- |
| 192 MB, with PostgreSQL | 46 MB | 1 MB | 46 MB |
| 256 MB, with PostgreSQL | 64 MB | 12 MB | 64 MB |
| 256 MB, embedded | 64 MB | 2 MB | 64 MB |
| 320 MB, with PostgreSQL | 66 MB | 33 MB | 64 MB |
| 320 MB, embedded | 64 MB | 24 MB | 64 MB |
| 512 MB | 88 MB | 44 MB | 64 MB |
| 768 MB | 176 MB | 88 MB | 64 MB |
| 1 GB or more | 256 MB | 128 MB | 64 MB |

- What counts is Node's heap (256 MB in a container of 512 MB or less, half
  the memory in a larger one), or what the container leaves for it where
  that is less: its memory without 100 MB, or 128 MB with the embedded
  database. Of the heap 120 MB are the server's own; two thirds of the
  rest are for results held and a third for cached ones. One largest
  answer may always be held: 64 MB, or half the heap where that is less.
  A larger one is cut and says so, as on every server.
- Set `NOVI_QUERY_MAX_RESULT_MB` or `NOVI_QUERY_HELD_RESULTS_MB`, and
  neither follows the memory: the one not set is its default. The cache
  follows it until its own is set.
- Servers on one database that cut answers at different sizes do not share
  them: each asks the data source for its own.
- With 64 MB held, one answer of 64 MB has it all, and only while its
  person has nothing else open: beside another result of theirs it may
  grow to half. The next large answer waits up to 15 seconds for the
  first to be read, and is then refused as busy.
- With 64 MB held and a data source's `statementLimit` raised past 15,
  dashboards of slow statements that several people open at once can have
  cards refused as busy: a card waits 15 seconds for room at most.
- Large answers from DuckDB data sources want 1 GB or more: the engine's
  memory is beside the server's, and in a smaller container the system
  mostly ends the engine for it, and now and then the server.

## What data sources may reach

The person running the server decides what Novi can open; an administrator
in the app cannot widen it.

| Setting | Effect |
| --- | --- |
| The `files` folder of the data directory (`/data/files` in the image) | SQLite and DuckDB files put here can be added as data sources. |
| `NOVI_FILE_ROOTS` | More folders whose files may be opened, separated by commas. Mount them into the container read-only. None opens the folders Novi keeps copies and uploads in (`NOVI_SYNC_DIR`, `NOVI_SYNC_WORK_DIR`), even one that names them or reaches them by another path or mount. |
| `NOVI_ALLOWED_HOSTS` | When set, data sources may connect only to these: host names, `.example.com` for a domain and its subdomains, addresses, and blocks such as `10.0.0.0/8`. When empty, any host. |

Cloud metadata addresses (Azure's platform address 168.63.129.16 among
them) and link-local ranges are never connected to, whatever is allowed;
nor is an IPv6 address reached through one of them (6to4 and Teredo
addresses carry the IPv4 address they are delivered to).

### Who may reach what

The server reaches these places for people, each held to the
same host rules, checked on the address a name resolves to, and sent to
that address only:

| Who | By default | Private networks | This machine | Plain `http` |
| --- | --- | --- | --- | --- |
| An email relay | Any host | Yes | Yes | SMTP can be unprotected only on this machine |
| A database data source | Any host | Yes | Yes | (not HTTP) |
| The storage a data source's service leaves results in (Databricks) | Public addresses | Only hosts and networks named in `NOVI_ALLOWED_HOSTS` | Only where `NOVI_ALLOWED_HOSTS` names it | Never |
| A synced source's service (Azure DevOps, DynamoDB) | Public addresses | Only hosts and networks named in `NOVI_ALLOWED_HOSTS` | Only the places named in `NOVI_SYNC_LOOPBACK_HTTP`, or in `NOVI_ALLOWED_HOSTS` | Only to the places named in `NOVI_SYNC_LOOPBACK_HTTP` |
| A sign-in provider | Any host | Yes (a provider is often internal) | Yes | Only to this machine, with `NOVI_SIGN_IN_LOOPBACK_HTTP=true`. A directory (LDAP) can be unencrypted anywhere, where an administrator chooses so. |
| The document of an app that [connects by signing in](#connecting-an-app-by-its-address) | Public addresses | Never, even one named in `NOVI_ALLOWED_HOSTS`: whoever asks to connect chooses the address | Never | Never |

A public address is one IANA's special-purpose registries do not mark
"not globally reachable": private networks, this machine, documentation,
benchmarking and reserved blocks, and IPv6 outside `2000::/3` (unique
local `fc00::/7`, the old site-local `fec0::/10`) are not.
`NOVI_ALLOWED_HOSTS`, when set, narrows every row to its list. A
service or a provider reaches this machine only by `localhost` or a
loopback address written as such: a name that resolves to a loopback
address is refused. No redirect is followed, and a refusal names the host
as it was given, never the address a name resolved to.

| Setting | Effect |
| --- | --- |
| `NOVI_BASE_MAP_LOOPBACK_HTTP` | For a local tile stand-in only, list loopback hosts and ports such as `127.0.0.1:3186`, separated by commas. Each server checks the list on save and when serving a page, and warns at startup if set. Unset, only HTTPS tiles are accepted. This opens HTTP on each viewer's machine. It grants a synced source nothing. |
| `NOVI_SYNC_LOOPBACK_HTTP` | Places on this machine a synced source's service may be at, reached there over plain `http` too: `127.0.0.1:3241`, `localhost:8080`, `[::1]:9000`, separated by commas. A place is read as a URL reads its address, and opens that address however a request writes it (`[0:0:0:0:0:0:0:1]` is `[::1]`, `[::ffff:127.0.0.1]` is `127.0.0.1`); an entry that is not a loopback address or `localhost` with a port stops the server at start, naming it. It is for trying Novi against a stand-in for the service, never for use: the server warns at every start that it is set, and a synced source's form says which places it opens. Unset, it opens none. |
| `NOVI_SYNC_SERVER_CREDENTIALS` | `true` lets a synced source sign in as the server itself: with the cloud role it runs under (an EC2 instance profile, an ECS task role, a web identity) or the credentials in its environment, chosen in the source's form ("This server's AWS role"). Anyone who may add a data source can then read whatever those credentials can, so the server warns at every start that it is set. The AWS SDK finds those credentials its own way, outside the host rules above: it reaches the instance metadata service, the container credentials address, or STS for a web identity, as the server's environment says ([Amazon DynamoDB](#amazon-dynamodb)); nothing a form holds reaches them. Unset, a form that chooses it is refused. |

- Give each data source a database user that can only read.
- Set `NOVI_ALLOWED_HOSTS` to the databases people analyze. Left empty, it
  also allows Novi's own application database; never give that database's
  user to a data source.

### Street map services

Use a separate host name for the [tile service](guide/admin/settings.md#street-maps).
Give a DNS name for a service on IPv6. Browsers reject IPv6 literals in
the page's image policy.

With **Request tiles with CORS** off, the browser can send the service
its own cookies. Cookies follow host names across ports, so a service
on Novi's host name must allow anonymous CORS and use a different
origin, such as a separate port. Even anonymous CORS sends cookies to
the page's own origin. Novi checks both themes and each subdomain
against the request and public addresses on save. The viewer's browser
checks its own address too and shows outlines if a request would send
Novi's session.

## Connecting data sources

What each engine's connection form asks for. Settings marked *advanced*
are under the form's "Advanced options".

Novi keeps at most 16 KiB of a database error or notice, measured in
UTF-8. A shortened message says it was cut and gives its original size
in bytes. Only someone allowed to write native queries on a source may
see the database's own query error.

What a database or its driver says is shown, logged, and kept with the
source's own password, keys, and tokens taken out: `[hidden]` stands
wherever one of them was. So where the password is an ordinary word such
as `postgres`, a refusal reads "could not connect to database
[hidden]", though it named the database and not the password. A password
shorter than 8 characters cannot be told from other words, and a message
that holds one is not shown at all.

### Temporary storage for downloads

A download ends at its row limit (`NOVI_DOWNLOAD_MAX_ROWS`) or before a
row larger than 64 MB. Direct streams also end at their byte limit,
1 GB. The last two are not settings. The file is then a valid file of
the first rows, and Novi tells whoever downloaded it that there are more.
Its run is recorded with what cut it in `query_executions.cut` (`rows`,
`bytes`, `value`, or `format` for an Excel file at Excel's own limit) and no
`error_code`, for it did not fail.

A download that cannot go on breaks its connection instead, so its file is
never taken for whole: at its time limit
(`NOVI_DOWNLOAD_TIMEOUT_SECONDS`, 30 minutes unless set), when its
database stops, or when Novi restarts. Its run is recorded with the
`error_code` (`query-timeout`, `datasource-unavailable`,
`query-cancelled`), which the page puts in words; one whose server was
killed is not recorded.

A download built on a SQL question that needs a final column check waits in a
private file in the server's system temporary directory (Node's
`os.tmpdir()`, usually `$TMPDIR` or `/tmp` on Unix). This includes
emailed CSVs. Novi removes the directory entry before writing encrypted
batches. The space stays in use until the file closes, even though no
name is visible. It closes on completion, a failed check, cancellation
or server shutdown.

Allow 1 GiB per concurrent checked download, including serialization
and encryption overhead, plus filesystem overhead. A source allows
downloads and maintenance together up to its statement limit less a
quarter rounded down (reserve at least one place when the limit is two
or more). A limit of 16 can therefore use up to 12 GiB, and a limit of
one up to 1 GiB. Add the allowances for all active sources. There is no
separate total disk quota. Servers share those places for a live source.
For a synced copy allow that space on each server.

Exceeding the byte limit refuses a checked download before the file
starts and asks the person to choose fewer rows or columns. If temporary
storage fills up, Novi asks them to try a smaller download or have an
administrator check temporary storage.

### Engine hosts

Novi starts child processes as its own user, with the Node executable
that runs the server. Allow for these on each server in addition
to the application's own process and memory.

| Work | Processes | Resident memory threshold per process |
| --- | --- | --- |
| SQLite file | Up to “Connections at most” per open pool, 2 by default, at most 16 | 1 GiB |
| DuckDB file or data files | One per open source pool | 1 GiB plus the source's memory setting, 2,048 MiB by default |
| Reading a synced copy | One per open copy pool | 2 GiB |
| Running apart on either of the two above | Up to two extra per data source, including pools finishing work | The same as the ordinary host, 3 GiB each at DuckDB's default or 2 GiB each for a synced copy |
| Writing a synced copy | One, while a pass reads a synced source or an upload | 1 GiB plus 500 MiB for the widest tables |
| Combining a question | One per simultaneous step, 2 by default | 1 GiB plus `NOVI_COMBINE_MEMORY_MB`, 256 MiB by default |
| Creating sample data or checking the combining engine's version | One per operation, only while it runs | 1 GiB |

For one open DuckDB pool at the defaults, the ordinary process and
two running apart have resident thresholds of 9 GiB together.
For a synced copy the three add up to 6 GiB. While another pool
finishes its work, add its ordinary process (3 GiB or 2 GiB at those
settings). Count a connection test separately too, at the settings
being tested. The two extra processes are shared across all pools of
that source on this server. Count them only once. Leave headroom
above these figures for spikes.

Hosts open on demand. Unused pool members exit after 30 seconds, or
earlier where another process is about to start and the container has
less memory free than an eighth of that process's threshold (128 MiB for
SQLite, 384 MiB for DuckDB at its default), or where a report's picture is
about to be drawn, in the server itself, and less than 64 MB is free for the
first or 16 MB for one after it: the longest idle first, and only as many as
that takes. The start or the picture waits until those are gone. Without a
container's limit the machine's free memory counts. Files the system only
keeps cached count as free. A process at work, with a statement or with rows
still to read, is never ended for room, and its end is not waited for: where
that leaves too little, the system decides, as below.
Each has a 512 MiB V8 old-space limit, and where the server has less than
2 GiB of memory (its container's limit, or the machine's) a small young
generation too: 25 to 35 MB less for each at work, for about 5 % more of
its time on answers of 100,000 rows. DuckDB's own memory
limit covers its managed data. The resident threshold makes room for
both and for native allocations, buffers, and threads. A host keeps
only the part of a batch the server has yet to take, including for a
cursor paused after its first rows.

DuckDB hands over up to 2,048 rows at a time, and for a moment a host
holds them twice. An answer of 62 MiB in 2,000 rows takes it from 75 to
230 MB on Linux, and four at once to 650. Soon after the last row is
read it is back to 100, or 140 after those four. What it read of the
file stays in DuckDB's memory, within the source's memory limit, until a
query needs the room or the host exits.

A watchdog checks resident memory every 100 ms and ends a host over
its threshold. Usage can overshoot between checks. Leave headroom for
spikes and use OS or container limits for a hard budget. All processes
in a container share its memory and process limits.

If the machine or container runs out of memory first, Linux ends one of
the engine processes before the server, where Novi may ask it to. The person whose work it was is
told to try again, and the log has a line at `warn` level with
`"cause":"memory"`. The server itself can still be ended where it alone
needs more than there is. Kubernetes ends the whole container instead
where its nodes use version 2 of control groups, unless the kubelet is
set to `singleProcessOOMKill: true`.

An engine failure ends the affected statements. Run the question again
to start another host. If it keeps failing, check available memory and
reduce concurrency or narrow the question. A failed download must be
started again.

A DuckDB source or synced copy normally shares one process. Between
server restarts, one account can end at most one shared process per
source per server in ten minutes. All statements already in that
process can fail together.
Setting their owners apart never stops a statement in another process.
A SQLite statement has a process of its own.

- Everyone with a statement there runs separately for ten minutes.
  An unexpected exit in their own process starts the ten minutes again.
  An account uses only one process on the source at a time, from
  reserving a turn through closing its last cursor and confirming any
  stop. Across settings changes or publication of a copy, work on a
  different generation waits for that account's earlier work to end.
  If ten minutes pass during a long statement apart, the return to
  sharing waits for that statement too. Neither wait takes an extra
  process. Both count against the run's own time.
- A cancellation or time limit still stops the statement. If the
  process does not answer within two seconds, Novi kills it, even
  with other statements inside. While any stop is pending, arrivals
  wait for confirmation or exit. The two seconds per stop plus time
  to confirm exit come out of the run's remaining wait allowance
  (15 seconds in all), outside its query or download time limit.
  Once the allowance runs out the run is refused as busy.
- Signed-in readers whose engine ends see “This data source’s engine
  was restarted. Run the question again.” with advice if it persists.
  Where the system ended it for want of memory they see “The server ran
  out of memory while this ran.” with advice to narrow the question.
  A person who cancelled or ran out of time keeps that outcome.
  Visitors to a public address see only “This question cannot be shown.”
  A download already streaming can break and must be started again.
- An agent and every session of an account count together. Visitors of
  a public link count as that link, separately from its publisher and
  every other link. If two links and their publisher each have a
  statement in a process when it ends, all three are set apart.
- Two links asking the same thing with the same cache lifetime can
  share one execution. Only its starter ran the statement. Anyone
  waiting on it loses the answer if the process ends. Joining alone
  never sets that reader apart.
- Each server remembers its own exits in memory. Across three servers
  the same account could end three shared hosts, one on each server.
  Restarting a server clears its record.
- “Connections at most” applies to each pool, across its ordinary
  process and any running apart. A settings change or a new copy
  opens another pool. While the old one finishes, different people
  can use both pools' connections. The source's statement limit
  covers both together.
- Waiting for a pool turn or for a host of your own can use the
  whole time left for the question or download (5 or 30 minutes by
  default). A reader waiting for a shared engine keeps a personal
  place but gives back the source place, pool turn and room for
  results. An idle host can be replaced at once.
- The 15 seconds for preparation, personal and source places, room
  and a pending stop are one allowance. Waiting for a first grant
  of room or a stop pauses the query or download clock. Waiting to
  grow a result spends time on both clocks.
- A host apart stays with its account for as long as a statement of
  theirs runs in it. Two accounts with a long statement each can keep
  both in use. Anyone else set apart on that source and server then
  waits until one is idle or their own ten minutes end. This wait
  leaves other accounts free to use any spare shared capacity.

A returning reader keeps their original place in the order of arrival. There is no
number of releases after which a reader must go next. If a suitable
host, a pool turn, room and a source place never come free together,
other readers can pass them until their time runs out. If this keeps
happening, check which runs occupy the pool, narrow long questions
or stagger reports. Where the source and server have capacity, raise
“Connections at most” for a full pool, “Queries at once” for a full
source or `NOVI_QUERY_HELD_RESULTS_MB` for a shortage of result memory.

When a data source's host ends without the server ending it, or the
server ends one that stopped answering, the log says so at `warn`: the
data source, the exit code or signal, how many calls failed, how many
people had statements running and whether the host ran apart. The
warning contains no statement or names of people. A `SIGKILL` can come
from the watchdog or the system's memory limit. A `SIGABRT` can come
from the host's own heap limit. The `query_executions` rows of
that moment say who was running what. An unexpected end while writing
a synced copy, creating sample data or combining data sources also
gives a warning naming the work. A failure to start delays retries of
that work alone, from a quarter second up to five seconds.

### Encryption

PostgreSQL, MySQL, MariaDB, ClickHouse, Redshift, InfluxDB, Trino, and SQL Server offer the same choices
(SQL Server all but the last), and a new data source starts at "Encrypted and verified". A data source keeps
the choice it was saved with. Amazon Athena is always reached so, and offers
no other.

| Choice | Means |
| --- | --- |
| Encrypted and verified | The connection is encrypted, and the server's certificate must be valid for the host. The safest. |
| Encrypted, certificate not checked | The connection is encrypted, but anyone in the path could pose as the server. |
| Off (trusted networks only) | Passwords and data cross the network in the clear. Only for a server on a network you trust. |

**CA certificate (PEM)**, with "Encrypted and verified": the certificate
of the authority that signed the server's certificate, in PEM format (it
starts with `-----BEGIN CERTIFICATE-----`). Leave it empty to trust the
usual public authorities. Managed databases that sign with their own
authority, such as Amazon RDS, need theirs here.

When the certificate cannot be verified, testing the connection says
why (an authority Novi does not trust, another host name, expired) and
the two ways on: give the certificate of the authority that signed it,
or choose "Encrypted, certificate not checked". When the server accepts
no encryption at all, the ways on are to turn TLS on at the server, or
to choose "Off".

Databricks and BigQuery offer no choice: they are always encrypted and
verified.

### Stopping queries

A question that is cancelled, or reaches its time limit, ends at once for
the person who asked; Novi then asks the database to stop its statement,
and the question keeps its place among the source's queries until the
database says the statement has ended.

| Engine | How Novi stops a statement |
| --- | --- |
| PostgreSQL, Redshift | The protocol's cancel request, on a short connection of its own. |
| MySQL, MariaDB | `KILL QUERY`, then the process list until the statement has ended, on one connection kept for stopping, besides "Connections at most". Meanwhile what the statement still sends is read and dropped, then its connection is closed: MariaDB 10.6 can stop with signal 11 when a client closes a connection the server is writing a row to. |
| SQL Server | The protocol's attention signal, on the statement's own connection, which the server answers once the statement has ended. Without an answer in 15 seconds the connection is closed. SQL Server has no time limit of its own: a question whose stop was not confirmed, or whose connection was lost, keeps its place until its own time limit has passed. |
| ClickHouse | `KILL QUERY … SYNC`, on one connection kept for stopping, besides "Connections at most". |
| BigQuery | `jobs.cancel` with the job's name, then the job until it says it is done, on connections kept for stopping, besides "Connections at most". Where the answer to the request that started it was lost, BigQuery may start it later all the same: Novi goes on asking to stop it until it is there and done, or until the question's own time limit has passed. |
| Databricks | The API's cancel request, then the statement's state until it has ended, on two connections kept for stopping, besides "Connections at most". One whose ID never reached Novi is looked for in the query history, where the credentials may read it. The API takes no time limit with a statement: one whose stop is not confirmed keeps its place until the question's own time limit has passed. |
| InfluxDB | Its request is closed. InfluxDB cannot say that the statement ended, and has no time limit of its own: the question keeps its place until its own time limit has passed. |
| Snowflake | Its SQL API is asked to cancel the statement, on connections kept for stopping, besides "Connections at most". The stop is confirmed once the API says that this statement was cancelled or has ended. A statement it accepted and does not find may start yet: it is asked again until the statement's time limit. A statement whose request was lost or refused on the way is not sent again once it was stopped, since that could start it: its place is held until its time limit. An answer of a proxy's, a code in it or not, confirms nothing. |
| Trino | `DELETE` of the statement's next page, then its pages until one says it ended, on two connections kept for stopping, besides "Connections at most". That Trino no longer knows the page (404, 410) does not say so: the question then keeps its place until the statement's own time limit has passed. |
| Amazon Athena | `StopQueryExecution`, then how the query is doing until Athena says it ended, on connections kept for starting and stopping. Where it does not say so, the question keeps its place until its own time limit has passed. |
| SQLite | Ends the host running that one statement and waits for it to exit. |
| DuckDB | Interrupts the connection. If the stop is still unconfirmed after two seconds, ends the host and every statement in it. |

A stop the database does not confirm within 5 seconds (10 for Trino and
Amazon Athena) is logged as "A
stopped statement was not confirmed to have ended in its data source.",
with the run, the data source, why, and how many such stops there have
been. The question then keeps its place until the statement's own time
limit has passed, which Novi sets a little above the question's.

When a Novi server dies, its SQLite and DuckDB hosts exit. Other
engines may keep running statements.
PostgreSQL 14 and later (on Linux, macOS, the BSDs, and illumos) end
them within a second or two: each run asks its statement to check every
second that its client is still connected (`client_connection_check_interval`).
On other engines, and older PostgreSQL, a dead server's statements run to
their own time limit; on SQL Server, which has none, until it finds the
connection gone; on Databricks, which takes none with a statement, to
the warehouse's ([Databricks](#databricks)).

### Type changes and indexes for links

Pause questions and scheduled runs that use a column before changing
its type or collation at the source. Have an administrator sync the data
model, check the links and run the questions again before relying on
their answers. **Refresh** alone uses the types from the last sync.
A changed type can make a lookup miss, fail or return another row.
After a change to a folding collation, a question can attribute a
combined count to one label until the next sync. SQLite refuses a fresh
match that depends on the grouped column's order when the file's schema
version changes, even for an unrelated change. Replacing the file can
leave that version unchanged.

For an indexed lookup by text, index the target column in the order
used for matching.

| Engine | Index |
| --- | --- |
| PostgreSQL | A B-tree under the database default. For a column with another collation, index `(code COLLATE "default")`. |
| DuckDB | An ordinary index on the VARCHAR key with binary ordering. |
| MariaDB and MySQL | Index the VARCHAR key. Give both columns the same utf8mb4 character set and collation. With different orders, conversion can require a scan. |
| SQL Server | An ordinary index on the text key serves the lookup where both columns have the same collation. With two collations every row is compared. |
| SQLite | A BINARY index, for example `CREATE INDEX accounts_code ON accounts(code COLLATE BINARY)`. |
| ClickHouse, InfluxDB, Trino, and Amazon Athena | These joins have no equivalent single-row B-tree lookup. Limit the input where possible. |
| Redshift | Text links are unavailable. Use an exact whole-number key. |
| BigQuery | There are no indexes for this. Cluster the target table by the key, so that a lookup reads, and is billed for, less of it. |
| Snowflake | Standard tables have no indexes. Cluster a large table by the key, or limit the input. |
| Databricks | It keeps no index: a lookup reads the files whose ranges may hold the key. Cluster the target table by it. |

### SQLite

| Setting | Default | Means |
| --- | --- | --- |
| File on the server that runs Novi | | The full path of the file on Novi's server, such as `/data/files/shop.db`. It must be in a folder [the operator allows](#what-data-sources-may-reach), which the form lists under it; a file on someone's own computer must be copied there, or mounted into Novi's container. |
| Connections at most (advanced) | 2 | How many queries may read the file at the same time on each server. Each uses a process of its own. |

Novi opens the file read-only, with extensions off. Text in a query
result keeps embedded NUL characters. Tables show them as ␀ and escape
a literal ␀ or ␛ with ␛. The driver prepares the original statement for
its column descriptions and runs one streaming projection. It checks
each value's storage type and quotes and decodes text as JSON strings
so the SQLite client can read past a NUL.

A key comparison uses BINARY even on numeric columns, which can hold
text. A NOCASE or RTRIM index cannot serve that comparison. Integer and
real values match only when numerically equal. Text and numbers are
distinct.

SQLite keeps a value of another kind than its column's declared type, such
as text or a fraction in an `INTEGER` column. In a SQL question, and in a
question built on one, such a value in a number's column refuses the run,
because the rows, a file and SQLite's own sums can each read it
differently, and the SQL can convert it. In a question on tables and views
alone, and for a flag, a date or a time anywhere, a value that cannot be
read as its column's type is shown as missing, and the result says so.

A blank cell in a table's column of numbers is no such value: it is
missing. It counts in no average, sum, count or largest value, passes no
comparison, and sorts last. A column of the table's primary key is read as
it is stored.

Numbers are read value by value for this, so a grouping or a sort by a
column of numbers, or its largest value, reads every row where an index
could have answered. A comparison with a constant on an indexed column
still uses the index.

A type name that says nothing of its values, such as `STRING`, `UUID` or
`EURO`, is no declaration. A sync types such a column of a table or a view
by what its first 10,000 rows hold:

| The rows hold | The column is |
| --- | --- |
| Any text that is not blank | Text |
| Numbers, blank cells | A number |
| Nothing but binary values | Binary |
| Nothing | What the last sync made of it; a number at first |

- A column's kind is read from every row's values, those a row policy
  hides from someone included.
- A table's rows are read in the order SQLite keeps them, so an index
  changes nothing. A view is read as it gives its rows.
- Each table is read by one statement for every 50 such columns, one after
  another, within 30 seconds in all. They are upkeep: they take one of the
  data source's statements, never the last. A source limited to one
  statement at a time is not read.
- A sync that stops while it reads a table has not recorded it. Taken up
  again, it reads that table from the start, and goes on after it.
- A column that cannot be read keeps the type it had, or its
  declaration's, and the sync's status names the table.
- Text that comes only after those rows is shown as missing, and the result
  says that some values could not be read.
- When a column turns from a number to text, a question or a filter that
  reads it as a number is refused, and says what the column holds now and
  what to do. A row policy that does refuses every read of the table by the
  people it limits.

### DuckDB

A DuckDB database file, data files, or both. Novi opens everything
read-only, and queries cannot read any other file.

| Setting | Default | Means |
| --- | --- | --- |
| File on the server that runs Novi | | The full path of a DuckDB file on Novi's server, such as `/data/files/analytics.duckdb`. Leave it empty to query only data files. |
| Data files on the server that runs Novi | | CSV, Parquet, or JSON files to query as tables, one full path per line. Each becomes a table named after its file: `/data/files/sales.csv` becomes `sales`. |
| Connections at most (advanced) | 2 | How many queries may run at the same time on each server. |
| Memory limit (MB) (advanced) | 2048 | DuckDB's memory limit for all queries together in each [engine host](#engine-hosts). A query that needs more fails instead of slowing the server. |
| Use disk when memory runs out (advanced) | Off | Lets a query that needs more memory than the limit (a top 10 by a column with many values, an exact distinct count over a very large table) finish by writing its work to a folder Novi makes for this source in its data directory. The source's data is then on the server's disk while the query runs. Each host empties its own folder when it opens and closes. |
| Disk at most (GB) (advanced) | 10 | With the disk on, the most disk queries may use together in each host. A query that needs more fails. |

Files must be in a folder [the operator allows](#what-data-sources-may-reach).

### PostgreSQL

| Setting | Default | Means |
| --- | --- | --- |
| Host | | The server's name or address, as Novi's server reaches it. |
| Port | 5432 | |
| Database name | | |
| User name, Password | | An account that can only read (below). |
| Encryption (TLS) | Encrypted and verified | [Encryption](#encryption). |
| CA certificate (PEM) (advanced) | | [Encryption](#encryption). |
| Schemas (advanced) | All | Choose from the schemas the account can use, or type an exact name. |
| Connections at most (advanced) | 5 | How many connections Novi may open to the database at once. |

Novi never writes, and runs each statement in a read-only transaction
that it rolls back; an account that cannot write makes sure. For the
`public` schema of a database named `analytics`:

```sql
CREATE ROLE novi_reader LOGIN PASSWORD 'a long random password';
GRANT CONNECT ON DATABASE analytics TO novi_reader;
GRANT USAGE ON SCHEMA public TO novi_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO novi_reader;
-- Tables the role running this creates later:
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO novi_reader;
```

**Running Novi's tests against a server.** The `server`, `sql`, and
`connectors` suites start a PostgreSQL 16 or 17 server of their own
(`scripts/postgres-test-server.mjs`, their global setup): a scratch
cluster made with `initdb` in a new folder under the checkout's `tmp/`,
listening on a free port of the loopback address, stopped by its process
id and deleted when the suite ends, also when the suite is killed. Each
run has its own folder and port, so suites and checkouts running at once
never share one. The programs are looked for at `NOVI_TEST_POSTGRES` (an
installation or its `bin` folder), then in Homebrew's `postgresql@17` and
`postgresql@16`, Debian's and Ubuntu's `/usr/lib/postgresql/<version>/bin`,
and the path:

```sh
brew install postgresql@17      # macOS; nothing needs to run as a service
apt install postgresql          # Debian, Ubuntu
```

`NOVI_TEST_POSTGRES_URL` (an administrator's `postgres://` address) makes
the suites use that server instead, creating and dropping databases of
their own on it. Without either, the PostgreSQL server cases are skipped
and say so; tests whose faults show on either database run on the embedded
one instead. `node scripts/postgres-test-server.mjs` starts one by hand and
prints its address, until Ctrl-C.

| Suite | Runs on the server | Time it adds here |
| --- | --- | --- |
| `server` | The tests of several servers, each on a database of its own; upgrading an older release's database (`migrations.test.ts`); the multi-connection cases only a server shows (`shared-postgres.test.ts`); a backup and its restores (`backup-postgres.test.ts`) | About 30 seconds |
| `server`, project `engines` | A question over PostgreSQL and ClickHouse, and over PostgreSQL and MariaDB, answered combined and as one source answers it, value for value (`combined-engines.test.ts`); it starts ClickHouse and MariaDB as their own tests do, only when it runs, and skips a pair whose server is not here | About 25 seconds, starting both |
| `sql` | Every engine case of PostgreSQL, a second time, on a database of PostgreSQL 17's built-in `C.UTF-8` | None measurable |
| `connectors` | The driver conformance suite and the driver's specifics (TLS, stopping a statement, the pool) | About 2 seconds |

### MySQL and MariaDB

Two engines: choose MySQL for a MySQL server, MariaDB for a MariaDB
server. Testing the connection with the other one says which to choose:
Novi asks the server things only one product answers, so a proxy that
hides the version, or a MariaDB whose version does not say so, is still
told apart. A server that answers as neither (a fork, an older MySQL) is
refused, with the version it reported. The form is PostgreSQL's, with
port 3306.

| | MySQL | MariaDB |
| --- | --- | --- |
| Versions | 8.0.28 or later, on a 64-bit server | 10.6 or later |
| Status | Tested against MySQL 8.0.28 and 8.4 | Tested against MariaDB 10.6 |
| Times converted to a report's zone | 1970-01-01 to 3001-01-18 (UTC) | 1970-01-01 to 2038-01-19 (UTC) on 10.6; later releases may cover more |
| Exact numbers in a question | Up to 30 digits after the point | Up to 38 digits after the point |
| Case of letters | Unicode 9.0's tables: a letter given a case later keeps its own (`upper('ა')` is `ა`), unlike other engines | Unicode 5.2's tables: likewise, so `contains('Ɦ', 'ɦ')` ignoring case is false |

**An account that can only read.** It needs nothing more to
[stop its own statements](#stopping-queries):

```sql
CREATE USER 'novi_reader'@'%' IDENTIFIED BY 'a long random password';
GRANT SELECT ON analytics.* TO 'novi_reader'@'%';
```

**Time zone tables.** Novi needs the server's named time zones; testing
the connection says so when they are not loaded. An administrator loads
them once, then restarts the server:

```sh
mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql -u root -p mysql        # MySQL
mariadb-tzinfo-to-sql /usr/share/zoneinfo | mariadb -u root -p mysql    # MariaDB
```

**Encryption.** [The usual choices](#encryption). "Encrypted and
verified" needs the server's host name as its certificate names it: an IP
address is refused, since the client library cannot check a certificate
against one.

MySQL creates accounts that sign in with `caching_sha2_password`, whose
password is sent over an encrypted connection only. With **Encryption
(TLS)** off, testing the connection says to choose an encryption:
"Encrypted, certificate not checked" works at once with a MySQL that made
a certificate for itself when it was first started, as it does unless told
otherwise. A server that offers no encryption connects such an account
only once an administrator turns TLS on there. An account the
server still remembers from an encrypted sign-in may connect without one,
until the server restarts. Novi never asks the server for the key that
would let the password be sent without encryption: anyone on the way could
answer with a key of their own, and read it.

**What Novi reads differently from the server.**

- `TIMESTAMP` is an instant; `DATETIME` is a wall-clock time, read in the
  data source's zone for times stored without one.
- The server converts times to a named zone only within the range above.
  Outside it, a time shown in a report's zone (grouped by day, or shown
  as a wall-clock time) is missing, and charts count it as missing; a
  report in UTC needs no conversion. A time inside the range is read
  however near its end it is.
- A date that names no day is missing: the zero date (`0000-00-00`), a
  zero month or day (`2024-00-10`), a day the month does not have
  (`2024-02-31`, which `ALLOW_INVALID_DATES` stores), and year 0. It is
  missing wherever a question reads it: shown, counted, filtered,
  grouped, and found by "is missing". Text is never read as a date,
  whatever it holds.
- Text is compared, grouped, and sorted by its characters, with trailing
  spaces, whatever the column's collation; `ENUM` and `SET` values sort as
  text. A filter for one value still uses the column's index.
- `TINYINT(1)` and `BIT(1)` are true or false, and any number but 0 is
  true: a column holding -1, 1, and 2 is one group of true, and a filter
  for true finds all three. An unsigned `TINYINT(1)` is true or
  false on MariaDB, and on MySQL where it is `ZEROFILL`; another is a whole
  number there, since MySQL's catalog does not keep its one digit.
- A product, sum, or total of decimals whose declared digits are more
  than the server computes exactly (a `DECIMAL(38, 10)` squared, a total
  of a `DECIMAL(65, 30)`) is refused, whatever its values: the server
  would drop digits without saying so. A hand-written question's decimal
  column the server reports no digits for is not computed with.
- Median and percentiles are not offered: neither server has them as an
  aggregate.
- Row counts are not shown in the data model: reading them makes the
  server open every table.

**Running Novi's tests against a server.** MariaDB's tests start a server
of their own from an unpacked installation, in `tmp/engines/mariadb` of
the main checkout or at the path in `NOVI_TEST_MARIADB`: a binary tarball
from <https://mariadb.org/download/>, or on macOS a Homebrew bottle,
unpacked and pointed at Homebrew's libraries without installing it:

```sh
brew fetch --force-bottle mariadb@10.6        # into Homebrew's cache; installs nothing
mkdir -p tmp/engines/mariadb
tar -xzf "$(brew --cache --force-bottle mariadb@10.6)" -C tmp/engines/mariadb --strip-components 2
cd tmp/engines/mariadb
for f in bin/* lib/*.dylib lib/plugin/*.so; do
  file "$f" | grep -q Mach-O || continue
  otool -L "$f" | awk '/@@HOMEBREW_PREFIX@@/ { print $1 }' | while read -r old; do
    install_name_tool -change "$old" "${old/@@HOMEBREW_PREFIX@@/$(brew --prefix)}" "$f"
  done
  codesign --force -s - "$f"
done
```

MySQL's tests run against a server named by `NOVI_TEST_MYSQL_URL`
(`mysql://user:password@host:3306`), an account that may create
databases and users. Without either, their tests are skipped and say so.

The `sql` and `connectors` suites run on MySQL 8.0.28 and 8.4.13 at every
push, on servers GitHub starts. What they do not hold, asked of both
servers by hand:

| Asked | Answered |
| --- | --- |
| Which instants does `CONVERT_TZ` convert with a named zone? | 1970-01-01 00:00:01 to 3001-01-18 23:59:59.999999 (UTC). `UNIX_TIMESTAMP` and `FROM_UNIXTIME` take the same, and it gives any other back unchanged |
| Does a filter for true read a `TINYINT(1)`'s or a `BIT(1)`'s index? | Yes, two ranges of it |
| Does a `LIMIT` keep a moved time's steps apart? | Yes: `EXPLAIN` shows a derived table for each |
| Is an older MySQL refused? | 8.0.27 is, saying that it does not convert times past 2038 |
| Are tables read under `lower_case_table_names = 1`? | Yes, by the names in lower case the server gives (8.4.13) |
| What does a time moved in a named zone cost, against the same moves with no zone? (100,000 rows, moved once, five, and ten times) | An instant 12, 52, and 101 times on 8.0, and 17, 74, and 156 on 8.4; a wall-clock time 29, 70, and 119, and 46, 106, and 176. 8.4 takes less time for both, and the plain moves half of 8.0's |

Not tried: `lower_case_table_names = 2`, which a server takes only on a
file system that sets case aside (macOS, Windows), a 32-bit server, and
"Encrypted and verified" with a certificate an authority signed.

### SQL Server and Azure SQL Database

SQL Server 2017, 2019, 2022, and 2025, Azure SQL Database, and Azure SQL
Managed Instance connect the same way, over TDS, SQL Server's own
protocol. Novi is tested on SQL Server on Linux; Azure's two and SQL
Server on Windows have not been tried yet. The database must run at
compatibility level 110 or higher. Azure Synapse Analytics and Microsoft
Fabric's warehouses speak the protocol with another SQL, and testing the
connection refuses them.

| Setting | Default | Means |
| --- | --- | --- |
| Host | | The server's name or address, as Novi's server reaches it: `sql.example.com`, `myserver.database.windows.net`, or an availability group's listener. The host alone: no port, and no instance name (below). |
| Port | 1433 | |
| Database name | | Each data source reads one database. |
| User name, Password | | A SQL Server sign-in that can only read (below). Windows and Microsoft Entra sign-ins are not supported yet. |
| Encryption (TLS) | Encrypted and verified | [Encryption](#encryption), without the choice "Off": every SQL Server can encrypt. One that was given no certificate makes its own, which nothing can verify: give it one, or choose "Encrypted, certificate not checked", and anyone in the path could pose as the server. |
| CA certificate (PEM) (advanced) | | [Encryption](#encryption). Azure's certificates need none. |
| Hosts this server may send the connection on to (advanced) | None | One a line, without a port, written as in [`NOVI_ALLOWED_HOSTS`](#what-data-sources-may-reach). Only for a server that answers a sign-in with a host of another domain than its own (below). |
| Connections at most (advanced) | 5 | How many statements each Novi server runs on it at once. |

- A named instance (`sql.example.com\SALES`) listens on a port of its
  own, which SQL Server's configuration manager shows. Enter that port.
  Novi does not ask the server's browser service for it.
- TLS is version 1.2. A server set to accept strict encryption only
  (TDS 8.0, "Force Strict Encryption") refuses Novi.

**An account that can only read.** For the tables of the schema `sales`,
in the database `analytics`. On SQL Server and Azure SQL Managed Instance
the password belongs to a login of the server:

```sql
USE master;
CREATE LOGIN novi_reader WITH PASSWORD = 'A long random passw0rd';
USE analytics;
CREATE USER novi_reader FOR LOGIN novi_reader;
GRANT SELECT ON SCHEMA::sales TO novi_reader;
```

On Azure SQL Database, connected to the database itself as an
administrator, it belongs to a user of the database:

```sql
CREATE USER novi_reader WITH PASSWORD = 'A long random passw0rd';
GRANT SELECT ON SCHEMA::sales TO novi_reader;
```

- Repeat the last line for each schema to read, or grant every table of
  the database with `ALTER ROLE db_datareader ADD MEMBER novi_reader;`.
- Grant nothing else. SQL Server has no session or transaction that only
  reads, so the account's rights are the firm limit on what a question
  can do. Beside it, Novi refuses a hand-written statement that holds
  anything but a `SELECT`, and rolls back every statement it runs.
- Novi lists the tables and views the account may read. A synonym, and a
  table of another database, are not listed; a view over one is.
- A hand-written question reads whatever the account may read, tables of
  another database (`archive.dbo.orders`) and of a linked server
  (`server.archive.dbo.orders`) too: the account's rights are the limit
  there as well. Give Novi a login of its own, with a user in this database
  alone, and map it to no login of a linked server whose data it should not
  show. An administrator reads what a login is mapped to in
  `sys.linked_logins`.
- A column encrypted with Always Encrypted is shown as binary: Novi holds
  no keys.

**Reaching the server.** Novi's server must reach the host and port.
Where the operator limits hosts, add the host to `NOVI_ALLOWED_HOSTS`
([What data sources may reach](#what-data-sources-may-reach)).

- Azure SQL Database refuses every address its firewall does not name:
  add that of Novi's server to the server's firewall rules, or connect
  through a private endpoint.
- **Where the password may go.** A server can answer a sign-in with
  another host to sign in at: an availability group's listener names a
  replica, and Azure SQL Database the machine that holds the database.
  Novi gives the name and password to the source's own host on any port,
  to a host under the same parent domain (`sql.example.com` may send it on
  to `replica.example.com`), and to a host named under "Hosts this server
  may send the connection on to". It refuses any other, and a second
  sending-on, and names the host it was sent to. The operator's rules for
  hosts hold for that host too, and with "Encrypted and verified" its
  certificate must be for its own name.
- A parent domain has two labels at least: a source at `example.com` is
  sent on only to itself or to a host named in the setting, never to
  another under `com`. Novi keeps no list of the endings names are sold
  under, so a source at `example.co.uk` may be sent on to any host under
  `co.uk`: give the server a name under a domain of your own.
- In the setting, name the one host (`replica.example.net`) where its name
  stays the same. A domain (`.example.net`, the domain and every host under
  it) trusts them all with the password: name one only where the server
  chooses among hosts, or their names change. An address or a network
  (`10.0.0.0/8`) holds for a host the server gives by its address.
- Azure sends Novi on where the server's connection policy is "Redirect",
  and with the policy "Default" when Novi's server runs in Azure. The
  machine of an Azure SQL Database is under `.database.windows.net`, as
  its server is, so the source needs no more than its own host. Where the
  operator limits hosts, allow `.database.windows.net` rather than the one
  host.
- A Managed Instance is under a domain of its own
  (`….<zone>.database.windows.net`). Whether Azure sends a client on from
  there to a machine elsewhere under `.database.windows.net` is
  unconfirmed. If it does, Novi refuses and names the machine; the setting
  then needs the domain `.database.windows.net`, since machines change,
  and that trusts every server in it.
- The ports to open from Novi's server to Azure:

  | Connection | Policy | Ports |
  | --- | --- | --- |
  | Public or service endpoint | Proxy | 1433 |
  | Public or service endpoint | Redirect | 1433, and 11000 to 11999 to every Azure SQL address of the region (the service tag `Sql.<region>`) |
  | Private endpoint | Proxy, which "Default" is there | 1433 |
  | Private endpoint | Redirect | 1433 to 65535, to the endpoint |

- Novi says that it only reads (`ApplicationIntent=ReadOnly`). Where the
  database has replicas for reading (an availability group's read-only
  routing, or read scale-out, which Azure turns on for new Premium,
  Business Critical, and Hyperscale databases), questions run there: they
  leave the primary alone, and may be some seconds behind it.
- An Azure SQL database that pauses itself refuses the first connection
  while it starts. Testing the connection, and a question, say to try
  again in a minute. They say the same where a server has no worker or
  session free for one more statement.
- Signing in ends after 15 seconds, a sending-on included.

**Times.**

| Type | Holds |
| --- | --- |
| `datetimeoffset` | An instant. |
| `datetime2`, `datetime`, `smalldatetime` | A wall-clock time, read in the data source's zone. Where the columns hold UTC, as `SYSUTCDATETIME()` gives, set the data source's zone to UTC, or mark the field as an instant in the data model. |
| `date` | A day. |

- `datetime` holds three-hundredths of a second (.000, .003, .007): a time
  is shown to its nearest millisecond, and a filter for it finds it.
- Zones follow the zone database of the Node that runs Novi, not
  Windows'.
- A row with no end, marked `9999-12-31` or as a temporal table's current
  rows are (`9999-12-31 23:59:59.9999999`), is grouped under December
  9999 in every zone. In a zone ahead of UTC that last moment is already
  in year 10000, which SQL Server cannot hold: it is read as on UTC.
- A time a question moves past year 9999, or before year 1, is missing.

**Text.**

- Text is compared, grouped, and sorted by its characters, with case and
  accents, whatever the column's collation. Trailing blanks do not count:
  `a` and `a ` are one group, shown without them, and a filter for either
  finds both. A join tells them apart: one on the name of such a group
  finds the rows without blanks at the end.
- The letters of a few scripts past U+FFFF (Deseret, Osage, Adlam) keep
  their case in `lower` and `upper`, and a search that ignores case tells
  their capitals apart.
- A filter for one value still uses the column's index. In a hand-written
  question the database's own collation decides, as it does elsewhere;
  most ignore case.
- "Contains", "starts with", and "ends with" look for at most 3,998
  characters, each `%`, `_`, `[`, and `!` counted twice. Longer text is
  refused before it is sent.
- `xml` is read, filtered, and grouped as its text.

**What Novi reads differently from the server.**

- Quotients and averages of whole numbers are not cut to whole numbers.
- A product or a sum of decimals that SQL Server would round to fit 38
  digits is refused, saying so.
- `float` and `real` are rounded, and written as text, by their 15
  significant digits. As text, one below 0.0001 or from 10^15 on is in the
  server's own scientific notation, of 16.
- An `sql_variant` is shown as text, each value as a column of its own type
  shows it.
- `geography`, `geometry`, `hierarchyid`, `varbinary`, and types made from
  an assembly are shown as binary, by their size.
- Variance, standard deviation, median, percentile, and the approximate
  distinct count are not offered.

A hand-written question is one `SELECT`, which may start with `WITH`.
Refused: any word that starts a statement which writes or changes the
session, `SELECT … INTO`, and the hints that lock rows against others
(`UPDLOCK`, `XLOCK`, `TABLOCKX`). Also what reads through text of its own,
which Novi can neither check nor undo: `OPENQUERY` and `OPENDATASOURCE`,
which reach another server so, and `OPENROWSET`, which reads a file or
another server.
A column with one of those words for a name is written in brackets
(`[close]`). Where another question is built on it, each of its columns
needs a name of its own.

**What a question costs, and how to bound it.** Neither SQL Server nor
Azure SQL Database bills by the data a statement reads; an Azure SQL
database that is serverless bills by the second it computes, so a
dashboard that refreshes by itself keeps it from pausing.

- Reading what tables there are is a query too. Testing the connection,
  and each reading of its tables, wakes a serverless database, which is
  billed until it has been idle for its auto-pause delay (an hour, unless
  set).
- The server has no time limit for a statement. Novi stops one at the
  question's own limit.
- On SQL Server and Managed Instance, an administrator can give Novi's
  login a workload group of the resource governor, with
  `REQUEST_MAX_CPU_TIME_SEC` and a share of memory. SQL Server stops a
  statement past that time only under trace flag 2422; Managed Instance
  always does.
- By default a SQL Server makes readers wait for writers, and writers for
  readers. A question waits for changed rows as long as it may run, then
  says so; meanwhile it holds shared locks on what it is reading. Where
  that disturbs an application, turn on row versions for the database, as
  Azure SQL Database has by default:
  `ALTER DATABASE analytics SET READ_COMMITTED_SNAPSHOT ON;`.
- Where statements wait for each other, SQL Server ends one of them.
  Novi's ask to be the one (`DEADLOCK_PRIORITY LOW`). That spares a
  statement of a higher priority, as an application's are unless it asks
  for less; among equals the server ends the one that is cheapest to undo.
  A person is told to run the question again. A sync asks up to three
  times for what it reads of the tables before its pass ends with that.

**Finding Novi's statements.** Every connection is named `Novi`, and each
question's statement carries the question's run in its context:

```sql
SELECT r.session_id, r.status, r.start_time,
       CONVERT(varchar(128), r.context_info) AS run
FROM sys.dm_exec_requests AS r
JOIN sys.dm_exec_sessions AS s ON s.session_id = r.session_id
WHERE s.program_name = N'Novi';
```

A stop is sent on the statement's own connection
([Stopping queries](#stopping-queries)), so the account needs no right to
stop others.

**Checking Novi against a server.** With a user that may create schemas,
tables, logins, and users in a database made for the purpose (not
`novi_reader`). The server's certificate is checked, unless the address
ends in exactly `?trust=1`:

```sh
export NOVI_TEST_SQLSERVER_URL='mssql://novi_test:Passw0rd@sql.example.com:1433/novi_test'
pnpm --filter @novi/sql exec vitest run test/sqlserver.test.ts        # the dialect's own cases
pnpm --filter @novi/sql test                                          # the compiler's suites
pnpm --filter @novi/connectors exec vitest run test/conformance test/sqlserver
pnpm --filter @novi/server exec vitest run test/sqlserver.live.test.ts  # questions, through the driver
```

A name or a password with a character a URL reads (`@`, `/`, `#`) is
percent-encoded. The compiler's suites work in a schema named
`novi_test_<process id>`, and the conformance suite in
`novi_conformance_<random>`, read by a login and a user
`novi_reader_<random>` with a random password. Each thing made is removed
at the end, also where the run failed, and one that could not be is named
in the output: remove it by hand. A run that is killed removes nothing.
The questions' suite makes nothing. Run it on SQL Server first: Azure SQL
Database lets nobody see another connection's statements, so the cases
that watch a statement stop cannot observe it there.

Without the address, the compiler's suites run on PostgreSQL with
stand-ins for T-SQL's functions, and the driver's on a server of the
tests' own that speaks the protocol. Only a run on a server shows what the
server itself does. On SQL Server 2017 and 2025, on Linux:

| Question | Answer |
| --- | --- |
| Is a value a `CROSS APPLY` names computed once? | No: the planner copies it into each place that reads it, and fails (error 8632) or does not end in time where copies are made of copies. A `TOP`, an `OFFSET 0 ROWS`, or a `DISTINCT` around it changes nothing; an aggregate over the one row that has it does, so Novi names by one what it repeats to move or read a time (`Dialect.heldValue`), and a time may be moved many times: 100 in one formula are answered, and 40 in custom columns |
| How deep may custom columns be built on each other? | A chain of 100 sums is answered where each is read once, and one of 150 is past what the server nests (error 191), which it says in Novi's words. Where each is read twice, the planner copies it into both, and Novi refuses the chain before it is sent once the copies pass 1,000,000 characters: past 12 or 13 steps, which the server still plans in 0.1 s |
| What does a list of choices cost? | `IN` computes what it looks for once for each choice, where that is computed: over 100,000 rows, a rounded number among 100 takes 4 to 7 s. Novi does not count those copies; a chain of 8 custom columns, each a choice by such a list of five, is past what the server plans |
| What does a time read in a zone cost? | Over a million rows on a virtual machine of GitHub's: a count by day takes 0.2 to 0.7 s in UTC and 0.5 to 0.9 s in New York; the latest time moved once there, 0.6 to 1 s, and ten times, 6 to 8 s. Over 100,000 rows, one, two, and ten moves take 0.2, 0.2, and 0.6 to 0.8 s, of a table's column, a view's, and a SQL question's alike |
| Does a filter on a stored column seek its index? | Yes: a range of `datetime`, `smalldatetime`, `datetime2`, `datetimeoffset`, `date`, or a count of seconds, one of `money`, `smallmoney`, `decimal`, or `float`, and a value of `char`, `varchar`, `nvarchar`, or `uniqueidentifier`, under each collation tried. `sqlserver.test.ts` holds it |
| Is a result sent as it was described? | Yes, for every statement of the compiler's suites: the same names, order, and types |
| Has each text compared one collation? | Yes: no statement of the suites is refused for its collations |
| Are totals and products right at the ends of the decimal types? | Yes, or refused, for `decimal(38,10)`, `money`, and the whole numbers |
| How are doubles rounded and written? | As this section says, halves away from zero, over 2,000 doubles. Text of a whole number of 17 digits and more may be read as the double beside its own. A double nearer zero than 2.23E-308 is 0 where it is sent, and may come to 0 where a group's summaries are divided or multiplied (`MAX(id) / MAX(x)`, where `x` is 1e308). One the server computes for a row (`1 / 1e308`) is itself, and so is one it stored (`SELECT … INTO`) |
| How long a text does it read as a number? | `TRY_CAST` fails for one of over 8,000 bytes, where it gives none for any other that is no number. `to-number` gives none for both |
| How does it read characters past U+FFFF? | `LIKE` under the binary collation finds them. `TRANSLATE` replaces their halves, which others share, so Novi's tables of letters leave them out |
| Does a stop end the statement? | Yes, and the server confirms it, while it computes, sorts, waits for a lock, and sends rows. The statement of a Novi that was killed ends by itself, within seconds (`sqlserver.live.test.ts` of `@novi/connectors`) |

What still needs one to show:

- the same on Windows;
- signing in to a contained user, to a listener that routes readers to a
  replica, and to Azure through a redirect;
- the errors of a paused, moving, or throttled Azure SQL database.

### ClickHouse

ClickHouse 24.3 or later, over its HTTP interface: port 8443 with TLS,
8123 without. Novi does not use the native protocol (9000, 9440).

| Setting | Default | Means |
| --- | --- | --- |
| Host | | The server's name or address, as Novi's server reaches it. |
| HTTP port | 8443 | 8123 for a server without TLS. |
| Database | `default` | The database a native question's table names refer to. Novi lists every database the user can read. |
| User name, Password | | A user that can only read (below). |
| Encryption (TLS) | Encrypted and verified | [Encryption](#encryption). |
| CA certificate (PEM) (advanced) | | [Encryption](#encryption). |
| Settings for every query (advanced) | | ClickHouse settings for each of this source's statements, `name = value`, one per line: `max_threads = 8`. Settings Novi sets itself are refused. |
| Connections at most (advanced) | 5 | How many statements Novi may run on the server at once. |

**A user that can only read.** For a database named `analytics`:

```sql
CREATE USER novi_reader IDENTIFIED BY 'a long random password' SETTINGS readonly = 2;
GRANT SELECT ON analytics.* TO novi_reader;
```

- `readonly = 2` lets the user read and choose settings for its own
  statements, and refuses everything else whatever it is granted. Novi
  sends `readonly = 2` with every statement too.
- A user with `readonly = 1` cannot be used: it may not change settings,
  and Novi sends the settings its answers depend on. Testing the
  connection says so.
- Grant nothing else, except the optional query log below. Without
  grants on sources (`READ ON URL`, `READ ON FILE`, `READ ON REMOTE`, and
  the like), a native question cannot reach other servers or the server's
  files through table functions.

**Settings the user's profile must allow.** Novi sends these with every
statement. A profile constraint that forbids one, or a `min` or `max` that
excludes Novi's value, makes every question fail with a message naming
the setting.

| Settings | Why |
| --- | --- |
| `join_use_nulls`, `join_default_strictness`, `any_join_distinct_right_table_keys`, `transform_null_in`, `aggregate_functions_null_for_empty`, `empty_result_for_aggregation_by_empty_set`, `enable_analyzer`, `enable_positional_arguments`, `prefer_column_name_to_alias`, `session_timezone`, `limit`, `offset`, `extremes`, `skip_unavailable_shards` | So that answers mean what they mean on other engines. |
| `read_overflow_mode`, `timeout_overflow_mode`, `group_by_overflow_mode`, `sort_overflow_mode`, `set_overflow_mode`, `join_overflow_mode`, `distinct_overflow_mode`, `transfer_overflow_mode` | Set to `throw`: a statement past a limit fails instead of answering with part of the data. |
| `readonly`, `max_execution_time`, `max_result_rows`, `max_result_bytes`, `result_overflow_mode` | Each run's limits. Novi's replace the profile's for its statements. |
| `max_bytes_to_read` | Sent only when Novi limits what a run reads; otherwise the profile's own limit stands. |
| `default_format`, `output_format_json_*`, `output_format_decimal_trailing_zeros`, `date_time_output_format`, `http_write_exception_in_output_format`, `cancel_http_readonly_queries_on_client_close`, `wait_end_of_query`, `send_progress_in_http_headers`, `max_query_size` | How answers, progress, and errors reach Novi. |

**Times.** `DateTime` and `DateTime64` columns hold instants; their zone
only changes how they read. ClickHouse has no type for a local date and
time (a wall clock with no zone): to keep one, store it in
`DateTime('UTC')` or `DateTime64(3, 'UTC')` and mark the field as a local
date and time in the data model. Novi then reads it as its wall clock in
UTC.

**Finding Novi's statements.** Each runs with a query id that begins
`novi-run-<run id>-`, followed by a part of the statement's own (a run
may send its statement again, and ClickHouse runs one statement per id),
so `system.processes` and `system.query_log` show which question it was:
`WHERE startsWith(query_id, 'novi-run-<run id>')`. Cancelling a question kills its statement
(`KILL QUERY`), which a user may do to its own; see
[Stopping queries](#stopping-queries).

**What a stopped or failed statement read.** Novi records what each
question read. For a statement whose rows did not reach their end, the
totals are in the query log, which the user may read only if granted.
Grant it the log of its own statements only:

```sql
GRANT SELECT ON system.query_log TO novi_reader;
CREATE ROW POLICY novi_reader_own ON system.query_log
  FOR SELECT USING user = currentUser() TO novi_reader;
```

Anyone who may write SQL on this source in Novi can then read the text of
Novi's statements on it. Without the grant, Novi records what such a
statement had read when it ended, marked as not its totals.

### Amazon Redshift

Experimental: this connection has not yet been tested against a cluster.
Provisioned clusters and serverless workgroups connect the same way, over
Redshift's PostgreSQL protocol.

| Setting | Default | Means |
| --- | --- | --- |
| Host | | The endpoint's host, without the `:5439/dev` the console shows after it: `examplecluster.abc123xyz789.us-east-1.redshift.amazonaws.com`, or `default-workgroup.123456789012.us-east-1.redshift-serverless.amazonaws.com`. |
| Port | 5439 | |
| Database name | | `dev` unless the cluster was made with another. |
| User name, Password | | A user that can only read (below). |
| Encryption (TLS) | Encrypted and verified | Redshift's certificates come from AWS Certificate Manager, under Amazon's root authorities, which Novi trusts. |
| CA certificate (PEM) (advanced) | | Only for a connection through a proxy that presents its own certificate. |
| Connections at most (advanced) | 4 | How many statements Novi runs on Redshift at once. Each takes a slot in a WLM queue. With manual workload management the default queue has five slots, so four leave one to others; automatic workload management decides how many run at once itself. |

Novi signs in with a password, not with AWS IAM.

**A user that can only read.** For a schema named `sales` (Redshift wants
a password of 8 to 64 characters with an uppercase letter, a lowercase
letter, and a digit):

```sql
CREATE USER novi_reader PASSWORD 'A-long-random-Passw0rd';
GRANT USAGE ON SCHEMA sales TO novi_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA sales TO novi_reader;
-- Tables the user running this creates later:
ALTER DEFAULT PRIVILEGES IN SCHEMA sales GRANT SELECT ON TABLES TO novi_reader;
```

- A late-binding view (`WITH NO SCHEMA BINDING`) is read with its owner's
  rights to the tables it names; its owner needs `SELECT` on them.
- Spectrum's external tables, those of the database Novi connects to:
  `GRANT USAGE ON SCHEMA <external schema> TO novi_reader;`. Spectrum bills by the data a query scans, unlike the rest
  of Redshift, and Novi's profiling reads every table it may.
- Materialized views are shown as such to a user that owns them; to
  others, Redshift's `SVV_MV_INFO` does not list them, and they are shown
  as views.
- Novi lists only tables the user may `SELECT`; a table it may read only
  some columns of is not listed.

**Reaching the cluster.** Novi's server must reach the endpoint: in the
same VPC or a peered one, or with the cluster publicly accessible. The
cluster's or workgroup's VPC security group must allow inbound TCP on
port 5439 from Novi's server. Add the endpoint to `NOVI_ALLOWED_HOSTS`
where the operator limits hosts ([What data sources may reach](#what-data-sources-may-reach)).
A paused cluster refuses connections until it is resumed; testing the
connection says so.

**Times.** `TIMESTAMPTZ` columns hold instants. `TIMESTAMP` columns hold
wall-clock times, read in the data source's zone, and as UTC, which many
warehouses hold, while it has none.

**Text.** Redshift compares text without regard to trailing spaces, and
in a database or column created `CASE_INSENSITIVE`, without regard to
case; equality, grouping, and sorting of text follow those rules there.
Filters that match text ("contains", "starts with") match case exactly
when asked to, whatever the collation.

**Finding Novi's statements.** Each runs with its query group set to
`novi-run-<run id>`: `SYS_QUERY_HISTORY` shows it as `query_label`
(`STL_QUERY` keeps its first 30 characters). A WLM queue whose query
groups include `novi-run-*`, with wildcards on, takes all of Novi's
statements. Cancelling a question sends Redshift a cancel request; the
statement stops then, or at its `statement_timeout`, which Novi sets a
little above the question's time limit (see
[Stopping queries](#stopping-queries)). Once a question's statement has
ended, Novi reads what it read from `SYS_QUERY_HISTORY` and
`SYS_QUERY_DETAIL`, which show a user its own statements. Rows are read a
few at a time:
each read asks for about 16 MB of rows by the columns' declared lengths,
an expression's text without a length counted at 65,535 bytes, so a
result of wide columns takes more round trips. What Novi holds while it
reads is bounded by the result's size limit whatever the lengths say.

**Checking Novi against a cluster.** With a user that may create schemas
in the database (not `novi_reader`):

```sh
export NOVI_TEST_REDSHIFT_URL='postgres://novi_test:Passw0rd@examplecluster.abc123xyz789.us-east-1.redshift.amazonaws.com:5439/dev?sslmode=verify-full'
pnpm --filter @novi/sql test          # the compiler's suites on the cluster
pnpm --filter @novi/connectors test   # the driver's conformance suite
```

Each run works in a schema of its own (`novi_test_<process id>`,
`novi_conformance_<process id>`) and drops it at the end.

Amazon's documentation confirms what the connection relies on for
read-only runs (`BEGIN READ ONLY` with `SET LOCAL`), for time limits
(`statement_timeout` counts time in the queue), for times
(`CONVERT_TIMEZONE`, `DATEADD`, `DATEDIFF`, `DATE_TRUNC`), for keys
(declared, never enforced), for materialized views (listed only to their
owners), and for certificates (Amazon's root authorities). Only a run on
a cluster shows:

- wall-clock times read as instants at clock changes, against Node's zone
  data;
- whether filters written as ranges of a stored column skip blocks by
  their zone maps;
- how custom columns are planned without a fence: whether the planner
  merges each select of parts computed once into the selects that read it,
  and how many moved times, guarded sums, products, and quotients of
  aggregates a question may chain before it runs out of memory, against the
  limit the compiler refuses past (`MAX_MERGED_SIZE`: three moves of an
  instant or two of a wall-clock time in a zone, five sums, two products,
  three quotients on the stand-in);
- cancelling over the protocol;
- the type OIDs of Redshift's own types;
- the catalog on a serverless workgroup;
- whether reading through the protocol's portals makes the leader node
  hold the whole result, as Amazon says a `DECLARE` cursor does;
- text matched under one collation on both sides, in a database created
  `CASE_INSENSITIVE`;
- exact numbers of 19 digits past 64 bits bound as `DECIMAL(20, …)`;
- a median refused beside an approximate distinct count, as beside an
  exact one;
- external tables of the current database only.

### Snowflake

Written from Snowflake's documentation: this connection has not yet run
against an account. Novi speaks Snowflake's SQL API over HTTPS and signs
in as a user with a key pair; passwords and OAuth are not supported.

| Setting | Default | Means |
| --- | --- | --- |
| Account identifier | | The organization's and the account's names, joined by a hyphen: `myorg-myaccount`. In Snowsight, it is under the account's details. An account locator with its region works too (`xy12345.us-east-2.aws`). |
| User | | The user's login name. |
| Private key (PEM) | | The whole file that holds the key (`rsa_key.p8` below), its `BEGIN` and `END` lines included. An RSA key of 2048 bits or more. |
| Private key passphrase | | Only for an encrypted key. |
| Warehouse | | The warehouse questions run on. |
| Database | | The database whose tables a data source lists, and where a statement looks for a name that says none. It is not a limit: a question written in SQL may name any other database the role may read ([below](#what-the-role-may-read)). |
| Role | The user's default role | The role statements run with. It does not keep two data sources apart: give each a user of its own ([below](#one-user-for-each-reach)). |
| Host, for a private connection (advanced) | The account's own | Where Novi connects instead of the account's own host; the account identifier still says whose account it is. Leave it empty unless the account is reached through AWS PrivateLink, Azure Private Link, or Google Cloud Private Service Connect, or is in China: then the host alone, such as `myorg-myaccount.privatelink.snowflakecomputing.com`. Only names under `snowflakecomputing.com` and `snowflakecomputing.cn` are taken, since each request there carries a token that signs in as the user. |
| CA certificate (PEM) (advanced) | | Only behind a proxy that presents its own certificate. Connections are always encrypted and verified. |
| Connections at most (advanced) | 8 | How many statements each Novi server runs on Snowflake at once. How many a warehouse runs at once depends on their size: its `MAX_CONCURRENCY_LEVEL`, 8 unless set, is what it aims at, small statements count for less, and large ones let fewer run beside them. The rest wait in its queue, within the question's time limit. |

Write the names of the warehouse, the database, and the role as Snowflake
shows them. A name made without quotes is kept in capitals, so what the
statements below call `novi_wh` is entered in capitals. The form lists the
warehouses and databases the user may use, once the key is in.

**A user that can only read.** The SQL API has no read-only mode. Novi
runs one statement at a time and refuses those that do not start by
reading, but a `SELECT` can call a function or a procedure that writes:
what the role may do is the lock. Give Novi a key pair, a user, and a
role of its own. As someone who may make warehouses, roles, and users
(`ACCOUNTADMIN` may):

```sh
openssl genrsa 2048 | openssl pkcs8 -topk8 -v2 aes-256-cbc -inform PEM -out rsa_key.p8
openssl rsa -in rsa_key.p8 -pubout -out rsa_key.pub
```

```sql
CREATE WAREHOUSE novi_wh
  WAREHOUSE_SIZE = XSMALL AUTO_SUSPEND = 60 AUTO_RESUME = TRUE INITIALLY_SUSPENDED = TRUE;
CREATE ROLE novi_reader;
GRANT USAGE ON WAREHOUSE novi_wh TO ROLE novi_reader;
GRANT USAGE ON DATABASE shop TO ROLE novi_reader;
GRANT USAGE ON ALL SCHEMAS IN DATABASE shop TO ROLE novi_reader;
GRANT SELECT ON ALL TABLES IN DATABASE shop TO ROLE novi_reader;
GRANT SELECT ON ALL VIEWS IN DATABASE shop TO ROLE novi_reader;
-- Those made later:
GRANT USAGE ON FUTURE SCHEMAS IN DATABASE shop TO ROLE novi_reader;
GRANT SELECT ON FUTURE TABLES IN DATABASE shop TO ROLE novi_reader;
GRANT SELECT ON FUTURE VIEWS IN DATABASE shop TO ROLE novi_reader;

CREATE USER novi TYPE = SERVICE DEFAULT_ROLE = novi_reader DEFAULT_SECONDARY_ROLES = ();
GRANT ROLE novi_reader TO USER novi;
-- The lines of rsa_key.pub between BEGIN and END, joined:
ALTER USER novi ADD KEY PAIR novi_key PUBLIC_KEY = 'MIIBIjANBgkqh...';
```

- Look at [what the role may read](#what-the-role-may-read) before you
  connect, and give each data source that may read other things
  [a user of its own](#one-user-for-each-reach).
- `DEFAULT_SECONDARY_ROLES = ()` keeps the user to the one role: with
  `ALL`, Snowflake's default, a statement may also use what the user's
  other roles may, and what is granted to the user directly.
- Give the role no `MONITOR` or `OPERATE` on a warehouse: with either, the
  query history shows it every user's statements there.
- External tables, materialized views, and dynamic tables are granted by
  statements of their own (`GRANT SELECT ON ALL DYNAMIC TABLES IN
  DATABASE …`).
- The private key is kept as a secret and never leaves Novi's server:
  each request carries a token signed with it, made anew every half
  minute. Snowflake refuses a token more than a minute from its own time,
  so keep the server's clock right.
- Give the key a passphrase nothing in Snowflake is named by. An answer
  that calls a table, a column, or the version by it, by the key, or by a
  token is refused, and the sync or question with it. A value in a row is
  data, and is shown.
- To change the key, add the new one to the user, paste it into the form,
  then remove the old one.
- The user must not have `QUOTED_IDENTIFIERS_IGNORE_CASE` on: `"id"` and
  `"ID"` would be one column. Novi asks Snowflake which role, warehouse,
  and database a statement runs with, and how it reads quoted names,
  before it uses a connection and every ten minutes after, and runs
  nothing where the answer is not what the settings say.

**Reaching Snowflake.** Novi's server connects to
`<account identifier>.snowflakecomputing.com` on port 443, with
underscores written as hyphens, and to no other host: rows come from the
same one. Add it to `NOVI_ALLOWED_HOSTS` where the operator limits hosts
([What data sources may reach](#what-data-sources-may-reach)), and Novi's
address to the user's network policy where Snowflake limits those. No
redirect is followed.

**What it costs.** Snowflake bills a warehouse for the time it runs, by
the second and for at least a minute each time it starts, whatever a
statement reads.

| What | Costs |
| --- | --- |
| A question, a dashboard, a refresh | The warehouse starts where it was suspended, and runs until it has been idle for `AUTO_SUSPEND` seconds. |
| A sync of the data model | The same: Snowflake answers its `INFORMATION_SCHEMA` only with a warehouse running. Two statements for each hundred tables and one for the schemas. |
| Profiling | Reads every table it may. Turn it off for the data source to avoid it. |
| A table's keys, the names a form offers | No warehouse: they are `SHOW` commands, which run without one. |
| Testing the connection, the check of its session | A `SELECT` that reads no table. Snowflake does not say that it never starts the warehouse. |

Bound it with a small warehouse of Novi's own, a short `AUTO_SUSPEND`, and
a resource monitor that stops it:

```sql
CREATE RESOURCE MONITOR novi_monitor WITH CREDIT_QUOTA = 50 FREQUENCY = MONTHLY
  START_TIMESTAMP = IMMEDIATELY TRIGGERS ON 100 PERCENT DO SUSPEND;
ALTER WAREHOUSE novi_wh SET RESOURCE_MONITOR = novi_monitor;
```

Questions then fail saying the warehouse has used its credits. One that is
suspended starts for a question only with `AUTO_RESUME = TRUE`; without it
questions fail saying that it is suspended.

Snowflake may answer a statement from a result it kept, without a
warehouse: where the text is the same to the letter, nothing it reads has
changed, and more besides. It does not promise to, even then
([Using persisted query results](https://docs.snowflake.com/en/user-guide/querying-persisted-results)),
so count on the warehouse for every question Novi has no result of its own
for.

**Times.** `TIMESTAMP_LTZ` and `TIMESTAMP_TZ` columns hold instants; the
offset a `TIMESTAMP_TZ` keeps is not shown. `TIMESTAMP_NTZ` columns, what
`TIMESTAMP` means unless `TIMESTAMP_TYPE_MAPPING` says otherwise, hold
wall-clock times, read in the data source's zone; where they hold UTC, as
in many warehouses, set the data source's zone to UTC.

**Text.** Text compares and sorts by its bytes, with case, on every
column: `Acme` and `ACME` are two values to a filter and to a row policy,
also in a column whose collation takes them for one. Snowflake's catalog
does not say which columns have a collation, so each is read without. In
a column that has one, a filter skips less of the table, or none of it.

**Values.** A `VARIANT`, `OBJECT`, `ARRAY`, `GEOGRAPHY`, or `GEOMETRY` is
shown as its JSON. A missing value inside an array is written
`undefined`, as Snowflake writes it. A `BINARY` value is shown as its
length.

**Keys.** Snowflake enforces the primary and foreign keys of hybrid
tables only. Those of other tables are shown as declared. A foreign key
of several columns is not offered as a link: matched by one of its
columns, a row would meet every row that differs in the others. A schema
with 10,000 columns or more in its keys is listed without them, since
Snowflake shows no more and does not say which it left out.

**A sync uses no answer it knows to be partial.** One that holds only part
of what was asked, or whose pages do not follow one another, ends the sync
as failed. What it had listed by then is kept all the same: a table that
is gone from a schema it had finished is gone from Novi, and in the other
schemas no table is taken to be gone. A limit on the rows of a result
(`ROWS_PER_RESULTSET`) that the account or the user has does not hold for
Novi's statements: each is sent with its own. A single table whose columns
Snowflake gives without a name or a type, twice, or not at all is listed
as not read: what Novi knew of it stays, and the sync goes on.

**Finding Novi's statements.** Each runs with its query tag set to
`novi-run-<run id>`: `QUERY_TAG` in the query history. Novi's own
statements have the tag `novi`. The values of a question are bound, not
written into its text; people who may see the query history may see them
too, unless the account sets `ALLOW_BIND_VALUES_ACCESS` to `FALSE`.

**Limits and stopping.** Each statement is sent with a time limit of its
own, a little above the question's. A stopped question's statement is
cancelled at Snowflake ([Stopping queries](#stopping-queries)). A server
of Novi's that dies cannot cancel what it had running: those statements
run on, and the warehouse with them, until that limit; their query tag
finds them in the query history, where an administrator may end them.
Rows past the question's limit are not made. Snowflake sends a result in
partitions, and says after the rows of each whose they are: Novi reads a
partition to its end before it shows a row of it, holding at most what
the question may, and asks for none after the one a result is cut in.
The time a statement waits for a suspended warehouse to start, or in its
queue, counts against the question's limit.

**Checking Novi against an account.** With a user whose role may create
schemas in the database (not the one made above), and its key in a file
without a passphrase:

```sh
export NOVI_TEST_SNOWFLAKE_URL='snowflake://TESTER@myorg-myaccount/SCRATCH?warehouse=SMALL&role=TESTER&key=/path/to/rsa_key.p8'
pnpm --filter @novi/sql test          # the compiler's suites on the account
pnpm --filter @novi/connectors test   # the driver's conformance suite
```

Each run makes schemas of its own (`"novi_test_<process id>_<random>"`,
`"novi_conformance_<process id>_<random>"`) and drops those at the end; it
replaces and drops no schema that was there. A run that is killed leaves
its schemas behind. The suites run some thousands of statements: expect the
warehouse to run for as long as they do.

Only a run on an account shows:

- whether the API writes times in the form each statement asks for: Novi
  reads no other, and refuses a result that has one;
- whether the check of a session needs no warehouse;
- how many digits of a double the API sends;
- whether arithmetic on doubles past their range gives an infinity or
  fails;
- wall-clock times at clock changes, against Node's zone data;
- whether `//` begins a comment, which Novi refuses;
- whether filters on `TIMESTAMP_TZ` columns skip micro-partitions;
- the columns of `SHOW IMPORTED KEYS`, which have no page of their own:
  without the ones Novi reads, no foreign keys are listed;
- the codes of a warehouse that is suspended or cannot start, and of a role
  that may not read a table, which Novi also tells by their words;
- how soon a cancelled statement ends.

#### What the role may read

More than what the statements above grant, in this database and in
others: every role has what is granted to `PUBLIC` and to the roles
granted to it. Look before you connect, and take back what questions
should not reach:

```sql
SHOW GRANTS TO ROLE PUBLIC;
SHOW GRANTS TO ROLE novi_reader;   -- the roles granted to it too, one by one
```

#### One user for each reach

A data source that may read other things than another gets a Snowflake
user of its own, not only a role of its own. The role bounds what a
statement reads from tables. It does not bound what the user's earlier
statements gave: Snowflake keeps each result for 24 hours and hands it to
the user who ran the statement, whatever role they have by then
([`RESULT_SCAN`](https://docs.snowflake.com/en/sql-reference/functions/result_scan)),
and its query history shows a user the text of all of their own
statements. So with one user for two data sources, someone who may write
SQL on one can read what the other was asked. Novi refuses a statement
that names `RESULT_SCAN`, which does not stop a view or a function that
calls it.

### Databricks

Not yet run against Databricks: this connection is written from its
documentation, and tested against a stand-in for its API. A SQL warehouse
(serverless, pro, or classic), through the SQL Statement Execution API
(`/api/2.0/sql/statements`), over the tables of Unity Catalog.

| Setting | Default | Means |
| --- | --- | --- |
| Workspace | | The workspace's address, as its browser shows it: `dbc-a1b2c3d4-e5f6.cloud.databricks.com`, `adb-1234567890123456.7.azuredatabricks.net`. `https://` and what follows the host may stay. |
| SQL warehouse ID | | The last part of the HTTP path on the warehouse's "Connection details" (`/sql/1.0/warehouses/abcdef0123456789`), or the whole path. |
| Sign in with | A service principal | Or an access token: a personal access token of an account of its own. |
| Client ID, Client secret | | The service principal's, with the first choice. Novi exchanges them for a token of an hour, kept in memory only, and renews it. A secret of fewer than 4 characters is refused, as is such a token: Novi could not keep it out of what Databricks says of a failure. |
| Access token | | With the second. |
| Catalogs, one a line (advanced) | Every catalog the account may see, but `system` and `samples` | The catalogs whose tables are listed. Name `samples` here to try Databricks' example data. |
| Read results from (advanced) | Cloud storage | Where a question's result is fetched from (below): the cloud storage Databricks leaves it in, or the workspace, which hands over at most 25 MB of one. |
| CA certificate (PEM) (advanced) | | Only where a proxy inspects encrypted traffic: its authority's certificate, for the workspace and the storage. It is trusted besides the public ones and those the server was started with (`NODE_EXTRA_CA_CERTS`, `--use-system-ca`), so where one of these has it, leave this empty. Certificates only: text that holds a private key, or anything else, is refused and not stored. |
| Connections at most (advanced) | 10 | How many statements each of Novi's servers runs on the warehouse at once. |

The connection is always encrypted and verified: it carries a credential.

**An account that can only read.** Nothing of the API keeps a statement
from writing. Novi refuses text that is not a query, and the account's
grants are what holds: those given to it, and those it has as a member of
a group. As a workspace administrator:

1. Under "Settings → Identity and access → Service principals → Manage",
   add a service principal, with the entitlement "Databricks SQL access"
   and no other.
2. On its "Secrets" tab, generate a secret with a lifetime (below). Under
   "Scopes", choose `sql` with "Full access", and `query-history` with
   "Read", by which Novi stops a statement whose ID was lost on its way
   (below). "Restricted query" lets a token start a statement; Databricks'
   list of what it covers does not have the requests that read its state
   and its result.
3. On the warehouse's "Permissions", give the service principal "Can
   use".
4. In the SQL editor, grant it what people may read, by its application ID
   (the client ID), in backticks:

```sql
GRANT USE CATALOG ON CATALOG main TO `fab9e00e-ca35-11ec-9d64-0242ac120002`;
GRANT USE SCHEMA ON SCHEMA main.sales TO `fab9e00e-ca35-11ec-9d64-0242ac120002`;
GRANT SELECT ON SCHEMA main.sales TO `fab9e00e-ca35-11ec-9d64-0242ac120002`;
```

5. Check what it may do in the end (below). Until then it is not known to
   be read-only.

`SELECT` on a schema covers the tables and views made in it later. Row
filters and column masks of Unity Catalog hold for Novi as for any
account: everyone who asks through Novi sees what this one may.

**What it may do in the end.** A new service principal is not without
grants. It is in the group `account users` and among the workspace's
users, and has what they have. Where Databricks enabled Unity Catalog by
itself, that is `CREATE TABLE`, `CREATE VOLUME`, `CREATE FUNCTION`, and
more on the schema `default` of the workspace's own catalog. So write down
every group it is in first, and every group those are in, whose rights it
has too. An administrator lists them with

```sql
SHOW GROUPS WITH USER `fab9e00e-ca35-11ec-9d64-0242ac120002`;
```

Databricks describes that for users. Hold the list against each group's
members in the workspace's settings, whose "Parent group" tab says which
groups it is in itself, and add `account users` and `users` where it does
not have them.

Then run these two as an administrator of the metastore: anyone else is
shown only a part. The first lists every right that is more than reading
tables, on whatever it was granted and whatever that was inherited from:

```sql
SELECT grantee, privilege, kind, place, inherited_from
FROM (
  SELECT grantee, REPLACE(privilege_type, '_', ' ') AS privilege, 'metastore' AS kind, metastore_id AS place, inherited_from
  FROM system.information_schema.metastore_privileges
  UNION ALL
  SELECT grantee, REPLACE(privilege_type, '_', ' '), 'catalog', catalog_name, inherited_from
  FROM system.information_schema.catalog_privileges
  UNION ALL
  SELECT grantee, REPLACE(privilege_type, '_', ' '), 'schema', CONCAT(catalog_name, '.', schema_name), inherited_from
  FROM system.information_schema.schema_privileges
  UNION ALL
  SELECT grantee, REPLACE(privilege_type, '_', ' '), 'table', CONCAT(table_catalog, '.', table_schema, '.', table_name), inherited_from
  FROM system.information_schema.table_privileges
  UNION ALL
  SELECT grantee, REPLACE(privilege_type, '_', ' '), 'volume', CONCAT(volume_catalog, '.', volume_schema, '.', volume_name), inherited_from
  FROM system.information_schema.volume_privileges
  UNION ALL
  SELECT grantee, REPLACE(privilege_type, '_', ' '), 'routine', CONCAT(specific_catalog, '.', specific_schema, '.', specific_name), inherited_from
  FROM system.information_schema.routine_privileges
  UNION ALL
  SELECT grantee, REPLACE(privilege_type, '_', ' '), 'external location', external_location_name, inherited_from
  FROM system.information_schema.external_location_privileges
  UNION ALL
  SELECT grantee, REPLACE(privilege_type, '_', ' '), 'storage credential', storage_credential_name, inherited_from
  FROM system.information_schema.storage_credential_privileges
  UNION ALL
  SELECT grantee, REPLACE(privilege_type, '_', ' '), 'connection', connection_name, inherited_from
  FROM system.information_schema.connection_privileges
) AS granted
WHERE privilege NOT IN ('USE CATALOG', 'USE SCHEMA', 'SELECT', 'BROWSE')
ORDER BY grantee, kind, place, privilege;
```

The second lists who owns anything, how many of each kind, and one of
them: an owner may do everything with what it owns.

```sql
SELECT owner, kind, COUNT(*) AS owned, MIN(place) AS one
FROM (
  SELECT metastore_owner AS owner, 'metastore' AS kind, metastore_name AS place
  FROM system.information_schema.metastores
  UNION ALL
  SELECT catalog_owner, 'catalog', catalog_name
  FROM system.information_schema.catalogs
  UNION ALL
  SELECT schema_owner, 'schema', CONCAT(catalog_name, '.', schema_name)
  FROM system.information_schema.schemata
  UNION ALL
  SELECT table_owner, 'table', CONCAT(table_catalog, '.', table_schema, '.', table_name)
  FROM system.information_schema.tables
  UNION ALL
  SELECT volume_owner, 'volume', CONCAT(volume_catalog, '.', volume_schema, '.', volume_name)
  FROM system.information_schema.volumes
  UNION ALL
  SELECT external_location_owner, 'external location', external_location_name
  FROM system.information_schema.external_locations
  UNION ALL
  SELECT storage_credential_owner, 'storage credential', storage_credential_name
  FROM system.information_schema.storage_credentials
  UNION ALL
  SELECT connection_owner, 'connection', connection_name
  FROM system.information_schema.connections
) AS owners
GROUP BY owner, kind
ORDER BY owner, kind;
```

- A row is the service principal's where its `grantee` or `owner` is the
  application ID, or any group on your list. A group's name may look like
  a person's address.
- `ALL PRIVILEGES`, `MANAGE`, `MODIFY`, `INSERT`, `UPDATE`, `DELETE`,
  `REFRESH`, `WRITE VOLUME`, `WRITE FILES`, and each `CREATE …` change
  data or files, or make some. `EXECUTE` runs a function, which may do
  more than read; `USE CONNECTION` reaches outside the warehouse; `READ
  VOLUME` and `READ FILES` let a hand-written question read files.
- Revoke each, or take the service principal out of the group. What a
  group of everyone has, revoke from the group and grant to those who need
  it. What the service principal or a group of its owns, give to another
  owner.
- ``SHOW GRANTS `fab9e00e-ca35-11ec-9d64-0242ac120002` ON SCHEMA main.sales``
  shows what it holds on one object.

These are in neither list. Look at each before calling the service
principal read-only:

| What | Where it is seen |
| --- | --- |
| A role as administrator of the account, or of the workspace (the group `admins`); the metastore's administrator is its owner, in the second list | "User management" in the account console. A service principal's own page does not show the roles its groups give it |
| Who owns a function or a model | "Catalog Explorer", or `DESCRIBE FUNCTION EXTENDED main.sales.margin` for one |
| What a function it may run does | Its definition, in "Catalog Explorer" |
| Rights granted on one secret, service credential, model, feature, flow, service, share, or clean room itself, not on the schema or catalog it is in | "Permissions" on each, in "Catalog Explorer" |
| What is outside Unity Catalog: tables of `hive_metastore`, files and jobs of the workspace | The workspace's own permissions |

**The secret's lifetime.** A year is the most from March 15, 2027, and two
years (730 days) until then. One made without a lifetime lasts 14 days in
an account made on or after December 17, 2026, and in every account from
March 15, 2027; until then, in an older account, the most there is.
An account may have a shorter maximum of its own, which then bounds both.
Databricks deletes a secret nobody used for 90 days. A service principal
may have five at once: make the next one and save it in Novi before the
first runs out.

**Where results come from.** Databricks leaves a question's result in the
workspace's own cloud storage and answers with links to it, each good for
15 minutes at most. Novi's server fetches them itself. So it must reach
two hosts, over HTTPS on port 443:

| Host | For |
| --- | --- |
| The workspace's | Signing in, statements, and the links |
| The storage's: an Amazon S3, Azure Storage, or Google Cloud Storage address | Results |

- The connection test fetches a small result and names the storage's host
  where it cannot. Where the operator limits hosts, add both to
  `NOVI_ALLOWED_HOSTS` ([What data sources may reach](#what-data-sources-may-reach)).
- Storage at a private address (a private endpoint) is reached only where
  `NOVI_ALLOWED_HOSTS` names it or its network, as the addresses of any
  [service](#who-may-reach-what) are: Databricks names the host, not an
  administrator of Novi.
- A storage firewall must let Novi's server in.
- A link is a credential: Novi sends it to its host alone, without the
  workspace's token, and keeps it out of logs and errors.

Choose "The workspace" where the storage cannot be reached, or where
Databricks turned links off for it. A result is then cut at 24 MB as
Databricks counts it, and says that it was.

Either way Databricks is told how many rows to stop at, and how many
bytes: somewhat over four times what the question may read, since it
counts them its own way. Novi counts what it reads itself, and cuts there.
Neither bounds how long the warehouse runs.

**Tables.** Sync reads `system.information_schema`, which shows the
account the tables it may use, of every kind (tables, views, materialized
views, streaming and foreign tables). A schema is named by its catalog
and itself (`main.sales`). `hive_metastore` is not in it and is not
listed. Primary and foreign keys are declared, never enforced, and shown
so; a table's partition columns are recorded, and the columns it is
clustered by are not there to read, nor is a count of rows. A schema
whose name and catalog's name are longer than 254 characters together is
left out: Novi holds the two as one name. Where catalogs are named, a
schema of another cannot be chosen. Sync asks for the schemas, for their
tables' names forty schemas at a time, both 5,000 names at a time, and for
the columns and keys of 500 tables at a time: about 420 statements for
100,000 tables. One that stopped goes on from where it was.

**What it costs.** A warehouse bills for the time it runs, whatever a
statement reads: a question, a sync, and a connection test each start a
stopped one, and it then runs until it has been idle for its "Auto
stop" (10 minutes on serverless, 45 on the others, unless changed). To
bound it:

- Lower "Auto stop", and have Novi's syncs, profiling, and
  subscriptions run near each other rather than spread over the day.
- Give Novi a warehouse of its own, small, with one cluster at most.
  Databricks advises a cluster for each ten queries at once, so Novi runs
  ten at a time unless the data source's limit says otherwise; more wait
  in the warehouse's queue.
- Set the warehouse's own time limit for a statement (below).
- Name the catalogs to read.

A stopped serverless warehouse starts in seconds; the others take
minutes. A question asked meanwhile waits, and where its time runs out
says that it was waiting for the warehouse.

**Times.** `TIMESTAMP` columns hold instants, and `TIMESTAMP_NTZ` columns
wall-clock times, read in the data source's zone. What Novi writes does
not depend on the warehouse's `TIMEZONE` or `ANSI_MODE`. A `TIMESTAMP`
selected in a hand-written question is read where Databricks writes its
offset. One written without is the clock of the session's zone, which the
result does not name: Novi refuses it. Select it as text instead,
`date_format(ordered_at, "yyyy-MM-dd'T'HH:mm:ssXXX")`.

**Numbers.** A decimal holds 38 digits, so columns declared with that many
leave a sum or a product no room. Novi then keeps every digit after the
point, and limits what stands before it:

| Question | Each value may be up to |
| --- | --- |
| `DECIMAL(38, 18)` + or − `DECIMAL(38, 18)` | 19 digits before the point |
| `DECIMAL(38, 18)` × `DECIMAL(10, 2)` | 9 digits before the point in the first, 8 in the second |
| `DECIMAL(38, 18)` × `DECIMAL(38, 18)` | Refused: 36 digits after the point leave no room |

A question that meets a larger value fails, and says that a number is past
the largest; no value is ever rounded or left out. A product is refused
where it would leave a column fewer than 8 digits before the point: use
"Round" on the column with the most digits after the point, in a custom
column, and multiply that. Columns whose digits do not fit one decimal
together cannot be compared or chosen between either. Declare columns with
the digits they need (`DECIMAL(18, 2)`), or use "As a number" to compute
approximately.

"Text" compares by its bytes. A column of another collation (`STRING
COLLATE UTF8_LCASE`) is read the same way, so `a` and `A` differ there
too in Novi's questions.

**Hand-written questions.** `SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW`,
`DESCRIBE`, and `EXPLAIN`, one statement at a time. Name tables by their
catalog and schema: without a catalog, the workspace's default one is read
(`SELECT current_catalog()` says which), and an administrator may change
it. A `{{tag}}` becomes a
typed named parameter, and so does Databricks' own `:name` when it is
written as a tag. A function that reaches outside the warehouse
(`http_request`, through a connection of Unity Catalog) is not kept from
running: the account must have no such connection.

**The warehouse's time limit.** Set it, a little above the longest a
question may run in Novi. The Statement Execution API takes no limit with
a statement, so the warehouse's is what ends one Novi could not stop: a
Novi server that dies, or loses its network, cannot cancel what it
started. Unless it is set, it is two days, and the warehouse bills for
all of them. It is `STATEMENT_TIMEOUT`, in seconds: for every warehouse
under "Compute → SQL warehouses → Manage → SQL Configuration Parameters"
in the workspace's admin settings, or for one through the SQL warehouses
API.

**Finding Novi's statements.** Each begins with a comment, as "Query
history" and `system.query.history` show it:

| Statement | Begins with |
| --- | --- |
| A question's | `/* novi-run-<run id> <16 letters and digits> */`, the run being the one Novi's log names |
| A sync's, or a connection test's | `/* novi <16 letters and digits> */` |

To stop what a server left running, open "Query history", filter by the
warehouse, the service principal, and the status "Running" or
"Queued", and cancel those that begin so. Another Novi server on the
same data source labels its statements the same way.

Cancelling a question sends Databricks a cancel request, then asks for the
statement's state until it has ended ([Stopping queries](#stopping-queries)).
Where the answer to the request that started a statement was lost, or was
no refusal Databricks documents (a plain 403, say, or any 503), Novi looks
for the statement in the query history by its comment. That takes one more
scope, `query-history` with "Read" access; without it the statement runs
on, its question keeps its place until its own time limit has passed, and
the log says so.

**Checking Novi against a warehouse.** With an access token of an account
that may create schemas in the catalog (not the one above):

```sh
export NOVI_TEST_DATABRICKS_URL='https://token:dapi0123456789@dbc-a1b2c3d4-e5f6.cloud.databricks.com/abcdef0123456789?catalog=main'
pnpm --filter @novi/sql test          # the compiler's suites on the warehouse
pnpm --filter @novi/connectors test   # the driver's conformance suite
```

Each file of tests makes a schema of its own in that catalog, under a
name no other run has (`novi_test_` and sixteen random digits), drops it
at the end, and drops nothing else: a schema that could not be made is
not dropped. One left by a run that was killed says in its comment that
Novi's tests made it. The address must begin with `https://`. Databricks'
documentation says what the API takes and answers, what each function
gives, and which limits hold. Only a run on a warehouse shows:

- how a `TIMESTAMP`, a `BINARY`, and a nested value are written in a
  result, which is not documented: Novi reads a time with its offset,
  base64, and JSON, and refuses a time without one;
- the order of an answer's fields: Novi needs a result's columns before
  its first row;
- the storage's host names, and that a small result comes by a link;
- wall-clock times read as instants at clock changes, against Node's zone
  data, and months added to a `TIMESTAMP_NTZ`;
- whether filters written as ranges of a stored column skip files;
- how custom columns are planned without a fence, and how many parts of a
  formula may build on each other;
- whether a token of the scope `sql:restricted-query` may read a state and
  a result after all;
- how long the information schema takes in a large metastore;
- which texts and codes its refusals carry.

### Google BigQuery

Written from Google's documentation and not yet tested against BigQuery.
Novi speaks its REST API as a service account, by the account's key.

| Setting | Default | Means |
| --- | --- | --- |
| Service account key (JSON) | | The whole JSON file Google gives when a key is made (below), pasted. Novi keeps it encrypted and never shows it again. It is read from this form only, never from a file or the environment. |
| Project to run and bill in | The key's own project | The project Novi's queries run in, and that pays for them. |
| Most one statement may read (GB) | 100 | A statement BigQuery estimates it would bill for more is refused before it runs, and costs nothing. A gigabyte is 2^30 bytes. |
| Other projects to read (advanced) | | Projects whose datasets are listed beside the first one's, one a line (`bigquery-public-data`). Their datasets are shown as `project.dataset`. |
| Dataset of tables named without one (advanced) | | Where a question in SQL finds `orders` when it does not say `sales.orders`. A dataset, or `project.dataset`. |
| Location (advanced) | Chosen by BigQuery | Where statements run: `EU`, `US`, or a region such as `europe-west3`. BigQuery otherwise runs each where its tables are kept. With one set, only the datasets kept there are listed. |
| API host (advanced) | `bigquery.googleapis.com` | Another of BigQuery's own: a region's (`bigquery.europe-west3.rep.googleapis.com`), so that queries are answered within it, or a Private Service Connect endpoint's (`bigquery-myendpoint.p.googleapis.com`). The account's token goes there, so no other host is taken, Google's others included. |
| Connections at most (advanced) | 5 | How many statements each Novi server runs on BigQuery at once. |

**An account that can only read.** Give Novi an account nothing else uses:
an account may stop whatever it started, and read the results BigQuery keeps
of it for a day, so a question written in SQL could read what another tool
had asked. In the project that pays, with the
[Google Cloud CLI](https://cloud.google.com/sdk/gcloud), for a project
`my-project` and a dataset `sales`:

```sh
gcloud services enable bigquery.googleapis.com --project my-project
gcloud iam service-accounts create novi-reader --project my-project

# May run queries in the project, which bills it.
gcloud projects add-iam-policy-binding my-project \
  --member serviceAccount:novi-reader@my-project.iam.gserviceaccount.com \
  --role roles/bigquery.jobUser --condition None

# The file to paste into the form. Delete it afterwards.
gcloud iam service-accounts keys create novi-key.json \
  --iam-account novi-reader@my-project.iam.gserviceaccount.com
```

Then let it read each dataset, in BigQuery's own SQL:

```sql
GRANT `roles/bigquery.dataViewer`
ON SCHEMA `my-project`.sales
TO 'serviceAccount:novi-reader@my-project.iam.gserviceaccount.com';
```

- BigQuery Data Viewer on a dataset covers its tables and views, and those
  made later. A view reads its tables with its reader's rights, unless it is
  an [authorized view](https://cloud.google.com/bigquery/docs/authorized-views).
- A table with a column protected by a policy tag the account may not read
  fails whenever a question reads that column.
- The account's roles are what keeps it from writing: give it none that
  write. Novi refuses anything but one query before it sends it, and has
  BigQuery say first what a statement is where only its quotes or comments
  make it one that reads. It asks for a job by a name of its own, so that a
  question is never billed twice, and BigQuery's API takes that only with a
  token of the scope that may write (`bigquery`). Listing tables and reading
  results go with a token that may not (`bigquery.readonly`).
- An organization may forbid making keys
  (`iam.disableServiceAccountKeyCreation`). Signing in without a key, by
  workload identity, is not supported yet.

**What Novi's server must reach.** These hosts, on port 443, are also what an
operator who limits hosts adds to `NOVI_ALLOWED_HOSTS`
([What data sources may reach](#what-data-sources-may-reach)):

| Host | For |
| --- | --- |
| `oauth2.googleapis.com` | Signing in: exchanging the key for a token that lasts an hour. The address in the key (`token_uri`) is not used. |
| `bigquery.googleapis.com`, or the API host set above | Everything else. |

Certificates are always verified. A proxy that opens encrypted connections
has to let these two through unopened.

**What a question costs.** With on-demand pricing BigQuery bills the bytes
of the columns a statement reads, whether it returns one row or all, and at
least 10 MB for each table. A row limit does not make a question cheaper;
a filter on the column a table is partitioned by does, and one on its
clustered columns may. To keep a bill small:

- Lower "Most one statement may read". BigQuery judges a statement by its
  estimate, the most it may bill for it: of a clustered table the statement
  might read less in the end, so one near the limit may be refused.
- Set a [custom quota](https://cloud.google.com/bigquery/docs/custom-quotas)
  on what the account may read in a day, which holds for everything it runs.
- Profiling is off for a new BigQuery data source, since it reads every
  column it describes ([Large data](architecture.md#large-data)).
- Novi asks each question anew only when its own cache is out of date.
  BigQuery then answers from
  [what it kept](https://cloud.google.com/bigquery/docs/cached-results), for
  nothing, only where that applies: the same text and values within some 24
  hours, over tables that have not changed. It keeps no answer over a table
  with rows streamed in recently, with row-level security, or outside
  BigQuery (Cloud Storage aside), over several tables by a wildcard, or of a
  function such as `CURRENT_TIMESTAMP()`, and it may drop one sooner. Every
  other repeat is billed as the first was.

Testing a connection, listing tables, and finding a question's columns read
no data and are not billed. What each run read, and what it was billed for,
is kept with the run.

**Tables that need a filter.** A table made with "Require partition filter"
is read only with a filter on its partitioning column. Its description says
so in Novi, with the column, and a question without the filter is told which
to add. BigQuery applies the same to a view over such a table. A table
partitioned by when its rows arrived has that time as the column
`_PARTITIONTIME`, on which to filter. Someone who reads such a table under a
row policy is not offered the column, since BigQuery leaves it out of the rows
a policy allows; the policy itself may filter on it, and must where the table
needs that filter.

**What is listed.** Every table, view, materialized view, snapshot, and
external table the account may read. A field of a record is a column named by
its path (`device.category`); a list is one column of JSON. Left out are
views written in legacy SQL, which GoogleSQL cannot read. A table BigQuery
names and refuses to describe, gives no columns, or describes in a way Novi
cannot read is not read: Novi keeps what it had of it, and the sync says so
and goes on ([Sync](architecture.md#sync)).
Each table is a request of its own, eight at a time, so a project of
many thousands of tables takes minutes to list the first time; choose the
datasets to sync in the data source's settings. A listing BigQuery does not
answer in full fails, and what Novi knew of the tables stays as it was. With
a location set, a dataset kept elsewhere is left out, also one the settings
name. A table a day
(`events_20240101`, `events_20240102`) is listed as that many tables: make a
view over them (``SELECT * FROM `sales.events_*` ``) and ask that.

**Times.** `TIMESTAMP` columns hold instants. `DATETIME` columns hold
wall-clock times, read in the data source's zone; where they hold UTC, set the
data source's zone to UTC. Both keep microseconds, and a result shows
milliseconds.

**Numbers.** BigQuery compares, adds, and multiplies `INT64`, `NUMERIC`, and
`BIGNUMERIC` with every digit. A quotient, an average, a median, and a
variance are doubles, as on every engine. In a result an `INT64` keeps every
digit, and a decimal with more than a double holds is shown rounded, with a
notice that names its column; "As text" shows such a value's digits. A
product of decimals whose columns declare more than 38 places together is
refused, since BigQuery would round it: round a factor first. Variance and standard
deviation are offered for those columns and not for `FLOAT64` ones, over
which BigQuery's own are unstable, and distinct values are not counted of
`JSON`, a list, or a record.

**Finding Novi's statements.** Each job carries the label `novi-run` with the
run's id: `SELECT * FROM region-us.INFORMATION_SCHEMA.JOBS WHERE EXISTS
(SELECT 1 FROM UNNEST(labels) WHERE key = 'novi-run')`. A question that is
cancelled has its job cancelled; the job also has a time limit of its own, a
little above the question's ([Stopping queries](#stopping-queries)). That
limit is best effort: BigQuery tries to end a job at it and may not succeed
before the job completes, which then costs what it read. "Most one statement
may read" holds whatever the time. Where Novi's server was killed before it
could stop its statements, the label finds what they were billed for.

**Checking Novi against an account.** With a key whose account may also make
datasets (BigQuery Data Editor on the project, not `novi-reader`):

```sh
export NOVI_TEST_BIGQUERY_KEY=/path/to/key.json
export NOVI_TEST_BIGQUERY_LOCATION=EU   # optional: US unless it says
pnpm --filter @novi/sql test            # the compiler's suites
pnpm --filter @novi/connectors test     # the driver's conformance suite
```

Each run works in datasets of its own, `novi_test_` and a random name, made
only where there is none by it and dropped by the run that made them, also
when making its tables failed. The tables of a run that was killed expire
within a day, and its empty dataset can be dropped by hand. Every statement
reads tables of a few rows, billed at 10 MB for each table, and each is
allowed a gigabyte at most.

Google's documentation confirms what the connection relies on for signing in,
typed parameters, paging, the limits of a statement, stopping one, and the
errors each refusal names. Only a run on an account shows:

- that asking for a job by a name it has already is refused as `duplicate`
  within the job's location, with the location in the refusal's words;
- that `getQueryResults` answers at once with a `timeoutMs` of 0, names the
  job and the columns of each page before its rows (Novi refuses one that does
  not), and that every timestamp arrives as whole microseconds, those within a record or a
  list too;
- that `tables.list` calls itself `bigquery#tableList`, and counts the tables it
  lists: Novi ends a listing as failed where either is not so;
- the words of errors Novi reads: a required partition filter, a number past
  its range, and a place in the statement;
- what a job that failed says it read;
- how long a cancelled job takes to be done, and how long after a request
  whose answer was lost its job may still come to be;
- whether the planner reads only the partitions a filter names when the filter
  is a bound parameter, through the subqueries of custom columns, and when the
  table is within a row policy's select;
- weeks and moves of a time at the ends of the years BigQuery holds;
- medians of large groups, against the 100 MB an array may hold;
- that a `FLOAT64` cast to text is the shortest that reads back as it, which
  rounding a double and reading one as a time rest on;
- how a `GEOGRAPHY`, an `INTERVAL`, and a `RANGE` are written.


### InfluxDB

InfluxDB 3 Core and Enterprise, over their HTTP query API
(`/api/v3/query_sql`, and `/api/v3/query_influxql` for InfluxQL), on port
8181 unless the server was started with another. Tested against InfluxDB 3 Core 3.12.3. InfluxDB 1 and 2, and
InfluxDB Cloud (Serverless, Dedicated, Clustered), which answer SQL over
Arrow Flight only, are not supported.

| Setting | Default | Means |
| --- | --- | --- |
| Host | | The server's name or address, as Novi's server reaches it. |
| Port | 8181 | |
| Database | | The database Novi reads. Each data source reads one. |
| Token | | A token that can read the database (below). |
| Encryption (TLS) | Encrypted and verified | [Encryption](#encryption). InfluxDB serves plain HTTP unless it was started with `--tls-cert` and `--tls-key`; for a server without them, choose "Off (trusted networks only)". |
| CA certificate (PEM) (advanced) | | [Encryption](#encryption). |
| Connections at most (advanced) | 5 | How many statements Novi runs on the server at once. |

**A token that can only read.** InfluxDB 3 Enterprise makes tokens
limited to one database; make one that may only read it (not tried
against an Enterprise server here):

```sh
influxdb3 create token --permission "db:sensors:read" --name novi_reader --expiry 1y
```

InfluxDB 3 Core has only administrator tokens, which may do anything on
every database. Novi still cannot write with one: its query API plans
reads only, and refuses inserts, `COPY`, tables made or dropped, and
settings whatever the token may do. But the token itself is the
administrator's, so keep a Core data source's token to people who could
be given the server.

**Tables.** InfluxDB makes a table's columns as data arrives: its tags
(text, which charts group by), its fields (what is measured, by their
types), and its `time`. Sync finds new tables and columns. A table's files
are partitioned by time and sorted by its tags and then time, which Novi
records as the table's partition and sort keys, and `time` as its main
time column. A table's row count is
what InfluxDB has written to files (`system.parquet_files`), which leaves
out rows still in its write buffer; Novi never counts rows itself. A
table InfluxDB has deleted but not yet removed is listed by the server
under its name and the time of deletion (`cpu-20261210T044821`); Novi
leaves out the tables the server's own catalog marks deleted
(`system.tables` in its `_internal` database), so a table written with
such a name is listed. A token that may not read `_internal` (one for
this database alone) gets no such word from the server, and then every
table is listed, a deleted one among them, which a question then cannot
find.

**Listing many tables.** Sync reads tables by name a hundred at a time,
after the last name it read, so a sync that stopped goes on from there:
each page is three statements (its names, their columns, their files'
row counts), each about its own names. InfluxDB 3 Core holds at most 2000
tables; on 3.12.3 those list in 20 pages, about 4 ms a page and under
0.2 s in all, and a page late in the list costs what the first does.

**Times finer than milliseconds.** `time` holds nanoseconds; Novi's
results carry instants in milliseconds. A time is shown, grouped, sorted,
and downloaded as the millisecond it falls in, cut rather than rounded:
`04:59:59.999999999` is `04:59:59.999`. Filters compare `time` as it is
stored, as ranges, so the server prunes by them, and are exact: a day
holds its last nanosecond, and a click on a shown time selects every row
in that millisecond. To keep the nanoseconds in a hand-written question,
select them as a number (`CAST(time AS BIGINT)`) or as text.

**Times from 2100 in a zone.** InfluxDB's zone data holds each zone's
rules through 2099. A time from 2100-01-01 on is shown on UTC's clock
only: in a question asked in another zone it, its bucket, and a move of
it are empty, and a filter on such a bucket selects nothing. Every other
time, back to the first InfluxDB stores (1677), reads in every zone as on
the other engines.

**Filters that leave no time.** InfluxDB refuses a question whose filters
on `time` leave no time at all (from one day to an earlier one) rather
than answer with no rows; Novi says to check the question's time filters.

**Limits and stopping.** InfluxDB has no time limit for a statement:
Novi stops one by closing its request, which InfluxDB notices and stops
the work on, but it cannot say that it did. So a stopped question keeps
its place among the source's queries until its own time limit has passed,
and the stop is logged as not confirmed (see
[Stopping queries](#stopping-queries)). A query past the memory InfluxDB
gives queries (`--exec-mem-pool-size`, 20% of memory by default) fails
with a message saying so. A request is at most 10 MB
(`--max-http-request-size`): a question whose filters hold more values
than that is refused.

**How far back a question reaches on Core.** InfluxDB 3 Core writes a
table's data in files of ten minutes of its time each and reads at most
432 files in one query (`--query-file-limit`): about three days of a
table. A question over more of it (a count over all time, a chart by
month) is refused with a message saying to filter it to a shorter time
or raise the limit. A filter on `time` (a period, a day, a range, a
clicked bucket, in any zone and across its clock changes) reads only the
files of that time, so a filter to less than three days makes the
question work. Raising the limit makes such questions work, more slowly;
InfluxDB 3 Enterprise compacts files and has no such limit.

**InfluxQL.** A question written by hand may be in InfluxQL instead of
SQL (its `language` is `influxql`). Novi runs `SELECT` and `SHOW`
statements, one at a time. InfluxDB 3 answers `SHOW MEASUREMENTS`,
`SHOW FIELD KEYS`, `SHOW TAG KEYS`, `SHOW TAG VALUES` (the last day's
values, unless the statement names a time: `WHERE time > now() - 30d`),
and `SHOW RETENTION POLICIES`, and no other `SHOW`; Novi says so before it
sends one. `SHOW DATABASES` is refused, since a data source reads one
database and it would list the server's others. Variables are value tags (`{{host}}`), sent as
parameters: text, numbers, true or false, and times, which InfluxQL reads
as times where they are compared with `time`. Field filters, which Novi
writes as SQL, are refused in InfluxQL, as is a question built on an
InfluxQL question: write those in SQL. Every result has the measurement
each row came from (`iox::measurement`) and its `time`; `tz('…')` shows
times with that zone's offset, and they are read as the instants they
are. A tag inside a string or a regular expression (`=~ /…/`) is text.

**Values and zones.** Every value travels apart from the statement, as a
parameter. A time zone cannot be one in InfluxDB's SQL (it is named in
the type `arrow_cast` converts to, which is a literal), so a zone's name
is written into the statement: the name from Node's own list of zones
that it resolves to (`US/Eastern` is written `America/New_York`), never
the text supplied, holding nothing but letters, digits, `/`, `_`, `+`,
and `-`.

**Checking Novi against a server.** The tests start InfluxDB 3 Core from
`tmp/engines/influxdb3/influxdb3` of the main checkout, or from the path
in `NOVI_TEST_INFLUXDB`, on a free port from 8191 to 8199, with a data
directory under `tmp/` that is removed afterwards. To get the binary
(about 100 MB to download, 300 MB unpacked, with the Python it brings):

```sh
mkdir -p tmp/engines/influxdb3
curl -fLO https://dl.influxdata.com/influxdb/releases/influxdb3-core-3.12.3_darwin_arm64.tar.gz
tar -xzf influxdb3-core-3.12.3_darwin_arm64.tar.gz -C tmp/engines/influxdb3 --strip-components 1
pnpm --filter @novi/sql test          # the compiler's suites on the server
pnpm --filter @novi/connectors test   # the driver's conformance suite
pnpm --filter @novi/server test       # an agent's question in InfluxQL
```

Without it, those tests are skipped and say so, and so are the
walkthroughs that use it: adding an InfluxDB source (`admin-influxdb`),
and writing InfluxQL in the SQL editor on one (`influxdb-sql`).

### Trino

Trino 418 and later, over its client protocol (`/v1/statement`), and what
speaks it. Experimental: written from Trino's documentation and source,
and not yet run against a Trino server.

| Setting | Default | Means |
| --- | --- | --- |
| Host | | The coordinator's name or address, or that of the load balancer in front of it. |
| Port | 443 | Trino serves plain HTTP on 8080 and HTTPS on the port its `http-server.https.port` names. |
| Sign in with | User name and password | A password or a token (JWT) goes over an encrypted connection only. "User name alone" is for a server without authentication, which takes any name. |
| User name | | Whom statements run as. With a token, the user it names. |
| Password, Token | | Sent with every request, and to no other host, as you enter it: a password with the spaces it has; a token is refused with any around it. |
| Catalog | | The catalog Novi reads. Each data source reads one; the list offers those the user may see. |
| Default schema | | Where a table is that a hand-written question names without its schema. |
| Encryption (TLS), CA certificate (PEM) (advanced) | Encrypted and verified | [Encryption](#encryption). |
| A query reads at most (GB) | No limit | The most data one statement may read from storage, in gigabytes (10⁹ bytes); below. |
| Connections at most (advanced) | 5 | How many statements Novi runs on Trino at once. |

Signing in with a client certificate, Kerberos, or a browser (OAuth 2.0)
is not supported.

**A user that can only read.** Give Novi an account nothing else uses:
a user may always see and stop its own statements, and whoever writes SQL
in Novi may ask for whatever the account may read, whichever catalog the
data source names. Trino has no read-only mode for a session. Novi refuses
a statement that does not read before it sends it, and the user's own
rights are what holds beyond that. With
[file-based access control](https://trino.io/docs/current/security/file-system-access-control.html),
these rules let `novi_reader` read the catalog `lake` and, of `system`,
the descriptions of tables alone, write nothing, run statements without
seeing or stopping anyone else's, and set the two session properties Novi
bounds a statement with:

```json
{
  "catalogs": [
    { "user": "novi_reader", "catalog": "lake|system", "allow": "read-only" },
    { "user": "novi_reader", "allow": "none" }
  ],
  "tables": [
    { "user": "novi_reader", "catalog": "lake", "privileges": ["SELECT"] },
    {
      "user": "novi_reader",
      "catalog": "system",
      "schema": "metadata",
      "table": "table_comments",
      "privileges": ["SELECT"]
    },
    { "user": "novi_reader", "privileges": [] }
  ],
  "queries": [{ "user": "novi_reader", "allow": ["execute"] }],
  "system_session_properties": [
    {
      "user": "novi_reader",
      "property": "query_max_run_time|query_max_scan_physical_bytes",
      "allow": true
    }
  ]
}
```

- Rules are read from the top and the first that matches decides, so put
  these before broader ones. Once the file has a list of rules, what none
  of the list allows is refused for everyone: keep the rules for others
  below these.
- To give less of `lake`, name its schemas or tables in its rule under
  `tables`.
- Leave both rules on `system` out to give none of it: tables are then
  listed without their descriptions, and nothing else is lost.
- Give this user no function under `functions`. A catalog's `query`
  function hands a text to the database behind the catalog, which Novi
  cannot tell from a read.
- `access-control.name=read-only` keeps a whole server from writing and
  nothing from being read: `system.runtime.queries` then shows this user
  what everyone asked.

These rules are written from Trino's documentation and have not been tried
on a server. Sign in as the user once, and see that
`SELECT * FROM system.runtime.queries` is refused.

**Reaching the server.** Novi asks the host the form names and no other:
of the addresses Trino answers with, it uses the path alone. Where the
operator limits hosts, add that one to `NOVI_ALLOWED_HOSTS`
([What data sources may reach](#what-data-sources-may-reach)). A redirect
is not followed, so enter the address Trino itself answers at.

**Tables.** Sync reads the catalog's `information_schema`: each schema's
tables, five thousand names at a time, and the columns of a hundred tables
in one statement, which is as many as Trino looks up by name. A sync that
stopped goes on after the last table it listed. Descriptions of tables
come from `system.metadata.table_comments`; without the right to read it,
tables are listed without them. A table Trino gives no columns of, as it
does where a connector cannot read the table's metadata, keeps the fields
Novi has of it, and the data source's page names it. An Iceberg catalog
also names its metastore's other tables, which it cannot read: Novi says
so there and does not add them. Read those through a data source of a
Hive catalog. A Hive table's partition columns are
recorded as its partition key, and the first that holds dates or times as
its main time column; Trino does not say an Iceberg or Delta
table's that way, and tells of no primary or foreign keys. None of these
statements reads a table's data.

**Times.** `timestamp with time zone` columns hold instants; `timestamp`
columns hold wall-clock times, read in the data source's zone. Where they
hold UTC, as in many lakes, set the data source's zone to UTC. Every
statement runs with its session in UTC, so nothing depends on the
server's own zone. A time is kept to the millisecond, cut rather than
rounded; filters compare the column as it is stored. An instant a
hand-written question gives in a named zone is read by that zone's clock,
and where the clock shows a reading twice (an hour each autumn), as the
first: write `… AT TIME ZONE 'UTC'` to tell them apart.

**What a question costs.** Trino runs on a cluster of its own, and a
question over a large table reads it from storage. "A query reads at
most" is given to Trino as the statement's
`query_max_scan_physical_bytes`: Trino fails a statement that reads more,
and Novi says to filter it. What each statement read is kept with its run.
A filter on a column the table is partitioned by reads the matching
partitions alone. A Hive or Delta catalog may refuse a statement without
one (`query-partition-filter-required`); Novi then says which kind of
filter to add, and profiling, which reads a sample without one, is
refused there too.

**Limits and stopping.** Each statement carries a time limit
(`query_max_run_time`) a little above the question's, waiting in Trino's
queue included. A stop cancels the statement and counts as done once Trino
says that it ended ([Stopping queries](#stopping-queries)). A statement whose
result is not read for five minutes is ended by Trino itself
(`query.client.timeout`). In `system.runtime.queries` Novi's statements
have the source `novi`; each run keeps Trino's id for its statement.

**Not offered.** Median and percentile: Trino has only an approximation
of them (`approx_percentile`), which gives another number than the other
engines. Variance and standard deviation: Trino's lose digits far from
zero. A distinct count that says it is approximate uses `approx_distinct`.

**Values.** Trino takes no typed parameters: a statement with values is
sent as `EXECUTE IMMEDIATE '…' USING …`, each value a constant beside the
statement and never part of its text ([Security](architecture.md#security)).
A server older than 418 has no such statement. Trino takes statements of
up to 1,000,000 characters (`query.max-length`); one that would be sent
longer, its values included, is refused before it is sent.

**Checking Novi against a server.** The drivers' tests run on a stand-in
of Novi's own for the coordinator, and the compiler's on DuckDB with
stand-ins for Trino's functions. With a server whose catalog takes new
tables (`memory`), named by its address:

```sh
export NOVI_TEST_TRINO_URL='http://novi@localhost:8080/memory'
pnpm --filter @novi/sql test          # the compiler's suites, in a schema of their own
pnpm --filter @novi/connectors exec vitest run test/trino.live.test.ts
```

The second reads only, and takes `https://user:password@host:port/catalog`
too, with the text of a private authority's certificate in
`NOVI_TEST_TRINO_CA`.

### Amazon Athena

Amazon Athena with engine version 3, whose SQL is Trino's, through its API
with an access key. Experimental: written from AWS's documentation and its
published model of the API, and not yet run against Athena.

| Setting | Default | Means |
| --- | --- | --- |
| Region | | The region of the workgroup and the catalog: `eu-west-1`. Novi knows Athena's address in AWS's commercial, GovCloud, and China regions; in another partition, set the endpoint. |
| Access key ID, Secret access key | | The key of an IAM user made for Novi (below). Each is used as you enter it, and refused with a space or line break around it, as is a session token. |
| Session token (advanced) | | For a session's key (`ASIA…`), which works for some hours only. |
| Workgroup | | Where Novi's queries run: its engine, limits, and place for results apply. The list offers the account's. A name has letters, digits, periods, hyphens, and underscores. |
| Data catalog | | What Novi reads. Each data source reads one: `AwsDataCatalog`, the AWS Glue Data Catalog of the account and region, or one registered in Athena. Iceberg tables are read like any other. |
| Default database | | Where a table is that a hand-written question names without its database. |
| Where results are written | As the workgroup says | An address in Amazon S3 (`s3://my-bucket/novi/`), for a workgroup that names none. A workgroup that enforces its own settings uses its own. |
| A query reads at most (GB) | No limit | Novi stops a query once Athena says it scanned more, in gigabytes (10⁹ bytes); below. |
| Connections at most (advanced) | 10 | How many queries each of Novi's servers has at Athena at once. A new data source runs 10 in all: an account may run 20 at once in most regions, shared by all its users. |
| Endpoint (advanced) | The region's | An address of Athena's API other than `https://athena.<region>.amazonaws.com`: a VPC endpoint's or a FIPS one. It must be `https`. |

Signing in with a role (this server's, or one assumed) and with IAM
Identity Center is not supported.

**S3 Tables.** Each table bucket that AWS Glue knows is a catalog named
`s3tablescatalog/<bucket>`. Athena does not list those: type the name
under "Data catalog", or register the bucket as a data source in Athena
and choose it by the name you gave it.

**A key that can only read.** Give Novi an IAM user nothing else uses, a
workgroup of its own, and a bucket of its own for results, or a prefix of
one: the key can read every query of its workgroup and every result kept
where its own are, whoever asked. Whoever writes SQL in Novi may ask for
whatever the key may read, whichever catalog the data source names. Athena
has no read-only mode. Novi refuses a statement that does not read before
it sends it, and the key's permissions are what holds beyond that. Give
the user this policy and no other access, with your region, account,
workgroup, databases, and buckets:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListCatalogs",
      "Effect": "Allow",
      "Action": [
        "athena:ListWorkGroups",
        "athena:ListDataCatalogs",
        "athena:ListDatabases",
        "athena:ListTableMetadata"
      ],
      "Resource": "*"
    },
    {
      "Sid": "RunQueries",
      "Effect": "Allow",
      "Action": [
        "athena:GetWorkGroup",
        "athena:StartQueryExecution",
        "athena:GetQueryExecution",
        "athena:GetQueryResults",
        "athena:StopQueryExecution"
      ],
      "Resource": "arn:aws:athena:eu-west-1:123456789012:workgroup/novi"
    },
    {
      "Sid": "ReadCatalog",
      "Effect": "Allow",
      "Action": [
        "glue:GetCatalog",
        "glue:GetDatabase",
        "glue:GetDatabases",
        "glue:GetTable",
        "glue:GetTables",
        "glue:GetPartition",
        "glue:GetPartitions",
        "glue:BatchGetPartition"
      ],
      "Resource": [
        "arn:aws:glue:eu-west-1:123456789012:catalog",
        "arn:aws:glue:eu-west-1:123456789012:database/sales",
        "arn:aws:glue:eu-west-1:123456789012:table/sales/*"
      ]
    },
    {
      "Sid": "ReadFiles",
      "Effect": "Allow",
      "Action": ["s3:GetBucketLocation", "s3:ListBucket", "s3:GetObject"],
      "Resource": ["arn:aws:s3:::my-lake", "arn:aws:s3:::my-lake/*"]
    },
    {
      "Sid": "WriteResults",
      "Effect": "Allow",
      "Action": [
        "s3:GetBucketLocation",
        "s3:ListBucket",
        "s3:GetObject",
        "s3:PutObject",
        "s3:AbortMultipartUpload",
        "s3:ListBucketMultipartUploads",
        "s3:ListMultipartUploadParts"
      ],
      "Resource": ["arn:aws:s3:::my-novi-results", "arn:aws:s3:::my-novi-results/*"]
    }
  ]
}
```

For a prefix of a bucket others use, end the second of those with it
(`arn:aws:s3:::my-results/novi/*`), and set the workgroup's result location
to `s3://my-results/novi/`.

| Where | Also needs |
| --- | --- |
| The workgroup keeps its own results ("Athena managed") | Nothing of `WriteResults`. |
| S3 Tables | `s3tables:GetTableBucket`, `ListNamespaces`, `GetNamespace`, `ListTables`, `GetTable`, and `GetTableData` on the bucket and its tables, and `glue:GetCatalog` and the other actions of `ReadCatalog` on the bucket's catalog. |
| Data governed by AWS Lake Formation | `lakeformation:GetDataAccess`, and in Lake Formation `DESCRIBE` on the databases and `SELECT` on the tables. |
| Files or results encrypted with a key of AWS KMS | `kms:Decrypt` on the files' key, and `kms:GenerateDataKey` too on the results'. |
| A catalog other than `AwsDataCatalog` that is registered in Athena | `athena:GetDataCatalog` on that catalog alone: `arn:aws:athena:eu-west-1:123456789012:datacatalog/<name>`. |
| Such a catalog behind a function (a federated one) | Also `lambda:InvokeFunction` on its connector's function, and what the function reads. |

The policy and this table are written from AWS's documentation and have
not been tried on an account.

**Reaching Athena.** Novi asks one host, `athena.<region>.amazonaws.com`
(`.amazonaws.com.cn` in China) or the endpoint you set, over `https` on
its own port. Where the operator limits hosts, add it to
`NOVI_ALLOWED_HOSTS`
([What data sources may reach](#what-data-sources-may-reach)). Novi reads
results through Athena's API and never asks Amazon S3 or AWS Glue itself.
No redirect is followed. The clock of Novi's server must be right to
within five minutes, or AWS refuses what it signs.

**Tables.** Sync reads the catalog through Athena's own listing, fifty
tables at a time, which starts no query. An Iceberg table's columns are
then asked of Athena itself, with one query on `information_schema` for a
page of them: what AWS Glue keeps of such a table can still name columns
that were dropped, and calls an instant `timestamp`. A table whose own
columns Athena cannot read (its metadata file is gone, or the key may not
read its files), or one the catalog does not describe as AWS says it does,
keeps the fields Novi has of it, the sync goes on with the others, and the
data source's page names it and says why. A table's
partition columns are recorded as its partition key, and the first that
holds dates or times as its main time column; an Iceberg table's
partitions are not told that way. A database the key may not read is left
out.
Athena tells of no primary or foreign keys. A sync that stopped lists from
the start again.

**Times.** `timestamp` columns hold wall-clock times to the millisecond,
read in the data source's zone. Where they hold UTC, as in most lakes, set
the data source's zone to UTC. `timestamp with time zone` columns, which
Iceberg tables may have, hold instants. Athena runs every query in UTC.

**What a question costs.** Athena bills by what a query scans, rounded up
to the megabyte and ten megabytes at least; a failed query is free and a
stopped one is billed for what it had scanned
([pricing](https://aws.amazon.com/athena/pricing/)). So:

- Set the workgroup's own limit (its per-query data usage control).
  It is the only one Athena enforces: Athena itself stops a query past it,
  and it holds for everyone who uses the workgroup. It can be no lower
  than 10 MB.
- "A query reads at most" is Novi's limit on top, and a best effort.
  Athena takes no limit with a query, so Novi asks how much it has scanned
  each time it asks how the query is doing, once a second or more often,
  and stops it once it is past. A query can scan any amount between two
  such questions, and that is billed. One found past the limit only as it
  ends gives no rows, and is billed too.
- Partition large tables, and filter by the partition column: a query then
  scans the matching partitions alone. A table with `injected` partition
  projection is refused without a filter on each such column, and Novi
  then says which kind of filter to add.
- Profiling reads data, so it starts turned off. Testing the connection
  runs one query that reads no table, and a sync one for each page with an
  Iceberg table in it, and a few more where one of them cannot be read.
- What each run scanned is kept with it, and what Novi works out from it
  that AWS bills, by the published rule: an estimate, the bill is AWS's.
  On capacity you reserved, which is billed by the hour, the second is
  empty, and both are where Athena does not say what a query scanned.

Athena keeps every result in the results' bucket, and Novi deletes none:
give the bucket a lifecycle rule that deletes them after some days, or let
the workgroup keep its results itself, which Athena deletes after a day.

**Limits and stopping.** Athena takes no time limit with a query: Novi
stops one at the question's own ([Stopping queries](#stopping-queries)),
and the account's "DML query timeout" (30 minutes unless raised) ends one
that Novi lost track of. Queries wait in Athena's queue when the account
has as many as it may; that wait counts. A stop counts as done once Athena
says that the query ended, which it does not do at once. Athena gives a result
a thousand rows at a time, each page after the one before, so a download
of a great many rows is slow whatever the query took.

**Not offered.** Median, percentile, variance, and standard deviation, as
with [Trino](#trino). A distinct count that says it is approximate uses
`approx_distinct`.

**Values.** Values travel beside the statement as Athena's execution
parameters, each a constant and never part of its text
([Security](architecture.md#security)). One holds up to 1,024
characters: a question that filters by a longer text is refused. A
statement holds up to 262,144 bytes, and a longer one is refused before it
is sent. In a hand-written question, Athena
writes an array, a map, or a row as text that is not JSON; `CAST(… AS
json)` gives JSON, which is what Novi's own questions ask for.

**Checking Novi against an account.** The drivers' tests run on a stand-in
of Novi's own for the API. With an account, the key and workgroup above:

```sh
export NOVI_TEST_ATHENA_REGION='eu-west-1'
export NOVI_TEST_ATHENA_ACCESS_KEY_ID='AKIA…'
export NOVI_TEST_ATHENA_SECRET_ACCESS_KEY='…'
export NOVI_TEST_ATHENA_WORKGROUP='novi'
pnpm --filter @novi/connectors exec vitest run test/athena.live.test.ts
```

`NOVI_TEST_ATHENA_SESSION_TOKEN` goes with a session's key,
`NOVI_TEST_ATHENA_CATALOG` names another catalog to list, and
`NOVI_TEST_ATHENA_OUTPUT` where results are written if the workgroup does
not say. It runs about twenty queries that read no table, each billed as
the least Athena bills.

### Uploaded files

To let a group send UTF-8 CSV, tab, pipe or semicolon delimited files,
use **Who can upload files** on the data permissions page. Set who can
build questions separately on **Uploaded files**. See
[how a file becomes a table](architecture.md#uploaded-files).

Check who can see the rows before replacing or appending. Anyone with
a listed public link may see results from the file. Check the names before replacing
a file. Approval follows the name. Reordering the file alone keeps the
table's column order, including for SQL that reads columns by position.
Changing only the case of a heading, `qty` to `QTY`, renames the column.
Builder questions and their links go on. Check SQL that names its outputs
by the column. SQL must spell an accented name as the file now does: `coût`
does not find `COÛT`.

- A returning name can show its values immediately. If you rename
  `branch` to the approved name `city`, visitors can see the branches
  under `city`. A join can show them as `routes__city`, a calculation can
  use them under a different name, and a filter can offer them as choices
  even on a page that shows only IDs. If the question still needs
  another missing column, the values can appear when it returns.
- A calculation can reveal part or all of a field. A sum over one row
  can show the original number. A text change can keep a name readable.
  A count, condition, match or sort can use a field without showing it.
  For example, counting trips by city can show the city and use the
  trip number only for the count.
- Check possible SQL uses too. A file preview can only promise privacy
  when no approved output or filter can show those values.
- Removing an input can stop a question even if that field never appeared
  in its output. For example, a count of cities needs the city column.
  A link can also lose columns from its results. Check the affected questions and
  filters before removing a table, too.

Link managers can expand every output a changed column reaches, by
address, with what a calculation does: a sum and a count both called
`units` are two lines, and so are a sum of every row and a sum of one
city's. A self-join can show a field under both names. Other senders
see counts and the file’s column names. The audience notice tells them
an administrator can identify the links.

Check questions, cards and links that read or name the table. SQL can
use the same name for something else. Other SQL might build the name
or take it from a variable. When only a name suggests a link reads
the file, its audience is a possibility. Any column change can stop SQL
from answering. Even an added column can make a name ambiguous in a
join, change one side of a union, or repeat an approved name when
`SELECT *` expands alongside an alias. File previews flag matching and
removed names without running SQL. A list shows up to six names or a
count. Use **Show all** to check the names you
can see. For long lists, use **Next** and **Previous** to read 20 at a
time. Check the SQL in **Share**. If a reader changes, preview the file
again before confirming.

Give each record as many fields as the heading. Novi accepts one
extra unquoted empty field at the end of a row, as in `1,North,` below
`id,city`. A quoted empty field counts. Blank lines are skipped but count
toward the line number, as do line breaks inside quotes. Without a heading,
two of the first three records must agree on a width when they differ.
If the reader cannot identify the offending record, it reports a file
problem without a line number.

Use years 0001–9999 in the file. The earliest instant is
`0001-01-01T00:00+14:59`, which falls in 1 BC on the UTC clock.
See the [readings and result limits](architecture.md#uploaded-files).

Give each server the same settings. The units here are powers of 1,024.

| Environment variable | Default | Range and meaning |
| --- | --- | --- |
| `NOVI_UPLOAD_FILE_MB` | 200 | 1–10,240 MB for one file |
| `NOVI_UPLOAD_TOTAL_GB` | 10 | 1–65,536 GB for reserved files, retained originals and the published copy together |
| `NOVI_UPLOAD_COLUMNS` | 2,000 | 1–2,000 columns before any are left out |

An upload reads only the files it adds, and so does the daily sync. If the
tables were damaged on disk, choose **Sync now** on **Uploaded files** in
the data sources: it makes them all again from the files kept. While a
sync is running it only joins that one, so choose it once that has ended.

The total is checked on reservation and again with the size of the
finished copy. After many additions the copy can take about twice the
room it needs, or 4 MB where that is more. So a file can be refused on
reservation although it would fit: **Sync now** gives that room back. Leave extra disk space for assembly, the working copy and
older generations still in use. Keep the sync folder private to Novi.
It holds company data in plain files. The `uploads` subfolder holds both
parts and original inputs needed to rebuild tables, under generated ids.
An unused reservation lasts two minutes. Each received part and final
assembly give a draft an hour. At most three uploads per
person and twelve in all can be active. Cancel releases the draft.
A reload or returning with Forward can recover a draft in its own tab.
When ownership is uncertain, continue in this tab or leave it in the other
one. Closing the tab leaves unused places and drafts until they expire. Each server also limits concurrent
receivers to three per person and twelve in all, preview writers to two
per person and four in all. A preview or file read uses a private DuckDB
reader with a 384 MB memory setting in addition to the copy writer when
publishing. A [proxy](#behind-a-proxy) must pass each part's `Content-Length`
and allow bodies of 4 MiB (4,194,304 bytes). Novi must receive each part
within 30 seconds. A row can use up to 2,000,000 bytes. The
[preview sample](architecture.md#uploaded-files) holds up to 12 rows,
2,400 cells and 1 MiB of row arrays.

### Azure DevOps Boards

Experimental: built against Microsoft's documentation and a stand-in
serving its shapes, not yet against a real organization
([Trying it against an organization](#trying-it-against-an-organization)).

Novi copies work items, their history, and the boards' cumulative flow
from Azure DevOps Analytics (its OData feed, version 2.0) into a store of
its own, and asks questions there; nothing a dashboard shows spends the
organization's allowance of requests. It is a
[synced source](architecture.md#synced-sources): the copy is as old as
its last sync, and every answer says so ("Data as of 14:05").

| Setting | Default | Means |
| --- | --- | --- |
| Organization | | The name in `dev.azure.com/fabrikam`. |
| Projects | Every project the account can read | Or choose projects from Analytics or type their names. An account that cannot read every project must choose. |
| Sign in with | Personal access token | Or a Microsoft Entra service principal. |
| Token | | A personal access token with the "Analytics (Read)" scope (`vso.analytics`), and no other. |
| Tenant ID, Client ID, Client secret | | A service principal's (below). |
| Service (advanced) | Azure DevOps Services | Or Azure DevOps Server 2020 or later, with its collection address (`https://devops.example.com/tfs/DefaultCollection`). Server takes a personal access token only. |
| Days of board history (advanced) | 365 | How far back `board_days` goes. Changing it reads `board_days` again. |
| Sync (advanced) | Every hour | At most every 15 minutes. |
| Largest copy (GB) (advanced) | 20 | A sync whose copy would grow past it stops, saying so; the copy before is kept. |

**The account.** A personal access token acts as the person who made it,
who needs Basic access or higher and the "View analytics" permission in
each project read (members of a project's Contributors have it). Tokens
expire; make one for as long as your organization allows and put a
reminder where you keep such things. A service principal:

1. Register an application in Microsoft Entra ID and make it a client
   secret.
2. In Azure DevOps, Organization settings, Users: add the application
   with Basic access, and to each project's Readers group (or another
   with View analytics).
3. Put the directory (tenant) ID, the application (client) ID, and the
   secret in the form. Novi asks Entra for a token for Azure DevOps
   (`499b84ac-1321-427f-aa17-267ca6975798`) itself, and keeps it until
   shortly before it expires.

Azure DevOps' own OAuth apps are not offered: Microsoft is retiring them.

**Who sees what.** Novi reads everything the token or service principal
can read, and everyone Novi lets see this data source sees all of it.
Azure DevOps' area path permissions do not carry over. Decide who sees
what with Novi's grants and row policies: a row policy on `area_path`,
for example.

**The tables.**

| Table | Holds | Key |
| --- | --- | --- |
| `work_items` | Each work item as it is now: the common fields by the names people know (`title`, `state`, `assigned_to`, `story_points`, `area_path`, `iteration_path`, `parent_id`), and every other field, custom ones included, under its display name (`Risk Level` is `risk_level`) | `id` |
| `work_item_revisions` | Every revision: who changed what and when, `revised_date` (when the next replaced it), `is_current` | `work_item_id`, `revision` |
| `work_item_links` | Links between work items as they are now, with their type | `link_key` |
| `board_days` | How many work items were in each column and lane of each board at the end of each day, by type: a cumulative flow | `day`, `board_id`, `column`, `lane`, `done`, `work_item_type` |
| `projects`, `teams`, `areas`, `team_areas`, `iterations`, `tags`, `users` | What work items refer to | Their `*_key` |

Each table's keys and the columns that refer to other tables are
declared, so the query builder offers the joins. A new custom field
arrives as a column at the next sync; one removed goes.

**Times and days.** Times are instants: Analytics writes them in the
organization's time zone (Organization settings, Overview), with its
offset, and Novi keeps the instant they stand for. Days (an iteration's
`start_date` and `end_date`, `board_days.day`) are days in the
organization's time zone.

**What a sync reads.** The first reads everything; later ones read what
Analytics changed since, from five minutes before the last change
copied, and the IDs of every work item still there: an item deleted, or
moved to a project not copied, is gone from every table of the copy at
the next sync, with its revisions and links, and from the copy's file
by the one after (a sync builds on the copy before, whose freed blocks
it keeps for one more). Once a week each table is read in full again. Analytics takes
in changes within a few minutes, so a copy is that much behind the
service at least. When Azure DevOps asks Novi to wait, it waits; a long
wait stops the sync, and the next starts when the wait is over (at most
a day later). "Stop sync" on the data source's page stops one within a
batch; the next goes on from there.

**When a sync cannot finish.** One that has not finished a day after it
began, or that reads nothing in a pass, ends "Sync did not finish", and
the next begins again; questions read the copy before meanwhile. "Start
the copy over", in the data source's menu, makes the copy again from the
service whatever became of it (missing, damaged, written by another
release of Novi); its questions wait until the new copy is made.

**Changing how it signs in.** A new token, or another way of signing in,
ends the round of a sync under way: what it had read with the old one is
dropped, questions read the copy before, and the next sync reads with the
new one, so a copy never holds what two people's access read. It does not
start the copy over; another organization or other projects do.

**What Novi keeps of Azure DevOps' words.** An error kept on the source or
in the log has the token, the client secret, and the token Microsoft Entra
gives for them taken out, in each form Azure DevOps or a proxy might echo
them. Should one of them be shorter than 8 characters, too short to find
safely, Novi keeps none of the service's words: the error says what Novi
asked and the status it got.

**Reaching it.** Novi's server must reach `analytics.dev.azure.com`
(and `login.microsoftonline.com` for a service principal) over HTTPS;
add them to `NOVI_ALLOWED_HOSTS` where the operator limits hosts
([What data sources may reach](#what-data-sources-may-reach)).

**Memory.** A sync holds one page from Analytics at a time, of at most
1,000 work items or revisions (Novi asks for pages that size, fewer for a
table of many custom fields), and its copy's writer uses at most 64 MB
(more for a table of many columns), spilling to the copy's folder beyond
it. On an organization of 30,000 work items and 300,000 revisions, a
first sync held about 260 MB more than the server holds otherwise; a
sync of a day's changes, about 10 MB more. Should Analytics not take the
preference, a page is of at most 10,000 items, Analytics' own size, which
Novi writes a thousand at a time; a page of more items than that, or than
Novi asked for, is counted before it is read and refused.

**Its limits.** A table of more than 2,000 columns (work items with that
many custom fields) is refused, naming it; so is a page of more than
32 MB, or a description of Analytics' data of more than 32 MB.

**Its copy on disk.** Copies are kept in `NOVI_SYNC_DIR` (the data
directory's `synced` folder by default), one folder per data source,
removed with it. Several servers on one database must share that folder
(a shared volume); a server that cannot find a copy refuses its
questions and its syncs, saying whether its folder is not the one the
copy was made in (the servers do not share it) or the copy is gone from
the folder they share ("Start the copy over" makes it again). The folder
belongs to the installation that first used it (`.novi-installation.json`
in it names it, and the folder): a server of another installation, on
another database, refuses to start on it, and so does one that cannot
read the marker, saying what is wrong with it. A sync stops, saying so,
when the copy it makes would grow past the source's largest copy, or when
the disk holding it is nearly full (less than 2 GB or 5% of the disk
free, whichever is more); such a failure is not tried again until the
source's next sync. A sync that stopped the server running it twice in a
row (the server ran out of memory, or was killed) is not run again until
an administrator chooses "Sync now" or starts the copy over: its last
sync says so, and questions read the copy before.

#### Synced copies over a network

Where `NOVI_SYNC_DIR` is on a network file system (NFS, EFS), set
`NOVI_SYNC_WORK_DIR` on each server to a folder on that server's own disk.
DuckDB, which writes the copies, advises against writing a database over a
network; reading one there is fine. A sync then makes its next copy on its
own disk and puts the finished file in `NOVI_SYNC_DIR`.

- Give that disk room for the largest copy a source may have, and more for
  the copies of syncs that are waiting to go on.
- A long sync goes on only on the server that has the copy it is making.
  When that server has been gone for 2 minutes, or is up but has not come
  to it for 15, the sync begins again on another from the copy questions
  read; the log and the source's last sync say so. Until then the source's
  page says **Waiting to sync**.
- Leave it unset for one server, or a shared folder that is a local disk.
  The folder needs no backup.

#### Trying it against an organization

With a read-only token (Analytics (Read)) of an organization you may
read:

```sh
NOVI_TEST_AZURE_DEVOPS_ORG=fabrikam \
NOVI_TEST_AZURE_DEVOPS_TOKEN=... \
NOVI_TEST_AZURE_DEVOPS_PROJECTS="Fabrikam Fiber" \
pnpm --filter @novi/connectors exec vitest run test/azure-devops.live.test.ts
```

`NOVI_TEST_AZURE_DEVOPS_PROJECTS` (optional, one per line or by commas)
limits it to chosen projects. It signs in, copies every table into a
temporary folder, syncs again to read only the changes, checks what it
copied, and prints how long each took, how many requests it sent, and
the copy's size. It changes nothing in the organization.

### Amazon DynamoDB

Experimental: built against AWS's documentation and a stand-in that
checks each request's signature, not yet against the real service
([Trying it against a table](#trying-it-against-a-table)).

Novi copies DynamoDB tables into a store of its own and asks questions
there, so no dashboard spends the tables' read capacity. It is a
[synced source](architecture.md#synced-sources): the copy is as old as
its last sync, and every answer says so.

| Setting | Default | Means |
| --- | --- | --- |
| Region | | The tables' region: `eu-west-1`. Novi knows DynamoDB's address in AWS's commercial, GovCloud, and China regions; in another partition (`us-iso-east-1`), set the endpoint. |
| Sign in with | Access key | Or this server's AWS role, when the operator allows it (below). |
| Access key ID, Secret access key | | An IAM user's, with the policy below and nothing more. |
| Role to assume | | With the server's role: optionally, a role (`arn:aws:iam::123456789012:role/novi-reader`) that Novi assumes through STS, to read as that role. |
| External ID | | The one the role's trust policy asks for, if any. |
| Tables | Every table in the region | Or choose tables from the list or type their names. At most 500. Novi searches the first five pages of up to 100 names each. Testing the connection (and so connecting, or saving a change) refuses a name DynamoDB cannot describe, beside the field. |
| Split tables | | Choose a table and enter the attribute that tells its kinds of item apart, or type both as `AppData: type`. The first colon and one optional space separate them. Other colons, commas and spaces belong to the attribute. |
| Read units a second (advanced) | Automatic | The most a sync reads each second: a fifth of a provisioned table's read capacity, at most 100; 100 for an on-demand table. At most 40,000. |
| Endpoint (advanced) | The region's | Only for a VPC endpoint, or DynamoDB Local. It is held to the same host rules as any other. With the server's role, it must be DynamoDB's own in the region (below). |
| Sync (advanced) | Every hour | At most every 15 minutes. |
| Largest copy (GB) (advanced) | 20 | A sync whose copy would grow past it stops, saying so; the copy before is kept. |

**The account.** Novi lists tables, describes them, and scans them, and
nothing else. Give the IAM user (or the role) this policy, with your
region and account:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["dynamodb:DescribeTable", "dynamodb:Scan"],
      "Resource": "arn:aws:dynamodb:eu-west-1:123456789012:table/*"
    },
    {
      "Effect": "Allow",
      "Action": "dynamodb:ListTables",
      "Resource": "*"
    }
  ]
}
```

Name chosen tables in place of `table/*` to keep it to them;
`ListTables` is needed to offer names on the form or to read every table.
Without it, type the names of the tables to read. To assume a role, the
server's role needs `sts:AssumeRole` on it, and the role's trust policy
must name the server's role. Novi keeps the assumed role's credentials
for an hour, asking again five minutes before they expire.

**The server's own role.** With `NOVI_SYNC_SERVER_CREDENTIALS=true`
([Who may reach what](#who-may-reach-what)), a source may sign in as the
server, and through it as any role it may assume. Whoever may add a data
source can then read whatever those roles can read, so leave it off
unless they may read only what everyone adding sources may. Off, a form
that chooses it is refused. An access key left empty never falls back to
the server's credentials.

- *Where the credentials come from.* The AWS SDK looks, in order, for
  keys in the server's environment (`AWS_ACCESS_KEY_ID`), a web identity
  token (`AWS_WEB_IDENTITY_TOKEN_FILE` with `AWS_ROLE_ARN`, a pod's or a
  task's role), the container credentials address (ECS, EKS Pod
  Identity), and the instance metadata service (unless
  `AWS_EC2_METADATA_DISABLED`). It finds them its own way, outside
  Novi's host rules: it asks STS for a web identity, and reaches the
  container's address or the metadata service at the address the
  environment gives (`AWS_EC2_METADATA_SERVICE_ENDPOINT`, or the
  profile's `ec2_metadata_service_endpoint`).
- *No profile is used.* Novi does not take credentials from `~/.aws`:
  no `credential_process` program runs, and no SSO session, profile
  role, or keys in the credentials file are used. Only the metadata
  service's own settings are read from the profile.
- *Only to DynamoDB.* With the server's role, the endpoint is empty (the
  region's) or DynamoDB's own in the region, in a form AWS documents:
  `https://dynamodb.<region>.amazonaws.com` (`amazonaws.com.cn` in
  China), its FIPS endpoint (`dynamodb-fips.<region>`), an account's
  (`<account>.ddb.<region>`), or a VPC endpoint of DynamoDB
  (`vpce-<id>.dynamodb.<region>.vpce.amazonaws.com`, regional or zonal),
  over `https` on its own port. Any other is refused on the endpoint's
  field, so the role's signed requests and session token go to AWS
  alone. In a partition whose endpoints Novi does not know, sign in with
  an access key.

**What Novi keeps of AWS's words.** None: an error kept on the source,
logged, or shown names what Novi asked and what to check, and the status
AWS answered with. The credentials Novi holds that the form does not
(the server's own, a role's session: its key ID, secret, and session
token) are taken out of anything kept as the form's secrets are.

**Who sees what.** Novi reads every item of every table read, and
everyone Novi lets see this data source sees all of it. IAM's
fine-grained conditions (`dynamodb:LeadingKeys`) do not carry over.
Decide who sees what with Novi's grants and row policies.

**The tables.** Each table becomes a table of the copy, under its
DynamoDB name (made one SQL can use, with DynamoDB's kept as its label),
keyed by its partition and sort keys. Its columns are the attributes its
items hold, found anew at each sync: a new attribute arrives as a
column, and one no item holds any more goes.

| An attribute holding | Becomes |
| --- | --- |
| Strings | Text |
| Numbers | A whole number when every value is whole and has at most 18 digits; a decimal when they fit 38 digits together; otherwise text, each number as DynamoDB wrote it |
| Booleans | True or false |
| Lists, maps, and sets | JSON |
| Binary | Text saying its size (`<512 bytes>`): Novi does not copy binary data. A binary key is written in base64. |
| Several of these, in different items | Text, each value as it reads |

**JSON.** A list or a map is kept as JSON. The query builder shows it as
text and offers no filter on what is inside it; a native question can
read into it with DuckDB's JSON functions:
`SELECT lines->>'$[0].sku' FROM orders`.

**Splitting a table.** A table that holds several kinds of item (a
single-table design: customers, orders, and their lines, told apart by
an attribute such as `type`) can be split by that attribute: `AppData:
type` makes a table of each of its values (`AppData customer`,
`AppData order`), each with the items of that kind and the attributes
they hold, and `AppData without type` for items without one. A table
splits into at most 100; a sync that would make more stops, saying so.
It cannot be split by its key. A column takes the type the whole table
gives it: an attribute that is a number in one kind of item and text in
another is text in both. Items are split by the value as text, so the
number `1` and the text `"1"` are in one table. A value that is empty or
only spaces is shown as `(blank)`, a long one cut to 60 characters, and
two that would read alike (`orders` and `Orders`, or an item whose type is
the text `without type`) are numbered: `AppData orders (2)`. Each table
keeps its name from one sync to the next by its value, and every item
read is in one of them: a sync that would leave one out stops, keeping
the copy before.

**What a sync reads.** Every sync reads each table whole, by a parallel
`Scan` (up to 8 segments, for a large table), and replaces the table's
copy when the read ends: an item deleted is gone from the copy, and from
its file, at the next sync, whose copy begins empty. A scan is not a
snapshot: an item changed while it runs may be read before or after the
change. Reads are eventually consistent, half the cost of strongly
consistent ones.

**What it costs.** A scan spends a read unit for each 8 KB it reads. A
table of 1 GB costs about 131,000 read units a sync, about 3.1 million a
day at hourly syncs, and takes about 22 minutes at 100 read units a
second. Testing the connection says what a sync of the tables chosen
costs and how long it takes, by DynamoDB's own count of their size,
which it updates about every six hours. A sync that has not finished a
day after it began ends "Sync did not finish", so a table read at 100 a
second should be under about 60 GB; raise the read units a second, or
sync less often, for more.

**When DynamoDB asks Novi to wait.** When DynamoDB refuses a read for
throughput (`ProvisionedThroughputExceededException`,
`ThrottlingException`, `RequestLimitExceeded`) or fails inside
(`InternalServerError`), Novi waits and asks again; a long wait stops
the sync, and the next goes on from the last page written. The AWS SDK's
own retries are off, so the two never multiply. The automatic read
units keep a provisioned table's applications four fifths of its
capacity.

**Reaching it.** Novi's server must reach `dynamodb.<region>.amazonaws.com`
(`amazonaws.com.cn` in China), and `sts.<region>.amazonaws.com` to
assume a role, over HTTPS; add them to `NOVI_ALLOWED_HOSTS` where the
operator limits hosts. A VPC endpoint is a private address, so it must
be named there too. Only the SDK's credential chain reaches the
metadata service, and only with the server's own role.

**The server's AWS settings do not change Novi's requests.** The region,
the endpoint, the credentials, retries, the signing, and the user agent
come from the source's form and Novi alone: whatever the server's
environment or `~/.aws` set (`AWS_REGION`, `AWS_ENDPOINT_URL`,
`AWS_PROFILE`, `AWS_SDK_UA_APP_ID`, `AWS_MAX_ATTEMPTS`,
`auth_scheme_preference`, FIPS or dual-stack endpoints, a Lambda trace
id, and the rest), a request is the same, header for header. With an
access key, no file of `~/.aws` is opened.

**Memory.** A sync holds at most a page of each segment (DynamoDB's
pages are at most 1 MB), and its copy's writer uses at most 64 MB, more
for a table of many attributes: an item bringing 2,000 new attributes
at once costs the server about 250 MB more, for a second. Against the stand-in, a sync of a table
of a million small items (20 MB) and one of 50,000 items of 100
attributes in four shapes (58 MB, 296 columns) took 14 seconds with
Node's heap held to 96 MB, and the server held 226 MB more than before.

**Its limits.** A table of more than 2,000 attributes is refused, naming
it, before any of them is added; so is a page of more items than Novi asked for, or of more than
16 MB, and a scan that leads back to where it was. Copies are kept, and
held to the disk, as Azure DevOps Boards' are.

#### Trying it against a table

With the SDK's credentials in the environment, of an identity that may
describe and scan a table you may read:

```sh
NOVI_TEST_DYNAMODB_REGION=eu-west-1 \
NOVI_TEST_DYNAMODB_TABLE=Orders \
AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
pnpm --filter @novi/connectors exec vitest run test/dynamodb.live.test.ts
```

`AWS_SESSION_TOKEN` too, for temporary credentials.
`NOVI_TEST_DYNAMODB_SPLIT` names an attribute to split the table by;
`NOVI_TEST_DYNAMODB_CEILING`, the read units a second (100 by default).
It tests the connection, copies the table into a temporary folder,
stops after two batches and goes on, syncs again, checks every key is
copied once, and prints how long each took, the requests sent, the read
units spent, and the copy's size. It changes nothing in the account, and
a sync of a large table spends read units: choose a small one first.

## Single sign-on

People can sign in with an account they have elsewhere:

| Through | For |
| --- | --- |
| [OpenID Connect](#setting-up-a-provider) | Okta, Microsoft Entra ID, Google, Keycloak, Auth0, and any other that follows the standard |
| [SAML 2.0](#saml) | AD FS, and any provider an organization has that speaks it and not OpenID Connect |
| [A directory (LDAP)](#a-directory-ldap) | Active Directory, OpenLDAP, FreeIPA, 389 Directory Server: people type their name and password on Novi's own page |
| [A proxy header](#behind-a-proxy-that-signs-people-in) | A proxy in front of Novi that has already signed people in |

Where OpenID Connect is to be had, choose it. People's passwords then
never pass through Novi, and the provider's own second step protects them,
as with SAML; and it needs less setting up than SAML, and its keys change
without anyone doing anything here.
[Architecture: Sign-in](architecture.md#sign-in) says what Novi checks and
who gets in.

### Setting up a provider

These are the steps for OpenID Connect; [SAML](#saml) differs in the
first three.

1. In Novi: **Admin → Sign-in → Add a provider → OpenID Connect**. Copy the
   **Callback address** at the top (`<NOVI_SITE_URL>/auth/oidc/callback`; later
   providers get `oidc-2` and on).
2. At the provider: register a web application (a confidential client,
   with a secret) whose redirect address is exactly that callback address.
   [Common providers](#common-providers) says what each calls these, and how
   it sends groups.
3. In Novi: a name people will recognize ("Continue with Acme ID"), the
   **Issuer**, the **Client ID**, and the **Client secret**. The **Scopes**,
   under **Advanced options**, are `openid email profile` unless the provider
   needs another (Okta's `groups`). **Check** reads what the provider
   publishes and says what is wrong. **Add provider**.
4. **Who gets an account**: no one new, people with a verified address at
   the domains you name, or anyone the provider signs in. **People who
   have an account here sign in to it** joins existing accounts by a
   verified address at those domains: turn it on to move people who began
   with passwords or invitations. **Addresses at these domains are the
   provider's own** takes its addresses there as verified when it does
   not say (see [Verified addresses](#common-providers)). **Sign in again
   after** is how long a sign-in through it lasts (a week by default).
5. **Try it**: sign in at the provider; Novi shows who it said you are,
   every claim it sent, and what it would do, and changes nothing. Map a
   claim's value to a group, or a claim to an attribute, from there, and
   **Save changes**. What it shows is gone when you leave the page.
6. **Turn on**. Until then a provider is off, and nobody can use it. The
   sign-in page now offers "Continue with" the provider.

Someone whose address has an account here already is refused until **People
who have an account here sign in to it** is on: an address alone never opens
an account. The address must also be at a domain you name, and
[verified](#common-providers).

Signing out of Novi does not sign anyone out of the provider.

The client secret is not shown again once saved. Leave it alone to keep
it, or choose **Replace** to enter another. If the form asks for it again,
Novi's own secret key was replaced and the saved one cannot be read.

What the provider says of a person can decide more, at each sign-in
through it:

| Setting | Does |
| --- | --- |
| **Require a claim** | Lets in only people whose token holds a value: `hd` with your domain, at Google. |
| **Groups from claims** | Puts people in a group while a claim holds a value (`groups` holding `sales`), and takes them out when it does not. They cannot be removed from it in Novi. Groups an administrator gave are kept. The last administrator is not taken out of Administrators. |
| **Attributes from claims** | Sets a person's attribute from a claim, and removes it when the claim is gone. [Row policies](guide/admin/permissions.md#limit-the-rows) read attributes, so this decides which rows they see. |

### A directory (LDAP)

1. In the directory: make an account for Novi that can only read people
   (the attributes below) and groups, with a password that does not
   expire unnoticed. Novi finds people as this account; it needs no right
   to anyone's password.
2. In Novi: **Admin → Sign-in → Add a provider → LDAP**, with a name
   people will recognize and the settings below. **Check** connects,
   signs in as Novi's account, and looks for someone who could sign in.
3. **Who gets an account** is as for
   [every provider](#setting-up-a-provider). A directory does not say
   whether an address is verified, so for "people with a verified address
   at these domains", and to join the accounts people have here, turn on
   **Addresses at these domains are the provider's own**. That trusts
   whoever can change the address of an entry in the directory: where
   people can change their own, leave it off.
4. **Try it** with a name and a password: Novi shows the claims, the
   groups among them, and what it would do. Map groups from there: a
   group is its whole distinguished name
   (`cn=analysts,ou=groups,dc=example,dc=com`).
5. **Turn on**. The sign-in page asks for a name and a password under the
   provider's name.

| Setting | Holds |
| --- | --- |
| Server | The host's name, as its certificate has it. One server; for several, a name that leads to whichever is up, and that each one's certificate holds. |
| Connection security | **TLS from the start** (port 636), or **Require STARTTLS** (port 389, encrypted before anything is sent). **Not encrypted** lets anyone on the network between read everyone's password. |
| CA certificate | Under Advanced options: the certificate of the authority that signed the server's, when it is your own. Empty trusts the usual public ones. |
| Find people as | Novi's account and its password. **No one (anonymous)** only where the directory lets anyone search. |
| Search base | Where people are. Only entries under it can sign in. |
| People sign in with | The attributes a typed name may be the value of, up to five. Each name must be one person's: a name two entries have signs neither in. |
| Identified by | The id that stays a person's when their name or address changes. It does not change while anyone signs in through the provider. |
| Only entries matching | Under Advanced options: a filter that narrows who can sign in, such as `(objectClass=person)`. |
| Name attribute, Email attribute | Under Advanced options: `cn` and `mail` unless yours are others. |
| Wrong passwords in a row | Under Advanced options: 4. See [below](#wrong-passwords). |
| Read groups from | **The person's entry** (`memberOf`), or **Groups that list the person**, found under a search base of their own. **Include the groups those groups are in** follows them up. A person in more than 1,000 is refused: narrow the search base. |

| Directory | People sign in with | Identified by | Groups |
| --- | --- | --- | --- |
| Active Directory | `sAMAccountName, userPrincipalName` | `objectGUID` | `memberOf`, which holds neither a person's primary group (Domain Users) nor the groups their groups are in: turn on the nested ones if you map those. Another domain of the forest is another provider. |
| OpenLDAP | `uid` | `entryUUID` | `memberOf` where the server keeps it (its memberof overlay); otherwise the groups that list the person, by `member`, `uniqueMember`, or `memberUid`. |
| FreeIPA | `uid` | `ipaUniqueID` | `memberOf`, which holds nested groups already. |
| 389 Directory Server | `uid` | `nsUniqueId` | `memberOf` where its MemberOf plug-in is on; otherwise the groups that list the person. |

These are the directories' documented attributes; **Check** and **Try it**
say what yours gives.

#### Wrong passwords

A directory usually locks an account after some wrong passwords in a row,
everywhere the account is used. So that nobody can lock people out of it
from Novi's sign-in page, Novi stops first: after **Wrong passwords in a
row** for one person, however their name was typed, it sends none of
theirs on until 30 minutes have gone by without one. Until then their right
password is answered as a wrong one. The activity log notes it, for
someone who has an account here.

- Set it below the directory's own number, by one or two, since people
  also mistype elsewhere.
- Have the directory forget wrong passwords within 30 minutes (Active
  Directory's "Reset account lockout counter after"). One that keeps them
  longer, or until a right one, can still be filled a few at a time by
  someone who comes back every half hour.
- The number is each provider's own. The 30 minutes are the same for all.

Someone the directory itself has locked reads the same answer as after a
wrong password, for as long as it keeps them locked: it asks them to wait
half an hour, and then to ask an administrator. Look at their account in
the directory, and unlock it there. What follows depends on how the
directory answers for a locked account:

| Its answer | **Try it** says | Once unlocked, the right password |
| --- | --- | --- |
| Says that the account is locked, or refuses it by a rule (OpenLDAP's ppolicy overlay with `ppolicy_use_lockout`; 389 Directory Server where it does so) | The directory refused them without judging the password | Signs them in at once: Novi counted nothing meanwhile. |
| The same as for a wrong password (Active Directory; OpenLDAP without that setting) | The directory did not take the password | Signs them in at once, unless their tries used up **Wrong passwords in a row**. Then it does 30 minutes after the last one Novi sent on. |

#### Passwords to change

Novi signs no one in with a password the directory says must be changed
first, one an administrator has just reset or one that has expired, and
tells them to change it in the directory. It hears so from directories
that answer the password policy control (OpenLDAP's ppolicy overlay, 389
Directory Server). Active Directory refuses such a password as it does a
wrong one, so there the sign-in page says that the name or the password is
not right.

The same goes for the account Novi finds people as: give it a password
that does not expire, or renew it in both places in time.

#### When it does not work

The sign-in page says only that the name or the password is not right.
**Check** and **Try it** say why:

| What it says is about | Look at |
| --- | --- |
| The certificate | The server's name, which must be one the certificate has; your own authority's certificate under Advanced options. |
| No answer with TLS | The port, and which of the two kinds of encryption the directory takes there. |
| Passwords over an encrypted connection only | Connection security. |
| A host Novi may not connect to | `NOVI_ALLOWED_HOSTS`, which must hold the directory's host too. |
| Another server it sends Novi to | A referral, which Novi does not follow: enter that server. |
| An id Novi's account cannot read | "Identified by", and what Novi's account may read. |

A directory that is down stops sign-in through it and nothing else.
People already signed in go on; keep an administrator with a password, or
the [recovery command](#locked-out).

### Behind a proxy that signs people in

A proxy that signs people in itself, and names each one in a header of the
requests it passes on, can sign them in to Novi.

**All of this must be true of your network first.** Otherwise anyone can
sign in as anyone.

1. **The proxy removes each header you name in Novi from every request it
   receives.** That is the person's, and those with their email, name, and
   groups, on every path, before it adds its own. Novi cannot see whether
   it does.
   (nginx's
   [`proxy_set_header`](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_set_header)
   replaces what a visitor sent, where it applies: a `location` with
   directives of its own does not inherit them.) Where anything on the way
   takes a dash and an underscore in a header's name for the same, both
   spellings must go: Novi takes them for two headers, and reads the one
   named.
2. **`NOVI_SIGN_IN_PROXIES` lists that proxy's own addresses and nothing
   else.** Separate them with commas. Novi believes the header from every one of
   them: another program on that machine, another container on that
   network, or a load balancer that passes on what it is sent could name
   anyone. A small network can be listed where the proxies have it to
   themselves (`10.0.4.0/28`); one wider than a `/24`, or a `/64` for
   IPv6, stops the server at start. In Docker, give the proxy's container
   an address of its own.
3. **The address Novi sees is the proxy's.** Something in between that
   makes connections from the proxy's address, such as a gateway every
   container's traffic comes through, makes everyone the proxy.
4. **The connection from the proxy to Novi is one nobody else can read or
   write to.**
5. **Novi's port is open to the proxy alone.** A request that comes
   another way is not believed, but it does reach Novi.

`NOVI_SIGN_IN_PROXIES` and [`NOVI_TRUSTED_PROXIES`](#behind-a-proxy) say
different things, and neither stands in for the other:

| Setting | Novi takes the word of an address on it for |
| --- | --- |
| `NOVI_SIGN_IN_PROXIES` | Who a person is |
| `NOVI_TRUSTED_PROXIES` | Which address a person comes from (`X-Forwarded-For`), and nothing more |

A proxy that signs people in usually belongs on both: on the first alone,
everyone behind it shares its address in the sign-in limits and the
activity log.

**Emptying `NOVI_SIGN_IN_PROXIES` shuts out everyone who comes in only
through the proxy, administrators among them.** Once the server has
started with it empty, no one signs in through the proxy, and a session
begun through it ends at its next request.
[Tokens](#when-a-token-stops) are refused only for people with no password
in Novi and no identity at another provider that works, and only until the
list names an address again. Everyone else's tokens go on, also where
[single sign-on is required](#requiring-single-sign-on) and their password
signs them in nowhere: revoke those to stop them. Novi refuses a change
made on its own pages that would leave no administrator who can sign in;
this one it cannot refuse.

- Before you empty it, see that an administrator can sign in another
  way: through another provider, or with a password while
  [single sign-on is not required](#requiring-single-sign-on).
- If no administrator can, list the proxy again and restart, or make a
  link with the [recovery command](#locked-out). It signs its person in as
  an administrator, to turn on another provider or stop requiring single
  sign-on.

With addresses on the list, but not the proxy's, no one comes in through
it either, and their sessions end too. Novi cannot tell: it goes on
counting the provider as their way in, so their tokens work, and the
recovery command makes no one an administrator. Run it for someone who is
one.

Then set it up:

1. Have the proxy send the person's name or address in a header of its
   own (`X-Acme-User`, say): once, as one name without blanks or commas,
   on every request of theirs, those under `/api/` included. The name
   must stay the person's, and never become someone else's.
2. In Novi: **Admin → Sign-in → Add a provider → Proxy header**, with the
   header's name; and, where the proxy sends them, the headers with the
   person's email, full name, and groups (one header, separated by commas
   unless you choose otherwise). Nothing is filled in for you.
3. **Who gets an account** is as for
   [every provider](#setting-up-a-provider). The proxy does not say
   whether an address is verified: **Addresses at these domains are the
   provider's own** takes them as so.
4. Open Novi through the proxy and **Try it**: it reads the request you
   make and shows who the proxy says you are. Then **Turn on**.

| | |
| --- | --- |
| Signing in | By opening Novi. There is nothing to press. |
| Without `NOVI_SIGN_IN_PROXIES` | It cannot be turned on. One that is on signs no one in, and Novi does not count it as anyone's way in. |
| How long | While each request names the same person, and at most "Sign in again after". A request that names someone else, or no one, ends the session: someone the proxy no longer lets in is out at once. |
| Signing out | Of Novi, in that browser, until they press "Continue with" the provider. It does not sign them out of the proxy: on a shared computer, sign out there. |
| Other ways in | Go on beside it: passwords, other providers. Leave them reachable for an administrator, or keep to the [recovery command](#locked-out). |
| Agents | Use [their tokens](#agents) as ever; the header stands in for none. A proxy that asks everyone to sign in must let requests to `/mcp` with a bearer token through. |
| Public links, and unsubscribing | Are for people who may not sign in: the proxy must let `/public`, `/assets/`, `/api/v1/public/`, and `/unsubscribe` through for them to work. |

### When someone leaves

Removing someone at the provider, or in the directory, stops their next
sign-in through it, and nothing more: Novi hears of it only then. A
[proxy](#behind-a-proxy-that-signs-people-in) that no longer names them ends
their open session too, and nothing else of theirs. So also open their page
under **Admin → People** and choose **Deactivate**.

| Theirs in Novi | Removed at the provider alone | Deactivated in Novi |
| --- | --- | --- |
| Open sessions | Go on until "Sign in again after" has passed: a week, unless you set another. One through a proxy ends at the next request that does not name them. | End at once. |
| A password, or a connection to another provider | Still signs them in. | Signs them in no more. |
| [Tokens for agents](#when-a-token-stops) | Go on until they expire, reading what the person may see. | Revoked, for good. |
| Groups and attributes the provider gave | Stay as they were at their last sign-in, and decide what a session or a token sees. | Kept, and used by nothing. |
| [Emails on a schedule](#email-and-subscriptions) | Go on. | Stop, and those they made for others pause. |
| [Public links](#public-links) they published | Stay open. | Close, but not for good: they open again if the person is reactivated as an administrator, or once another chooses **Make it mine**. |

**Reactivating someone brings back more than their sign-in.** Their groups
count again, and so do the public addresses they published, for whoever kept
one. To end an address for good, choose **Stop sharing** beside it under
**Admin → Public links**, whether they come back or not.

Then look at what they knew: a data source's password, or an address of a
public link, is not theirs alone, and is changed where it was made.

### What an administrator relies on

- **Turning a provider off signs out everyone who signed in through it.**
  Deleting it does too, and removes their identities there and the
  groups and attributes it gave. Each says first how many people that
  touches and which groups, and whether it signs you out too.
- **Disconnect from Okta**, say, on a person's page, undoes a wrong
  join: their identity there goes, with what it gave them, their tokens are
  revoked (whoever it was may have made them), and their next sign-in
  through it is treated as their first: the provider's rules of who gets in
  decide again.
- Novi refuses any of these that would leave no administrator who can
  sign in, and says what to do first; so do deactivating someone, taking
  them out of Administrators, and requiring single sign-on.
- A provider's issuer and client ID (for SAML, its issuer and identifier
  attribute) do not change while anyone signs in through it: the same
  subject at another issuer is someone else. Nor do a directory's
  **Identified by** and a proxy's header with the person's name. For
  another one, add a new provider and connect people there (joining by
  verified address does it at their first sign-in).
- **Changing where a stored secret goes asks for it again.** For the client
  secret, that is a change of the issuer; for the password of Novi's
  account at a directory, one of its server, port, security, or CA
  certificate.
- An address the provider gave unverified is shown so on the People
  screen. It is a label, not the account's: an invitation for that
  address, or someone signing in with it verified, gets an account of
  their own, and Novi makes no invitation or reset link for it. Setting
  the address on their page verifies it.

### What the server must reach

With OpenID Connect Novi's server, not the browser, reads the provider's
discovery document, its keys, and its token and user information
endpoints; it connects to a directory itself. With SAML it reads only a
metadata address, when an administrator checks or saves it; signing in
goes through the browser alone.

| Setting | Effect |
| --- | --- |
| `NOVI_ALLOWED_HOSTS` | When set, list the provider's hosts too (the issuer's, and its token endpoint's when it is elsewhere; a directory's). **Check** names a host the rules refuse. |
| `NOVI_SIGN_IN_LOOPBACK_HTTP` | `true` allows a provider at `localhost` or a loopback address over plain `http`, for trying a provider on the same machine; a name that resolves to a loopback address is refused. Anywhere else a provider's addresses are `https`. |

A provider that redirects its discovery document elsewhere is refused:
enter the issuer it names in that document.

### Common providers

For OpenID Connect; [SAML's](#common-saml-providers) are apart.

| Provider | Issuer | Register the callback as | Groups |
| --- | --- | --- | --- |
| Okta | `https://<org>.okta.com`, or a custom authorization server's (`https://<org>.okta.com/oauth2/default`) | An OIDC web app's sign-in redirect URI | Add a groups claim to the app (the org server, with the `groups` scope added to Novi's scopes) or to the authorization server's claims; it holds group names, in `groups` unless you name it otherwise. |
| Microsoft Entra ID | `https://login.microsoftonline.com/<tenant-id>/v2.0` | An app registration's redirect URI, platform "Web"; the secret under "Certificates & secrets" | Token configuration → "Add groups claim": `groups` holds group object IDs, not names; app roles arrive in `roles`. |
| Google | `https://accounts.google.com` | An OAuth client of type "Web application", authorized redirect URI | None in the token. Workspace accounts carry `hd`, their domain: require the claim `hd` with your domain. |
| Keycloak | `https://<host>/realms/<realm>` | A client with client authentication on; valid redirect URI | Add a "Group Membership" mapper to the client's dedicated scope with the claim name `groups` and "Full group path" off; realm roles are under `realm_access`, so map them with a "User Realm Role" mapper to a top-level claim such as `roles`. |
| Auth0 | `https://<your Auth0 domain>/`, with its trailing slash, as its discovery document names it | A "Regular Web Application"'s allowed callback URL | Add them in an Action as a namespaced claim (`https://example.com/roles`); Novi takes any claim name. |

- Novi reads top-level claims only. A value nested in an object (as
  Keycloak's `realm_access.roles`) is shown by **Try it** but cannot be
  mapped: have the provider put it in a claim of its own.
- **Verified addresses.** Joining existing accounts and "people with a
  verified address at these domains" need the address verified: the
  provider says so (`email_verified`), or you turn on **Addresses at these
  domains are the provider's own**. Entra ID never says, so with it name
  your domains and turn that on, and limit sign-in at Entra ID
  (assignment required on the enterprise app) or by a required claim such
  as `tid`. Turning it on trusts whoever can set an address at the
  provider (its administrators; at some providers, the people themselves)
  to sign in as that address's account here. With "anyone the provider
  signs in" and no vouching, an address the provider does not verify is
  kept as unverified and opens no existing account.
- Group mappings name a value exactly as the claim holds it: Entra ID's
  group object IDs, Keycloak's names without a leading `/`.

### SAML

`NOVI_SITE_URL` must be `https`: the provider's page posts the answer to
Novi from another site, and browsers send Novi's cookie with that only
over HTTPS. Until it is, a SAML provider can be saved but not turned on or
tried. (Trying it on one machine works over `http` with
`NOVI_SIGN_IN_LOOPBACK_HTTP=true` where Novi and the provider are both at
`localhost`, or both at `127.0.0.1`.) One already on signs nobody in while
Novi's address or that setting does not allow it, and is offered to nobody.

1. In Novi: **Admin → Sign-in → Add a provider → SAML**. At the top are the
   two values to register: the **Assertion consumer service address**
   (`<NOVI_SITE_URL>/auth/saml/callback`; later providers get `saml-2` and
   on) and the **Entity ID, and metadata address**, where Novi's own
   metadata is, for a provider that reads it.
2. At the provider: register an application with both, exactly. Have it
   sign the assertion itself, with RSA and SHA-256; signing the
   response as well does no harm, and signing the response alone signs
   nobody in. Have it not encrypt the assertion, nor the name ID or an
   attribute in it, and not ask for signed requests, which Novi does not
   send. Have it send the person's name, one email address, and a name ID
   that never changes for a person.
3. In Novi: a name, and the provider's settings: **Read its metadata at an
   address**, **Read its metadata, pasted**, or **As entered here** with its
   sign-on address, issuer, and signing certificates. **Check**, then **Add
   provider**: what the metadata said is now in the form. Where **Check**
   says that the metadata asks for signed requests, have the provider take
   unsigned ones from Novi; the provider can be added meanwhile, and **Try
   it** shows whether it does.
4. Who gets an account, trying it, and turning it on are as in
   [Setting up a provider](#setting-up-a-provider), from step 4. SAML has
   no way to say an address is verified, so joining existing accounts and
   "people with a verified address at these domains" need **Addresses at
   these domains are the provider's own** (see
   [Verified addresses](#common-providers)). The attributes it sends are
   the claims to map.

| Under Advanced options | Is |
| --- | --- |
| Email attribute, Name attribute | The attributes that hold them, by their exact names, where Novi does not find them itself. It knows `email`, `mail`, `displayName`, `givenName` with `surname`, and the names Entra ID and AD FS give theirs. |
| Identifier attribute | An attribute that identifies a person instead of the name ID, for a provider whose name ID is an address or changes. It does not change while anyone signs in through the provider. |
| People can start at the provider | Off by default: someone who opens Novi from a tile at the provider is told to choose the provider on Novi's sign-in page. On, they are signed in at once. Then anyone who can sign in at the provider can have another person's browser sign in to Novi as them, and what that person does is done in the wrong account; turn it on only if people need the tile. Without it, have the tile open Novi's address. |

**A new certificate.** Novi keeps the certificates it read and does not
look again. When the provider announces a new one, add it beside the old
one in **Signing certificate** (up to ten, each whole, and nothing else in
the field), or read the metadata again once it names both; take the old
one out after the change. If the provider changed first, sign-ins stop,
and **Try it** says so.

**Signing out of Novi ends Novi's session alone.** There is no single
logout: signing out at the provider leaves Novi's session until **Sign in
again after**, or until the instant the provider's answer said its own
session ends (`SessionNotOnOrAfter`), whichever comes first.

**Why an answer is refused is told to administrators.** The person is told
only that Novi could not trust it. **Try it** says which check it did not pass and what to
change, and the server's log names it (`problem`).

### Common SAML providers

These steps follow each provider's documentation as of December 2026 and
have not been followed against the real services. The names of screens
may differ.

| Provider | Register Novi | Metadata for Novi | Name ID and attributes |
| --- | --- | --- | --- |
| Okta | Applications → Create App Integration → SAML 2.0. "Single sign-on URL": the assertion consumer service address, with "Use this for Recipient URL and Destination URL" on. "Audience URI (SP Entity ID)": the entity ID. Under Advanced Settings have "Assertion Signature" signed, and leave "Assertion Encryption" off. | The application's "Sign On" tab: "Metadata URL", or under SAML Signing Certificates the SHA-2 one's "View IdP metadata". | The name ID is the application username. Attribute statements such as `email` = `user.email` and `displayName` = `user.displayName`; a group attribute statement named `groups` with a filter. |
| Microsoft Entra ID | An enterprise application → "Single sign-on" → "SAML" → Basic SAML Configuration. "Identifier (Entity ID)" and "Reply URL (ACS URL)" as shown in Novi. Under the SAML signing certificate's advanced settings, "Signing Option" is *Sign SAML assertion* or *Sign SAML response and assertion*, with SHA-256. Leave token encryption unset. | "App Federation Metadata Url". | The name ID is the user principal name, which can change: under Attributes & Claims set "Unique User Identifier" to `user.objectid`, with the format "Persistent". A group claim arrives as `http://schemas.microsoft.com/ws/2008/06/identity/claims/groups`, with group object IDs. |
| Google Workspace | Admin console → Apps → Web and mobile apps → Add app → "Add custom SAML app". "ACS URL" and "Entity ID" as shown in Novi. Leave "Signed response" off, as it is at first: the assertion is what is signed then. Then turn the app on for the people who may use it. | "Download the IdP metadata" and paste it: there is no address. | The name ID is the primary email by default; choose an attribute that stays the same if you keep one. Add mappings to `email`, `givenName`, and `surname`; under Group membership name the app attribute `groups`. |
| Keycloak | A client of type SAML whose "client ID" is the entity ID, with the assertion consumer service address under "Valid redirect URIs". Turn "Client signature required" off (it is on for a new client), "Sign assertions" on ("Sign documents" alone is not enough), and "Encrypt assertions" off. | `https://<host>/realms/<realm>/protocol/saml/descriptor`. | "Name ID format" persistent, with "Force name ID format" on. Mappers for `email` and the name; a group list mapper named `groups` with "Full group path" off. |
| AD FS | Add a relying party trust, importing its data from Novi's metadata address, or entering the entity ID and the assertion consumer service address (SAML 2.0 WebSSO). The trust's `SamlResponseSignature` (`Set-AdfsRelyingPartyTrust`) is `AssertionOnly` or `MessageAndAssertion`, not `MessageOnly`. Set no encryption certificate. | `https://<host>/FederationMetadata/2007-06/FederationMetadata.xml`. | It sends no name ID until a claim issuance rule does: send an LDAP attribute that never changes for a person (or the primary SID) as "Name ID", and the email address, name, and groups as claims. |

An address as the name ID works, with two things to know: someone whose
address changes is someone new to Novi, and an address given to another
person signs them in as the one before.

### Requiring single sign-on

**Admin → Sign-in → Require single sign-on** turns off password sign-in,
invitation links, and reset links for everyone. It is offered to an
administrator who signed in through a provider that is on, in that
session, so they know it works. Before it turns on, it names the people
who could not sign in: they have not signed in through a provider that is
on, and none would open their account by its address. For a provider that
does not say an address is verified (no SAML provider does), that takes
**Addresses at these domains are the provider's own**. Sessions already
open go on until they end. If the provider breaks while it is required,
the recovery command still works: see [Locked out](#locked-out).

## Email and subscriptions

### Set up the relay

1. Set `NOVI_SITE_URL` to the HTTPS address people use. Check that the
   relay allows outbound connections from every Novi server. Novi tries
   the approved addresses from a single lookup in order. If you set
   `NOVI_ALLOWED_HOSTS`, include its host. A relay on the same machine
   must be named by a loopback address or `localhost`. In a container
   this means the container's own network namespace.
2. In **Admin → Subscriptions**, enter the host and port. Choose **TLS
   from the start** (often port 465) or **Require STARTTLS** (often
   587). Novi verifies the certificate and host. **Unprotected (this machine only)**
   is for a relay on the same machine. It sends even credentials in clear
   text.
3. Enter the user name and password together if required, the From
   address, and optionally a name and Reply to address. Use **Send a
   test**. A successful handoff to the relay for your own verified
   address saves the settings. Check your inbox too. A failed test
   leaves the last tested settings in use.
4. Enter the password again after changing the host, port, security or
   user name. Novi encrypts saved passwords. All servers need the same
   installation key.

Novi allows 30 seconds for lookup and connection and 30 seconds of
silence on the socket. Each message has two minutes plus one second per
32 KiB of encoded content, within the sending's overall limit.

A relay can require the From address to belong to the signed-in account.
Check its sending limits and configure authentication and signing for
your domain there. Novi omits the one-click headers when the site URL
uses HTTP. With HTTPS, allow inbound POST requests to `/unsubscribe`
and have the relay include both list headers in its DKIM signature.
Keep query strings and request
bodies out of proxy logs. The one-click POST contains a bearer secret
and links to reports can include sensitive filter values.

### Choose what leaves Novi

Choose **Subscribe** in the **More** menu of a saved question or a
dashboard. It is there once a test was sent. Check the tab and filters before saving. Anyone who can open
the item may subscribe themselves. Editors may choose other people and
groups by the start of a name. Editors can name people who share a
group with them other than Everyone. They can name their own groups
and groups named in the collection's audience. Administrators may
choose any active person or group. Membership is read at sending time,
once per active person even if groups overlap. Remove unavailable
recipients when editing. If a tab is gone, choose another tab or the
whole dashboard when no tabs remain. Review each unavailable filter
before removing it. The report can include more rows without it. Saving
asks once when a filter that had a value is left without one.

An address entered by an administrator reserves it for account sign-in
and recovery. Reports and test messages also require use of that address
at setup, invitation acceptance or password sign-in, or a matching
address from sign-in through a provider that Novi trusts. Confirmation
establishes account use. It does not prove who controls the mailbox.
A provider's unverified address alone is insufficient. A replacement address waits
for fresh evidence. Saving a changed address ends an outstanding
invitation. Choose **New invitation link** on that person's page to
issue one for the new address. Someone who has a password signs in again.
The page keeps the one that applies in view after saving. A password
reset or recovery link alone does not confirm a replacement address.

When upgrading, have people with existing accounts sign in again.
Invitation records do not store the address at issuance. If an address
may have changed while an invitation was pending, issue a new link
before enabling delivery. This invalidates the outstanding link.

Each person gets their own view of the live item as it is read for
them. Edits between recipients can appear in later copies. The relay
and mailbox receive the recipient's address, item name and filter values, the
owner's name, card text, inline chart pictures, table excerpts, links
and any requested CSV. The CSV can contain all the rows they may
download. A file over a limit is omitted with a note. A chart whose text
is outside the packaged fonts travels as a table that says so, with the
chart's title, description and columns. A card and its chart both keep
their names, and a name they share is said once. Wide tables show an
excerpt. Pivots repeat the row label beside each set of measures and
keep the totals. Open the item in Novi to see omitted rows or values.
No remote image or tracking request is needed to open the message. A forwarded copy
includes the data and the link to stop receiving. Losing access later
cannot recall a copy. Opening the item in Novi requires sign-in.

Use **Account → Subscriptions** for results, changes and **Send now**.
A row names the dashboard's tab as its report does.
Administrators can manage everyone's schedules under **Admin →
Subscriptions**. **Stop** ends the subscription for everyone.
**Stop receiving** affects just that person's copy, including through a
group. The link opens a confirmation page and works signed out for
as long as the subscription and recipient remain. Changing the
installation key leaves links working because Novi looks them up by
hash. Both stop endpoints share a limit of 60 requests per minute per
network address. Only the signed-in recipient can undo the stop,
from the confirmation page or **Receive again** in Account.

### Times, outages and limits

Schedules follow the installation's report time zone. Hourly runs every
time the clock shows the chosen minute, twice in a repeated hour and
never in a gap. For daily, weekly and monthly schedules a skipped clock
time moves to the first real minute after the gap. A repeated time runs
once. A day beyond the end of the month falls on its last day.

Every time promised is sent once or recorded in Activity as not sent.
After an outage, one report or one record stands for all the times missed
together. When the item or its owner pauses delivery, Activity names the
first time passed over. Times that pass while a subscription is paused are
promised to nobody. A pause or a stop records a time that was already due
as skipped.

An edit that keeps the schedule keeps the time promised, even one that
came due a moment before: it goes at the next 30-second check, as last
saved. A new schedule first sends what was already due under the old one.
The editor says when a report is due and goes with the saved changes. If
that or the next time changes before you save, nothing is saved: the editor
shows what is so now, and you save again. A second edit before that report
starts gives it up, and Activity says so.

Saving a different report time zone settles any time already due in the
old zone. The next time is the first in the new zone after the save.
A time crossed before the next 30-second check still counts, including
when another zone change or a sending in progress crosses it.

The save moves every schedule before it answers. With 50,000
subscriptions on PostgreSQL it took from four to fifteen seconds,
measured on a busy machine, whether or not a thousand of them were due.
Until it ends:

| What | Meanwhile |
| --- | --- |
| Creating a subscription | Waits for the save. |
| Changing one, **Send now**, handing over its next copy and recording the end of its sending | Waits once the save has reached it. The save goes through them 500 at a time. |
| Times that come due | The save queues them, or the first check after it does. |
| Lists, questions and dashboards | Go on. |

The embedded database does one thing at a time, so there the whole server
waits. If any part of the save fails, nothing is changed. The settings
page keeps what was entered and shows the error, and reports keep the old
zone and their times. Save again.

| Limit | What to do |
| --- | --- |
| 25 subscriptions per owner | Stop an unused schedule first. |
| 10 reports an hour sent by hand per person | Wait as long as **Send now** says. Schedules go on. |
| 100 distinct recipients per subscription | Choose fewer people or smaller groups. |
| 20 cards per dashboard tab sent | Split the dashboard into tabs. |
| 120 places per minute across all servers, including tests | Stagger times to suit this and the relay's own limit. |
| 15 minutes per sending from its first start | Reduce the number of recipients or questions. |
| 15 seconds per drawing, and a minute before it for a server that starts drawing | A drawing that passes either ends its worker. The other parts can still go with a notice. |
| 10 displayed rows per table or pivot | Follow the link to see more. |
| 10 MiB per encoded message | The first part that will not fit ends collection. A note replaces it and says when the rest is left out too. Check the relay’s own message limit. |
| 5 MiB per question CSV before transfer encoding | Narrow the filters. The installation's download limits also apply. |

If no server runs at a due time, Novi catches up once when the most
recent time is less than six hours old. An older time is recorded as
missed. If a sending is still running, the next is recorded as skipped.
The worker records overlaps before releasing the schedule, even if no
server polled while the sending ran. Waiting for a worker uses the
six-hour grace period. Two sendings can run on each server beside other
background work. A sending rotates the starting recipient and waits
for room in the next minute, within its 15 minutes.

The minute counts places, not messages. A copy takes its place before
its report is read, so a long reading holds one, and a relay sees at most
as many messages as places were taken. A copy that is not handed to the
relay gives its place back.

Allow for up to two drawing workers per server, each with a 192 MiB
JavaScript old-generation limit, beside the server heap. Native drawing
buffers, images, attachments and other heap regions use extra memory.
Each distinct answer costs a statement at the source, even when the same
dashboard goes to everyone. Different row policies can produce one per
person. A CSV may need another statement. On a source with one statement
slot, an interactive question can wait for a running report statement.
If the question spends its 15-second wait allowance before getting a
turn, Novi asks the person to try again. Preparation and other waits
share that allowance. Use more slots where the source can support them,
or stagger reports.

An inactive owner or an item in the trash pauses delivery until the
cause ends. Deleting the item for good, or removing its owner for good,
ends the subscription. Five consecutive sendings that reach nobody because of
a broken definition, a failed query or chart, an audience over the
limit, a delivery fault or a timeout pause the subscription. Follow the
advice beside the result and choose **Resume**. An unanswered handoff can
count even if it arrived.

Account shows an owner the totals and what they can mend. Admin and
Activity give administrators the whole result. A report that reached
everyone is "Sent", with its counts in Activity:

| Result in Admin | What happened | What to do | Counts toward the pause |
| --- | --- | --- | --- |
| Could not open the item | The person may not see it, or none of its questions. | Nothing, or give them access. | No |
| Stopped receiving | They used their link or Account. | Nothing. Only they can undo it. | No |
| No confirmed destination | Their address has not been used to sign in. | [Confirm it](#choose-what-leaves-novi). | No |
| The item or access to it changed while being prepared | Three readings each met a change before they were handed over. What was read is discarded. | Send again once the edits are done. | No |
| Novi’s database was busy | The handoff met other changes to the same rows in each of three tries. Nothing went to the relay. | Send again. If it repeats, look at the load on Novi’s own database. | No |
| More than 100 recipients | Its groups grew. Whoever got a copy before that is counted first. Nobody else is read for, and no total is given. | The owner chooses a smaller group before the next one. | Only when nobody got a copy |
| No longer matches the item, a question could not run, a chart could not be drawn | Every fault met is named, whichever card had it. | Follow the advice beside the result. | Yes |
| Not reached | The relay refused the message. | Check the relay and the address. | Yes |
| Not confirmed | The relay never answered, or the server was lost with the message on its way. It may have arrived. | Ask the reader before sending again. | Yes |
| Sending stopped before it finished | Three tries were cut short, by a lost server or by Novi’s own database. | Send again only if the result says to. Otherwise some have their copy, and would get another. | Only when nobody got a copy |

Owners see the same totals for a stop, an unconfirmed destination and lack
of access, and nothing that tells them apart. Totals count active
people once, so they can reveal a group's size or how much two groups
overlap. Activity records counts for the
original item and requester even if the subscription changed or ended.

A result of "Sent" means the relay accepted the message. If its final reply never
arrives, Novi retries once with the same Message-ID, which allows one
possible duplicate to reduce the chance of missing a report. An unconfirmed
message may have arrived. Sending again manually may produce duplicates.
Novi reuses one connection for the sending while the relay keeps it open.

Once the relay answers, Novi records it before it goes on to the next
reader, and keeps trying while its own database cannot take the write.

A server that takes over a job goes on with the readers who have no copy,
and with a copy the first server recorded as not taken or not answered. A
copy that was on its way when the first server was lost may have arrived.
It is not sent again, and the result says it was not confirmed.

## Public links

**Admin → Public links** controls sharing. It starts off. Turning it off
makes every public address unusable on every server. Turning it back on
reopens links still eligible. **Stop sharing** permanently revokes one
address. It cannot recall data someone has already seen or copied.

Before turning it on, use HTTPS and check what your reverse proxy records.
Keep `X-Novi-Link`, request and response bodies and clipboard contents out
of logs. Configure [trusted proxies](#behind-a-proxy) so visitors have
separate address limits. Treat the entire address, including everything
after `#`, like a password. It can survive in browser history, screenshots
and messages.

1. In **Share → Public links**, choose **Make a link**. The review says
   what visitors can change, which cards are left out and why, and which
   need care: a dashboard, a question, or data that not everyone in Novi
   can see all of, single rows, and SQL. Open **What this link shows** to check every destination, column and
   question, including the SQL and questions used as sources. Check this
   even when taking over a link without changes. Check each filter’s kind,
   comparison, defaults and where it applies on each card. A SQL field
   filter needs the same comparison as the dashboard filter. Check whether a value is
   required or several are allowed, and read the fixed choices or the
   fields that supply them. Look for the calculation or join path beside a
   field and the source or card when names match. A card that could be
   taken for another is marked with its place on the dashboard. For SQL, check the text and each variable’s field, type,
   comparison and default. Check every value used for the review before
   confirming. On replacement, compare the old and proposed queries.
   Anyone with the address can see answers as the publisher and change
   every filter. A filter or its default is never an access rule. Check
   text, links and SQL carefully. SQL may read any table at its source.
   Public maps use country outlines. Visitors receive no street map
   settings and their browsers make no requests to the tile service.
2. Label each audience separately: the label is yours to change, and
   visitors do not see it. Optionally choose an end day. The
   link stops at the start of that day in UTC. Enter a complete future
   day or clear the field for no end. **Copy**, beside the link here and
   in **Admin → Public links**, gives its address, again whenever you need
   it. [Who can read the addresses](#who-can-read-the-addresses).
3. Edits stay private until **Publish changes**. Share marks a link as
   changed when the review would show a difference, including when a
   card can be included again or must be left out. New rows can appear
   immediately. “All fields” and `SELECT *` show only approved names.
   A name that returns or is reused can show different values immediately.
   Review the names added to every question before publishing again. Opening Share does not run SQL. Choose **Review SQL columns**
   to check for changes at a source even when nobody edited the question.
   Review and publication each run SQL for up to one row. A summary
   may still read the whole table. Supply required values without defaults
   when asked. Check the values shown before publishing. Visitors choose
   their own values and see only results with approved names. A failed
   review leaves the address unchanged. Check the SQL and variables or
   retry an interrupted review. A missing or ambiguous output may keep
   a question from answering.
   Run the SQL question again after a change to its output types.
   The published queries still read live sources. A cached answer can be reused for 1 minute
   (default), 5 minutes, 15 minutes or 1 hour, under **Advanced options**. The selection applies even
   to a source whose ordinary caching is off. It is a reuse period on
   request, not a timer that refreshes a screen. Normal eviction and
   installation-wide limits still apply.
4. Check **Admin → Public links** for usage by UTC day and the publisher.
   Trashing the item, disabling the publisher or removing administrator
   access suspends the link. Restoring access can reopen it.
   **Make it mine** publishes the current version as you at the same
   address. Review what your access lets visitors see before confirming.
   Check the item, label, publisher, publication time, end date and
   reuse period before taking over or stopping an address. Match the
   reference beside the label with the one you know it by. It stays the same through replacements and also appears in
   Activity and History. It cannot open the page. If someone else
   changes the link, Novi refreshes the details and waits for you to
   confirm again.

**Upgrading an installation with public links.** Addresses without a
record of approved outputs close until reviewed. At startup Novi logs
the count of these addresses, excluding stopped and expired links.
In **Admin → Public links**, choose **Review and publish again** beside
each closed address to open its Share review. Check the columns and
publish as yourself. The address and reference stay the same.

### Who can read the addresses

An address is the one secret Novi gives again. It gives it to
administrators alone, while public links are on, for links that work.
**Stop sharing** erases it. **Admin → Activity** says each time it was given:
to whom, when, and of which link, never the address.

| If someone has | They have |
| --- | --- |
| An administrator's account | The address of every link that works. |
| A copy of the database, and the secret key | The same, for the links that worked when the copy was made. |
| A copy of the database without the key | No address. |

After either of the first two, stop the links and make new ones.

A link whose address this installation never kept has no **Copy**: it goes on
working, and to send it again you stop it and make another. One
saved with a [secret key](#what-several-servers-share) this server no longer has goes
on working too, and **Copy** says that the key is missing: add it to
`NOVI_SECRET_KEY` after the one there, or stop the link and make another.

### Framing and limits

**Sites that can frame public pages** starts blank, blocking all framing.
Enter one exact origin per line, such as `https://reports.example.org`
or `https://portal.example.org:8443`. Use at most 20, without paths,
trailing slashes or wildcards. Every ancestor of a frame must be listed.
This allows framing only. Anyone who has the address can still open it
directly. The Novi application cannot be framed.

Limits count across servers sharing the application database, per minute.
An address means one IPv4 address or an IPv6 /64.

| Requests | Limit |
| --- | ---: |
| Unusable addresses tried from one visitor address | 30 |
| Page, card and filter requests at one link from one address | 180 |
| Page, card and filter requests at one link from all addresses | 1,800 |

A refusal gives the number of seconds to wait in `Retry-After`.
All visitors at one link share one person's query limits and share of
result memory, separate from the publisher. A page asks for 12 cards at a
time, those nearest the window first. If a card cannot get a turn or enough
room for its answer, the page asks for it again by itself, up to four times,
after waits that grow, and for two cards at a time from then on. Each try
counts against the limits above. After the last, or once a minute's limit
is used up, the visitor sees "Busy. Try again in a moment." and can retry.

An idle page does not check for changes. If a visitor requests a card or
filter list after the copy changes, the page loads the current copy once
and keeps choices that still fit. The copy on screen stays meanwhile,
dimmed, and takes no clicks. If the current copy cannot load or changes
again, choose **Reload**. A closed address replaces the page with a message.

## Agents

Agents (a chat app, an editor, a script) can use Novi through the Model
Context Protocol at `<NOVI_SITE_URL>/mcp`, acting for one person with what
that person may see and do, narrowed to what they allowed the token.
[Architecture: Agents](architecture.md#agents) says what they can do and
how it is decided.

### Turning them on

**Admin → Agents**. Off by default.

| Setting | Means |
| --- | --- |
| Agents may connect | Off: `/mcp`, and everything an app calls to connect to it, answers as a path that does not exist, and no one can make tokens. Tokens already made and apps already connected are kept and work again when it is on. |
| What agents may read | **Names and structure**: names, types, keys, and the shape of questions and dashboards; no rows, sample values, stored SQL, values questions filter by, text people wrote on dashboards, or descriptions. **Rows too**: query results as well, within the rows per answer and the budgets. What an agent reads leaves Novi. |
| Rows per answer | The most rows one answer holds (100 by default, at most 2,000). |
| Each token, per day; each person, per day | Tool calls, queries, rows, and data returned or kept in drafts. A person's budget counts all their tokens together, on every server. |
| Requests a minute | Each token's (300 by default) and each person's (600): whatever an agent sends counts, before anything else is done for it. Past either, it is told to wait. |
| Apps that may connect | **Known by a web address**: apps identified by a document Novi reads at that address, as most chat apps are. **That register themselves**: apps that ask Novi to know them; anything may ask, and nothing is given until a person allows it. With both off, only apps registered on this page connect. Turning one off refuses the apps already connected that way until it is on again. |
| Tokens last; at most | How long a new token lives, or an app stays connected, unless the person chooses (30 days), and the longest they may choose (90). |

The same page lists everyone's tokens and connected apps, with whose each
is and when it was last used, and revokes or disconnects any of them.

**Registered apps**, on the same page, are those an administrator
registers by hand: a name, the addresses a person may be sent back to, and
whether the app proves itself with a secret (for one that runs on a server
and can keep it). Novi gives a client ID, and the secret once. Removing an
app disconnects everyone who connected it, at once.

### Making a token

**Account → New token**: a name, and what it may do beyond reading:

| Choice | Scope |
| --- | --- |
| Run queries and see rows | `data:read` (offered where agents may read rows) |
| Write SQL | `data:sql`, with the one before; only where the person may write SQL |
| Save drafts for me to open | `drafts:write` |
| Publish its drafts | `content:publish`, with the one before: into your own collection and those inside it, or into the collection the token is limited to and those inside that, where you may edit |

Under **Advanced options**: one data source, one collection (and those
inside it), and how long it lasts. Making it asks for the person's password;
someone who signs in only through a provider must have signed in within
the last 10 minutes, and signs in through it again if not. The
token is shown once, with the server's address; copy it then. **Revoke**
ends it at the agent's next request.

### When a token stops

A token is its person's standing permission: it works while they could
sign in at all.

| What happens to its person | Their tokens |
| --- | --- |
| Deactivated | Revoked, and stay so if they are reactivated. |
| [Removed for good](#removing-a-person) | Deleted. |
| No way left to sign in: no password, and no identity at a provider that works (turned off, deleted, **Disconnect**, or a proxy while [`NOVI_SIGN_IN_PROXIES` is empty](#behind-a-proxy-that-signs-people-in)) | Refused while that lasts. |
| "Disconnect from" a provider, on their page | Revoked, and stay so when they sign in again. |
| An administrator ends their sessions: **Sign out everywhere** on their page, or turning off or deleting the provider a session began through | Refused until they sign in again. |
| They sign out everywhere themselves, change their password, or set one from a reset or invitation link | Revoked, unless they uncheck **Revoke your tokens for agents too**. The audit event says how many were revoked and how many were left live. |
| Single sign-on becomes required | Go on, even for someone whose only way in was a password. To stop those, revoke them under **Admin → Agents**. |

A connected app is under every rule here too. Its connection also ends
when the app gives it up, and when something it was given is used a second
time (a code, or a refresh token already traded): two hold a copy then,
and Novi cannot tell which is the app. Activity says so, and the person
connects it again.

### Connecting an app by its address

An app that speaks the protocol and signs people in needs
`<NOVI_SITE_URL>/mcp` and nothing else. It is on **Account**, to copy.

1. The person gives the app the address. The app sends them to Novi, where
   they sign in if they are not.
2. Novi asks: which app (in its own words), where it is, where it sends them
   back to, and which of the things it asks for beyond reading it may do.
   The choices are those of [making a token](#making-a-token), and nothing
   is chosen in advance. The page says what reading gives, and how long the
   app stays connected.
3. **Allow** asks for their password, or a recent sign-in through their
   provider, and sends them back connected. **Decline** sends them back and
   keeps nothing.
4. Novi tells an app to ask for reading alone at first. When what the person
   asks of it needs more (rows, SQL, a draft), Novi tells it which, and an
   app that can ask sends them to the same page for that.

An app has one connection with a person. When it asks again, the page says
it is connected, begins with what is new, which is not chosen, and shows
what the app has now. **Allow** puts what they choose in place of the earlier
connection, which ends at once. **Decline** leaves that as it was. An app
known by a web address is the same app on every computer a person uses:
connecting it on one disconnects it on another. An app that registers itself
again is a new one to Novi: it is listed beside the earlier, which stays
connected until it runs out or they disconnect it.

**Account** lists the apps a person connected, with what each may do, when
it was connected and last used, and **Disconnect** ends one at its next
request.

| Need | Detail |
| --- | --- |
| `https` | Novi must be served over `https`, with `NOVI_SITE_URL` the address people type; plain `http` works on `localhost` alone. Elsewhere apps are told of no way to sign in, and personal tokens still work. |
| Reachable | An app that runs on someone's servers (a chat app on the web) must be able to reach `NOVI_SITE_URL` from there: `/mcp`, `/oauth/…`, and `/.well-known/…`. One on the person's computer needs only what their browser does. |
| Apps known by a web address | Novi must be able to reach that address: public, and among `NOVI_ALLOWED_HOSTS` where that is set. |
| Addresses to be sent back to | `https`, or `http` on the person's own computer (`127.0.0.1`, `[::1]`, `localhost`, on any port). An address of an app's own scheme is refused: any program can claim one. |
| How long | As a token: the person chooses, up to the administrator's longest. |
| How long Novi knows an app nobody registered by hand | A day, when nobody ever connected it. 30 days after its last connection ended, when someone did: until then they can connect it again as it is, and after that an app that registered itself has to do so again. |

What an app holds until then depends on whether it renews its access,
which it says when it makes itself known. One registered by hand is taken
to.

| App | Holds | If a copy of it is taken |
| --- | --- | --- |
| Renews its access, as most do | An access token for an hour, and what it trades for the next, which changes each time | The access token works for an hour at most. The other, used by two, ends the connection. |
| Does not | One access token for as long as it stays connected | It works until the connection ends: at the time chosen, or by **Disconnect**. |

### Connecting a client with a token

Any client that speaks the protocol over Streamable HTTP and can send a
header works: the address, and the token as a bearer token.

```sh
# Claude Code. Paste the token when asked, so that it is not in your shell's history.
printf 'Token: '; read -rs token; echo
claude mcp add --transport http novi https://novi.example.com/mcp \
  --header "Authorization: Bearer $token"
unset token
```

The client keeps the token in its own settings, for whoever can read them.
**Revoke** it in Novi when you stop using the client.

| Need | Detail |
| --- | --- |
| Protocol revisions | 2026-07-28, 2025-11-25, 2025-06-18. |
| Sessions | None: every request stands alone, so no proxy stickiness is needed. |
| Origin | A request from a web page must come from the site's own origin; other clients send none. |
| Drafts | An agent with **Save drafts for me to open** answers with a link; opening it shows the question or dashboard as unsaved changes, for the person to look over and save. A person may have 100 drafts they have not opened; a draft nobody opens for 30 days is removed. |

## Deleting for good

Nothing below can be taken back from inside Novi. A [backup](#backups)
taken before still holds what was deleted.

### The trash

Questions, dashboards, and collections that people delete go to the trash,
where they stay until someone restores them or deletes them for good. To
have the trash empty itself, set **Trash kept (days)** under **Admin →
Settings**. A new installation keeps everything.

| | |
| --- | --- |
| What goes | What was put in the trash longer ago than the days set, with everything that goes with it: cards that show it, subscriptions, public links, history, kept results. |
| When | Checked every hour, by one server at a time. A check looks at up to 5,000 things whose days are over, those that stay among them, and the next goes on where it stopped, so a full trash can take several. |
| What stays | What something outside it still needs: a question another question is built on, or one that a public link to something else shows. It goes at the first check to come by once nothing does. |
| What is recorded | One event for each thing on **Admin → Activity**, by its name, done by Novi. The server's log has the counts: "The trash was emptied." with `deleted` and `held`. |

Turning it on, or setting fewer days, asks first. A change holds from the
moment it is saved, also for an emptying under way: nothing more goes by
the days before it. What was deleted stays deleted.

### Removing a person

Deactivating someone keeps everything about them, so they can be
reactivated. To erase them:

1. If they sign in through a provider, take them out of the application
   there first. Someone the provider still lets in gets a new account at
   their next sign-in.
2. **Admin → People**, their page, **More → Deactivate**.
3. **More → Remove for good**. The dialog says which subscriptions and
   public links end with them, how many tokens other people limited to
   their personal collection alone, and how much is in that collection.
   Choose the collection its contents move to, or delete them.

| Erased | Stays |
| --- | --- |
| Name, address, password, attributes, groups, sign-in identities, sessions, tokens, drafts | What they made in shared collections, shown in its history as made by a former member |
| Their name and network addresses in Activity | The events themselves, by "Someone no longer here" |
| Their name on the queries they ran | The records of those queries, for as long as runs are kept |

You cannot remove yourself, someone who can still sign in, or, since they
cannot be deactivated, the last administrator.

Novi does not reach everything that may hold a person's name:

- Backups taken before hold everything. Let them expire by your own
  rule, and after restoring one, remove the person again.
- The server's logs can hold people's ids and network addresses. They
  are kept wherever you send them.
- What people typed: a question named after someone, a description, a
  text card. Search for the name and change it.
- Row policies and data sources may hold their address as data.
- Mail already sent, and what the mail relay kept of it.

## Behind a proxy

Novi serves plain HTTP on one port. Put a proxy or load balancer that
terminates TLS in front of it.

- Set `NOVI_SITE_URL` to the public HTTPS address. Sign-in's cookies (the
  session's, and the one that binds a sign-in through a provider to its
  browser) are then `__Host-` cookies: `Secure`, path `/`, and no
  `Domain`. A browser takes them only over HTTPS from this exact host, so
  no other host under the same parent domain can set one. The proxy must
  pass `Set-Cookie` as Novi writes it: rewriting its path or adding a
  `Domain` makes the browser drop it, and signing in stops working. Over
  plain `http` (as on a loopback address while trying Novi) the cookies
  have no prefix.
- Set `NOVI_TRUSTED_PROXIES` to the proxy's address, so sign-in limits
  count each person's own address and not the proxy's. Keep it narrow:
  anything at a trusted address can claim to be any address. It signs no
  one in: a proxy that does is listed
  [by itself](#behind-a-proxy-that-signs-people-in).
- Publish Novi's own port only where the proxy can reach it, so nothing
  goes around the proxy.
- Limit open connections per client address at the proxy. Novi sets no
  such limit. Set the proxy's own limit on request headers and its own
  deadline for receiving a body from the client. Novi leaves
  [Node's header limit](https://nodejs.org/docs/latest-v22.x/api/http.html#httpmaxheadersize)
  unchanged (16 KiB by default). At Novi, headers must arrive within
  15 seconds and the entire request within 30 seconds, checked each second.
- Let the proxy speak HTTP/2 or HTTP/3 to browsers. A dashboard opened for
  the first time asks for about fifty files, which a browser fetches six at
  a time over HTTP/1.1: far from the server, it opens in about half the
  time over HTTP/2.
- The app's scripts and styles leave Novi compressed, in the form the
  browser asks for. The API's answers do not; leave them so at the proxy:
  the length of a compressed answer that holds something secret beside
  text the request sent in can give the secret away.
- Pass each line of a run's answer (`application/x-ndjson`) on as it
  comes. A proxy that gathers lines, to compress them or not, holds back
  what is ready to show.
- Allow 4 MiB (4,194,304 bytes) per signed-in API request, including each
  upload part. Novi limits public API requests to 64 KiB, `/unsubscribe`
  to 4 KiB, a SAML provider's answer at `/auth/<slug>/callback` to
  512 KiB, `/oauth` to 16 KiB and `/mcp` to 1 MiB. Each limit applies to one body and gives
  no memory budget per session. On each server up to three upload
  receivers per person and twelve in all can run at once. Up to eight
  request bodies per agent token can be read at once.
- With [request buffering](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_request_buffering)
  that collects the whole body before forwarding it, the client has
  finished uploading before Novi sees the request. An early answer goes
  to the proxy while it may still be sending that body to Novi.
- Novi can answer early when a session has ended or a part is already
  stored. Closing immediately can lose the answer while the sender is
  still writing. After answering, each server lets up to 16 such requests
  finish at once. It discards up to 4 MiB (4,194,304 bytes) more per
  request for up to five seconds, within the original 30 seconds. A full
  group uses 16 sockets and 16 timers and can pass 64 MiB through network
  buffers. Novi keeps no copy of that input. It closes the connection on
  excess bytes or expiry and closes the next sender's connection after
  answering if all 16 places are taken. This bounds only the work after
  an early answer. It leaves the general connection limit to the proxy.
- Do not buffer responses under `/api/`. A running question answers as a
  stream, a line at a time. Novi sends a line every few seconds while a
  database works, so an idle timeout of a minute or more is enough.
- Keep the proxy's idle timeout on its connections to Novi at two minutes
  or less. Novi closes an idle connection after 130 seconds: a proxy that
  keeps one longer can send a request on it as Novi closes it, and
  answers that request with 502.

| Path | Answers |
| --- | --- |
| `/api/v1/health/live` | The process is up. |
| `/api/v1/health/ready` | Novi can serve: its database answers within 2 seconds (not while every connection of its pool is held), its schema is current, and it is not stopping. Use this one for load balancers. |

**Stopping behind a load balancer.** On `SIGTERM` a server answers not
ready at once and goes on serving for `NOVI_STOP_NOT_READY_SECONDS` (2 in
PostgreSQL mode, 0 in embedded mode, where there is no other server to
send people to); then it cuts what still runs, telling people to run it
again, and stops within 8 seconds. Set it to the time your load balancer
takes to stop sending a server people (its health check interval times
the failures it waits for), and the container's stop timeout to at least
that plus 10 seconds (30 in the compose file and the AWS template).

Four seconds after Novi stops taking work, if it has yet to finish,
it logs “Novi is still stopping.” once. Look at `waitingFor` for the
listener, job, pool or other work still open. A job is named by kind
and id, a data source pool by source id and generation. The warning
includes neither the job's contents nor a statement or its values.

## New versions

**Which version runs.** The first line a server logs names it (`Novi 0.0.0
is starting.`), whatever `NOVI_LOG_LEVEL` is, and **Admin → Settings**
shows it to administrators.

After upgrading, sync each data source to restore links through grouped
text fields that need evidence of the column’s collation.

**Check links after upgrading.** The stored links and questions stay as
saved. Novi checks each link when it is read. In **Admin → Data
model**, open each source, clear the search and schema filter, and go
through the whole table list, including further pages. Open each table
marked **Links to fix (2)**, say, and expand every field marked
**Check link**.
The field names its target and says whether a table or column is missing
or the stored values cannot be matched exactly. Repoint it or clear it,
including a link declared by the database. See [Links between tables](guide/admin/data-model.md#links-between-tables).

A question that follows an unusable link stops with a message. Run it
again after correcting the link. For a join added in the builder, choose
a pair that can match exactly or make the intended conversion in a custom
column before joining. Check that the conversion preserves identifiers.

A server serves only a database at exactly the version it was built for.
Moving to a new version is therefore a short pause, not a rolling change:
once the database moves ahead, servers of the old version report not ready
until they are replaced.

| From the moment the new version's migration… | A server of the old version… |
| --- | --- |
| begins | finishes the changes it had begun; one it begins waits for the migration. |
| commits | refuses every change it begins, and within 5 seconds answers every request to its API, `/mcp`, `/oauth`, and sign-in callbacks but `/api/v1/health/live` (the pages themselves still load) with 503: *This Novi server is waiting to be replaced and serves nothing until then. Try again in a few minutes. If it still says this, tell whoever runs Novi: the server's log says what it needs.* Readiness says the same. Anyone can read these words, so they name neither version nor schema; the log's line does (*A newer release of Novi upgraded the database; this server refuses requests.*, with both under `reason`). A sign-in through a provider that returns to it in those 5 seconds gets the same words at once. Its background work pauses: a job under way stops within 30 seconds, and a server of the new version takes it up once its lease runs out (2 minutes). |

Results Novi keeps do not outlast an upgrade that changes how they are
kept: a question reads its data source again when it is next opened, and a
run that was waiting for a result another server was handing over runs its
statement itself.

1. [Back up](#backups).
2. Drain running requests and stop every server of the older version before starting a migration
   or a server of the new version. This includes upgrades that change
   only a saved document, such as the output names reserved by a question.
   The column reservation migration rewrites what each question remembers
   of its columns, including an empty array and the names alone kept for
   SQL awaiting its first run, so a run still holding the older form
   cannot replace it. Allow room for the updated rows and database log.
   Results kept under different value checking rules are cache misses.
3. Start the new image in place of the old one. It brings its database up
   to date at startup; when several servers start together, one does it
   and the others wait.

```sh
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml up -d
```

The server's `migrate` command does the database's part alone and exits,
for setups that want it as a step with its own log and result:

```sh
docker compose -f deploy/compose.yaml run --rm novi migrate
```

**Going back.** An older version does not serve a newer database: it
refuses to start, and its log names the version the database needs (or,
for two images of one version, the database schema of each). To
return to it, restore the backup taken in step 1 and start the old image.

## Backups

Three things make an installation, and a backup has all three, taken while
no server runs so that they agree:

| | Holds | Embedded | PostgreSQL |
| --- | --- | --- | --- |
| The database | People with their password hashes, groups, questions, dashboards, permissions, public links, subscriptions, and settings; everyone's sessions, tokens for agents, and links to set a password; the passwords and tokens of data sources, sign-in providers, and the email relay, and the addresses of public links, encrypted with the secret key | In the data directory | The `db` service, or your own |
| The files | [Uploaded files](#uploaded-files) and the tables made of them, the copies of synced sources, and SQLite and DuckDB files put in the `files` folder | In the data directory | The `files` volume |
| The secret key | What opens those passwords and addresses | `secret.key` in the data directory | `NOVI_SECRET_KEY` in `deploy/.env` |

- A database dump alone is not a backup: it has no uploaded file, and
  without its key no password.
- Folders of your own are separate: `NOVI_SYNC_DIR`, when it is outside the
  data directory (keep all of it, with its `.novi-installation.json` and its
  `uploads` folder), and those in `NOVI_FILE_ROOTS`. Give a container's
  `NOVI_SYNC_DIR` a volume or a folder of the host mounted at that path:
  what a container writes anywhere else is gone when it is replaced.
- An embedded installation started with `NOVI_SECRET_KEY` set has no
  `secret.key`: the key is only in that setting. Keep it with your other
  settings.
- Keep both archives, the database's and the files', as carefully as the
  data itself: the first has what lets people in, the second the uploads
  and copies in the clear. Encrypt them, or keep them where only you can
  read them. In embedded mode one archive has both and the key too. In
  PostgreSQL mode, keep `deploy/.env` apart from the rest.
- Restore with the version that made the backup, or a later one.

### Backing up one server

Embedded mode, in a container:

```sh
docker stop -t 30 novi
docker run --rm --user root --entrypoint tar -v novi:/data -v "$PWD":/backup \
  novi -C /data -czf /backup/novi-data.tgz .
docker start novi
```

From a checkout, stop Novi and keep the whole of `apps/server/.novi`.

### Restoring one server

On the machine it was made on or another, into an empty volume. Keep people
out until you have gone through [what came back](#after-restoring). The
first two lines remove what is there; the last starts the server closed, so
that it sends no report meanwhile:

```sh
docker rm -f novi
docker volume rm -f novi
docker run --rm --user root --entrypoint tar -v novi:/data -v "$PWD":/backup \
  novi -C /data -xzf /backup/novi-data.tgz
docker run --name novi -p 127.0.0.1:3000:3000 -v novi:/data -e NOVI_ALLOWED_HOSTS=closed.invalid novi
```

From a checkout, put the folder back where it was and start Novi with
`NOVI_ALLOWED_HOSTS=closed.invalid`.

### Backing up with PostgreSQL

With the compose file. Stop every server first, where there are several.

```sh
docker compose -f deploy/compose.yaml stop novi
docker compose -f deploy/compose.yaml exec -T db pg_dump -U novi -Fc novi > novi.dump
docker compose -f deploy/compose.yaml run --rm -T --no-deps --user root --entrypoint tar -v "$PWD":/backup \
  novi -C /data -czf /backup/novi-files.tgz .
docker compose -f deploy/compose.yaml start novi
```

Keep `deploy/.env` too. With your own PostgreSQL, dump the database with
its own tools (`pg_dump` of its version or a later one) or snapshots.

### Restoring with PostgreSQL

Keep people out until you have gone through
[what came back](#after-restoring): stop the proxy in front of Novi, and
leave `NOVI_PUBLISH` at this machine only. Put `deploy/.env` back first:
the servers need the same `NOVI_SECRET_KEY`. The database is made anew, so
nothing of what was in it is left. The last line starts one server, closed,
so that it sends no report meanwhile:

```sh
docker compose -f deploy/compose.yaml stop novi
docker compose -f deploy/compose.yaml up -d --wait db
docker compose -f deploy/compose.yaml exec -T db dropdb -U novi --if-exists --force novi
docker compose -f deploy/compose.yaml exec -T db createdb -U novi novi
docker compose -f deploy/compose.yaml exec -T db pg_restore -U novi --no-owner --exit-on-error -d novi < novi.dump
docker compose -f deploy/compose.yaml run --rm -T --no-deps --user root --entrypoint tar -v "$PWD":/backup \
  novi -C /data -xzf /backup/novi-files.tgz
NOVI_ALLOWED_HOSTS=closed.invalid docker compose -f deploy/compose.yaml up -d
```

### After restoring

The restore starts the server closed, by
`NOVI_ALLOWED_HOSTS=closed.invalid`, a name no host can have: it reaches no
mail relay, database, service, or sign-in provider. That is what keeps its
reports in, since keeping people out does not, and the reports of the
backup go to those who received them then. A report whose time comes
meanwhile, or came in the 6 hours before the start, is marked as not
delivered and is not sent later.

**Before people come back.** A restored installation is as it was when the
backup was made, so what was ended or taken away since is back. Sign in
with your password (or by a [`recovery-link`](#locked-out)) and go through
it while only you can reach the server:

| Is back | What to do |
| --- | --- |
| Accounts as they were: people deactivated since, administrators | Under **Admin → People**, deactivate them again. |
| Passwords changed since | A reset link does not end the restored password: that signs in until the person opens the link and chooses another. Where someone else may know it, deactivate the person, and reactivate them when they are there to open the link you then make. |
| Links to set a password that have not run out: a reset's for 24 hours | They stop working when the person is deactivated or is given another. |
| Sessions, for as long as they last | **Sign out everywhere** on the page of each person who may have one. Turning a sign-in provider off ends every session begun through it. |
| Tokens for agents, revoked ones too | Turn **Agents may connect** off under **Admin → Agents**: no token works until it is on again. Revoke those that should be gone in its list. |
| Public links, stopped ones too | Turn sharing off under **Admin → Public links**, and choose **Stop sharing** for those that should be gone. |
| Groups, permissions, and row policies | Compare them with what you know was changed. **Admin → Activity** ends at the backup. |
| Reports, with everyone who received them | Last, since they go to the people and groups above: under **Admin → Subscriptions**, pause or stop those that should not go out. |

Novi has no one action that ends every session at once.

**Single sign-on alone, and the key lost.** Where everyone must sign in
through a provider and its secret is lost, no one can. Run
[`recovery-link`](#locked-out) for an administrator: the link signs them in
once with a password, without the provider. Under **Admin → Sign-in**,
they enter the provider's secret again.

### Opening a restored server

Once that is done, start it with the hosts it has otherwise. In a
container of its own, with the settings you run it with:

```sh
docker rm -f novi
docker run --name novi -p 127.0.0.1:3000:3000 -v novi:/data novi
```

With the compose file, which reads them from `deploy/.env`:

```sh
docker compose -f deploy/compose.yaml up -d
```

Open a dashboard and an uploaded table, and test a data source under
**Admin → Data sources**, before you let people in. As it starts, a server
names at `warn` each kind of stored secret it has no key for, and what it
belongs to (*Password of the data source Shop; Client secret of the
sign-in provider Acme*).

| Restored without | What happens |
| --- | --- |
| `secret.key`, in embedded mode | The server does not start, and says so. Put the file back, or set `NOVI_SECRET_KEY` to the key. If the key is lost, set it to a new one (`openssl rand -base64 32`): what is lost then is in the next line. |
| The key it was saved with (another `NOVI_SECRET_KEY`) | Novi starts, and people sign in with their passwords; questions, dashboards, and uploaded tables are there and answer. Lost are the passwords and tokens of data sources, the secrets of sign-in providers, and the password of the email relay: whatever needs one, a synced source's questions and signing in through a provider too, is refused until the key is added to `NOVI_SECRET_KEY`, after the new one, or an administrator enters the secret again. Its form says which cannot be read; until then, email is not offered for reports, and those that come due are marked as not delivered. |
| The files | Questions on uploaded tables and synced sources are refused, saying that the copy is not there. **Start the copy over** makes a synced source's again. Nothing makes an uploaded file's again, and new ones are refused while the installation looks for the old. |
| The same folder | A data source on a file keeps the file's whole path, the sample's too. Restore to the same folder (`/data` in the image), or give each its new path under **Admin → Data sources**. |

### Backups on AWS

RDS backs up the database daily and keeps 7 days; AWS Backup does the same
for the [shared files](#on-aws) and keeps 35. The two are not of one
moment: restored together, a file uploaded between them is missing, and a
synced source may need **Start the copy over**. The secret key is in
neither: it is the secret you made, in Secrets Manager.

Before an upgrade, or for one that agrees:

1. Stop the servers:

   ```sh
   aws ecs update-service --cluster <Cluster> --service <Service> --desired-count 0
   aws ecs wait services-stable --cluster <Cluster> --services <Service>
   ```

2. Take a snapshot of the database, under a name of its own: one the
   account has already is refused. `$stack` is the name you gave the
   installation.

   ```sh
   snapshot="$stack-$(date -u +%Y%m%d-%H%M%S)"
   aws rds create-db-snapshot --db-instance-identifier <Database> --db-snapshot-identifier "$snapshot"
   aws rds wait db-snapshot-available --db-snapshot-identifier "$snapshot"
   ```

3. In the AWS Backup console, choose "Create on-demand backup" for the
   file system (`<SharedFiles>`), and wait until its job is completed.
4. Update the stack to the new version, or start the servers again, with
   `--desired-count 2` in the first command.

Restore while people cannot reach the site: allow only your own address
in the load balancer's security group. Start the servers on what was
restored with `AllowedHosts=closed.invalid` in the stack's parameters,
so that they send no report, until you have gone through [what came
back](#after-restoring); then give it your own list, or nothing. A
snapshot of RDS is restored as a new instance, and AWS Backup restores
files into a folder of their own (`aws-backup-restore_…`) on the file
system. Moving the stack onto them is by hand and has not been tried:
practice it before you need it.

## Locked out

When no administrator can sign in, the server's own command writes a link
that sets a new password. It works for an hour. It takes the address of
any person, not only an administrator's, and makes a deactivated account
active again: whoever can run commands on the server can sign in as
anyone. It works while single sign-on is required, which stops every
other link and password sign-in: it signs the person in once, to fix the
provider (to enter its secret again, where the server's key was lost) or
stop requiring single sign-on. The link itself needs no key.

When no active administrator can sign in (none has a password they may
use, nor an identity at a provider that is on and that this server can
use), the command also makes its person an administrator, says so, and
records it in the audit log. Run it for the person who should fix things,
whoever they are; their password is set when they open the link.

```sh
# PostgreSQL mode: beside the running server
docker compose -f deploy/compose.yaml exec novi node server/main.js recovery-link you@example.com

# Embedded mode: only one process may use the data directory, so stop Novi first
docker stop -t 30 novi
docker run --rm -v novi:/data novi recovery-link you@example.com
docker start novi     # also when the line before it failed, or you stopped it
```

On AWS, the stack's [migration task](#a-new-version-on-aws) runs it: add
this to `aws ecs run-task`. The link is in the log group, in the stream
that begins with `migrate`, where it works for an hour for anyone who can
read the log:

```text
--overrides '{"containerOverrides":[{"name":"migrate","command":["recovery-link","you@example.com"]}]}'
```

## When Novi does not start

A server that cannot start logs one line at `error` level saying what it
was doing and to what, what went wrong, what it left, and what to do, and
exits with code 1, holding nothing (in embedded mode, the data directory
is free again). The line never holds a password or the whole
`NOVI_DATABASE_URL`: it names the database by host, port, and name.

| The log says | Do |
| --- | --- |
| Another Novi process is using the data directory … | Embedded mode admits one process. Stop the other one (the line names its lock file, who wrote it, and when it last changed), then start this one again. |
| … opening its data directory … failed: the user Novi runs as may not write there. | Give that user the directory, or set `NOVI_DATA_DIR` to one it may write. The line says the same of a full disk and a read-only file system. |
| … connecting to the database at *host:port/name* failed: nothing is listening at that address and port. | Start PostgreSQL, or correct the host and port in `NOVI_DATABASE_URL`. |
| … failed: the database refused the password. | Correct the user and password in `NOVI_DATABASE_URL`. |
| … failed: there is no such database. | Create it, or correct its name in `NOVI_DATABASE_URL`. |
| … failed: the user may not do this. | Give the user ownership of the database, or the rights to create and change tables in it. |
| Migration *name* failed: … The database was left as it was | Nothing of the upgrade was kept. Fix what the line names and start again, or restore the backup and start the release that made it. |
| Novi cannot start because of its configuration: … | Correct each setting it lists; it says what each should be. A value that may hold a secret is not repeated: one with an `@` or an `=` in it (a URL or a connection string with a password), or as long as a key. A folder is taken whatever it is called; where its path reads like one of those, the log names its setting instead. |
| The database was upgraded by Novi *X* … | This server is older than its database. Start Novi *X* or later ([New versions](#new-versions)). |
| The database was upgraded by a newer build of Novi *X* … this server is an older build of Novi *X* … | Two images of one version, made from different commits. The line names each one's newest database schema. Start the image that upgraded the database, or a later one. |
| Another Novi process made *folder* while this one was starting. | Two servers were started on one new data directory. The database there is whole. Make sure that only one runs, then start it again. |
| Novi may use *n* MB of memory here, and embedded mode needs 256 MB. | A warning, not a refusal: the system ends a container that needs more than its limit (exit code 137), and nothing in the log says so. Raise the container's limit. |
| … listening on *host:port* failed: another process is listening on that port. | Stop that process, or set `NOVI_PORT` to a free port. |

The same words name the other causes the line can give: no host by that
name, a name that could not be looked up, no answer in time, a connection
the database closed, a user not let in from this host (`pg_hba.conf`), no
connections left, and a database starting up or shutting down. Readiness
(`/api/v1/health/ready`) answers with the same words while the database
does not answer, and says the schema is missing only when it is. After an
upgrade by a newer version, it names neither version: the log does
([New versions](#new-versions)).

**A setting that does nothing.** At every start a server names, in one
line at `warn` level, each variable beginning with `NOVI_` that is not a
setting it knows: a mistyped name, or one of another version. A start that
is refused for its settings says so too. With
`NOVI_LOG_LEVEL` at `error` the line is not written. It gives names only,
never values; a name that is not written as a setting's is (capitals,
digits, and underscores, at most 40 characters) may hold a value pasted
into it, so it is counted and not shown.
[Environment variables](guide/reference/settings.md) lists every
setting.

**The data directory's lock.** An embedded server rewrites its lock file
in the data directory every second. A server starting on a directory that
has one watches it for 4 seconds: a lock that changes is held, whatever
process or host it names, and the server is refused; a lock that does not
change was left by a server that crashed or lost power, and is taken
over. So a restart after a crash waits about 4 seconds; a server that
stops cleanly says so in its lock, and the next one starts at once. A
server stopped longer than that (a paused machine) finds its lock taken when it resumes and exits before it writes
anything more.

## On AWS

`deploy/aws/novi.yaml` is a CloudFormation template: Novi on ECS Fargate
behind an Application Load Balancer, RDS for PostgreSQL as the application
database, EFS for the files its servers share, and secrets in Secrets
Manager.

It has not been created on an account yet, and no command of this section
has been run against one. A test reads its shape, the statements of its
policies included; that AWS refuses what they refuse is not tried. Follow
[Proving the shared files](#proving-the-shared-files) before you rely on
it.

| It creates | Notes |
| --- | --- |
| A load balancer with HTTPS, redirecting HTTP | Uses a certificate you already have in ACM. |
| An ECS cluster and service | Servers in private subnets; a new version that does not become ready is rolled back. |
| An RDS PostgreSQL instance | Encrypted, backed up for 7 days, protected from deletion, reachable only from the servers. |
| An EFS file system, at `/shared` on every server | [Uploaded files](#uploaded-files) and the copies of synced sources, so any server answers from them and a new one finds them. A sync makes its next copy [on the server's own disk](#synced-copies-over-a-network) and puts it there finished. Encrypted at rest and on the way, reachable only from the servers' security group by their role, any other role and anything without TLS refused by its policy, backed up daily by AWS Backup for 35 days, and kept when the stack is deleted. |
| Secrets | The database's password and URL. Novi's secret key is yours, made beforehand, so deleting the stack cannot lose it. |
| A migration task | Runs `migrate` and exits. Its role may do nothing in AWS, the shared files included. |

It expects a VPC with two public subnets, for the load balancer, and two
private ones in different zones, for the servers and the database. Given
more private subnets, the servers run in the first two, where they reach
the shared files.

- The public subnets are to be in the same two zones as those two private
  ones: the load balancer sends no request to a server in a zone it is not
  enabled in.

- The VPC needs DNS resolution and DNS hostnames on: a server finds the
  shared files by name. A new file system's name can take a minute or two
  to be found, so create the stack with no server, as below, and start
  them after.
- The private subnets need a way out to pull the image and read secrets: a
  NAT gateway, or VPC endpoints for ECR (`ecr.api` and `ecr.dkr`), S3 (a
  gateway endpoint; image layers come from it, and the
  [settings file](#other-settings-on-aws)), Secrets Manager, and
  CloudWatch Logs.
- Keep other machines out of the public subnets. Novi believes the
  forwarding header of anything in them (`TrustedProxies`).

1. Choose a name for this installation, one of its own in the account and
   Region: its stack, its secret, and its snapshots are named by it, as
   `$stack` in the commands here. Make the secret key and keep its ARN.
   With a KMS key of your own, pass that key's ARN to the stack as
   `SecretKeyKmsKeyArn`.

   ```sh
   stack=novi
   aws secretsmanager create-secret --name "$stack/secret-key" \
     --secret-string "$(openssl rand -base64 32)"
   ```

2. Build the image for the servers' architecture, add Amazon RDS's
   certificate authorities, and push it to a registry such as ECR. The
   stack runs `linux/amd64` unless `CpuArchitecture` is `ARM64`.

   ```sh
   docker build --platform linux/amd64 -f deploy/Dockerfile -t novi .
   docker build --platform linux/amd64 -f deploy/aws/Dockerfile \
     -t <registry>/novi:<version> deploy/aws
   docker push <registry>/novi:<version>
   ```

3. Create the stack, with no server yet. `TrustedProxies` is the public
   subnets' CIDR blocks.

   ```sh
   aws cloudformation deploy --stack-name "$stack" \
     --template-file deploy/aws/novi.yaml --capabilities CAPABILITY_IAM \
     --parameter-overrides DesiredCount=0 \
       VpcId=vpc-... PublicSubnets=subnet-a,subnet-b PrivateSubnets=subnet-c,subnet-d \
       TrustedProxies=10.0.0.0/24,10.0.1.0/24 SiteHost=bi.example.com \
       CertificateArn=arn:aws:acm:... Image=<registry>/novi:<version> \
       SecretKeyArn=arn:aws:secretsmanager:...
   ```

4. Two minutes later, start the servers:

   ```sh
   aws cloudformation deploy --stack-name "$stack" \
     --template-file deploy/aws/novi.yaml --capabilities CAPABILITY_IAM \
     --parameter-overrides DesiredCount=2
   ```

5. Point the site's DNS name at the stack's `LoadBalancerDnsName` output.
6. Find the setup link in the stack's log group and open it.
7. [Set an alarm](#things-to-know) on what the shared files hold.
8. Let Novi into the databases it should read: allow the stack's
   `ServiceSecurityGroup` in their security groups.

`ServerSize` chooses each server's CPU and memory (`medium`, 1 vCPU with
4 GiB, by default; `tiny`, a quarter of a vCPU with 512 MiB, is the least
AWS runs and [enough for a small team](#how-small-a-server-can-be)), `ServerDisk` its own disk (50 GiB), and `DesiredCount`
how many run. A sync makes a source's next copy on that disk: raise it
with a source's largest copy.

### Other settings on AWS

The template has parameters for the site's address, the trusted proxies,
the allowed hosts (`AllowedHosts`), and the log level (`LogLevel`). Any
[other setting](guide/reference/settings.md) goes in a file in S3:

1. Write the settings, one `NAME=value` a line, in a file whose name ends
   in `.env`. Quotation marks and spaces count as part of a value, and a
   line that begins with `#` is left out.

   ```text
   # novi.env
   NOVI_UPLOAD_FILE_MB=500
   NOVI_QUERY_TIMEOUT_SECONDS=600
   ```

2. Put it in a bucket of yours that is not public, and give the stack its
   ARN:

   ```sh
   aws s3 cp novi.env s3://acme-config/novi.env
   aws cloudformation deploy --stack-name "$stack" \
     --template-file deploy/aws/novi.yaml --capabilities CAPABILITY_IAM \
     --parameter-overrides SettingsFileArn=arn:aws:s3:::acme-config/novi.env
   ```

3. A server reads the file as it starts. After changing it, replace the
   servers, and look in the log for a setting Novi does not know
   ([its name is there](#when-novi-does-not-start)):

   ```sh
   aws s3 cp novi.env s3://acme-config/novi.env
   aws ecs update-service --cluster <Cluster> --service <Service> --force-new-deployment
   ```

The template itself sets `NOVI_SITE_URL`, `NOVI_HOST`, `NOVI_PORT`,
`NOVI_TRUSTED_PROXIES`, `NOVI_SYNC_DIR`, `NOVI_SYNC_WORK_DIR`,
`NOVI_DATABASE_URL`, and `NOVI_SECRET_KEY`. The file cannot change those,
nor the allowed hosts and the log level while their parameters are given.

**No secrets in the file.** The two of Novi's settings that are secrets,
the database's address with its password and the secret key, come from
Secrets Manager. To [replace the secret key](#with-postgresql), put the new
one before the old, separated by a comma, in the secret `SecretKeyArn`
names, and replace the servers.

### Proving the shared files

Do this once on a new stack, before anyone depends on it. It shows that a
file uploaded to one server is answered by another, and by one that did
not exist when it was uploaded. `<Cluster>`, `<Service>`, `<LogGroup>`, and
`<SharedFiles>` are the stack's outputs
(`aws cloudformation describe-stacks --stack-name "$stack" --query "Stacks[0].Outputs"`).

**Which server answered.** Every answer has an id in its `X-Request-Id`
header, and the server that gave it logs the id in a stream named for its
task (`novi/novi/<task id>`). In the browser's developer tools, open
"Network", choose the request whose address ends in `/run`, and copy
that header. Then ask the log, a few seconds later (the line is written at
the level `info`, which is the usual one):

```sh
since=$(date +%s | awk '{ print $1 - 900 }')
aws logs filter-log-events --log-group-name <LogGroup> \
  --start-time "${since}000" \
  --filter-pattern '{ $.requestId = "<the id>" }' --query "events[].logStreamName" --output text
```

1. In Novi, choose **New**, then **Upload a file**, and give it this one
   (`cities.csv`). Name the table Cities and choose **Create table**:

   ```csv
   city,fare
   Oslo,46
   Porto,24
   ```

2. The table opens with both rows. **Save** it as a question, and keep its
   page open. Turn off [keeping results](#settings-of-one-data-source) for
   the uploaded files until you are done, so that reloading that page reads
   the file again.
3. List the two servers' tasks. The last part of each ARN is the task's
   id:

   ```sh
   aws ecs list-tasks --cluster <Cluster> --service-name <Service> --query taskArns --output text
   ```

4. Reload the question, and ask the log who answered. Repeat until each of
   the two tasks has: both rows are there each time. One reload says
   nothing of the other server.
5. Stop the first task, wait for the one that takes its place, and list
   the tasks again to learn its id:

   ```sh
   aws ecs stop-task --cluster <Cluster> --task <the first ARN>
   aws ecs wait services-stable --cluster <Cluster> --services <Service>
   ```

6. Reload the question until the log says that the new task answered. It
   shows both rows, of a file uploaded before it existed.
7. Upload the file a second time, as Cities 2, and see in the same way that
   both tasks answer a question on it.
8. See that the files are encrypted, that backups are on, and that one has
   been completed. The first is taken within a day; to see one sooner,
   choose "Create on-demand backup" in the AWS Backup console.

   ```sh
   aws efs describe-file-systems --file-system-id <SharedFiles> \
     --query "FileSystems[0].[Encrypted,FileSystemArn]" --output text
   aws efs describe-backup-policy --file-system-id <SharedFiles>
   aws backup list-recovery-points-by-resource --resource-arn <the FileSystemArn> \
     --query "RecoveryPoints[?Status=='COMPLETED'].[CreationDate,RecoveryPointArn]" --output text
   ```

If a server says "This data source's copy is not in this server's folder
of copies", the two do not share the folder: look at the task's mounts in
the ECS console. If a task does not start, its stopped reason names a mount
that failed: check the VPC's DNS settings, and that the first two private
subnets are in different zones. A question on an uploaded table that takes
much longer than elsewhere is worth reporting: reading DuckDB files over
this network is what the template has not shown.

### A new version on AWS

Back up the database and the shared files together
([Backups on AWS](#backups-on-aws)), push the new image, and update the stack
with the new `Image`. The first new server brings the database up to date;
from then until the new servers are ready, the old ones report not ready
([New versions](#new-versions)).

To bring the database up to date as a step of its own, update the stack
with only `MigrateImage` set to the new image, run the migration task,
check that it ended with exit code 0, and then set `Image`:

```sh
task=$(aws ecs run-task --cluster <Cluster> --launch-type FARGATE \
  --task-definition <MigrateTaskDefinition> \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-c,subnet-d],securityGroups=[<ServiceSecurityGroup>]}" \
  --query "tasks[0].taskArn" --output text)
aws ecs wait tasks-stopped --cluster <Cluster> --tasks "$task"
aws ecs describe-tasks --cluster <Cluster> --tasks "$task" \
  --query "tasks[0].containers[0].exitCode"
```

### Things to know

- **Removing the stack.** The database is protected from deletion, so
  deleting the stack stops there. To remove it, turn the protection off
  first (`aws rds modify-db-instance --no-deletion-protection`); deleting
  the stack then leaves a final snapshot.
- **Changes that replace the database.** Some changes to the database's
  settings make CloudFormation create a new, empty instance. Review the
  change set before applying one that touches it, and restore from a
  snapshot rather than letting it be replaced.
- **Files.** What a server writes outside `/shared` goes when it is
  replaced. Uploaded files and synced sources are there. The template offers
  no way to put a SQLite or DuckDB file where every server finds it: upload
  the data, or load it into a database.
- **The shared files stay.** Deleting the stack leaves the file system and
  its backups, and you go on paying for them until you delete them
  (`aws efs delete-file-system`). A stack created again makes a new, empty
  one.
- **What the shared files cost.** It is what they hold and what is read and
  written: a source that syncs every hour writes its whole copy every hour,
  and each copy is kept for a while after the next replaces it. Free space
  bounds nothing here, since the file system grows with what is written:
  the disk check that stops a sync elsewhere never does. Each source's
  largest copy (in its advanced options) and the [upload
  limits](#uploaded-files) bound one source each, not their sum. So set an
  alarm on what is held, and a budget for Amazon EFS in AWS Budgets, which
  also counts what is read and written:

  ```sh
  aws cloudwatch put-metric-alarm --alarm-name "$stack-shared-files" \
    --namespace AWS/EFS --metric-name StorageBytes \
    --dimensions Name=FileSystemId,Value=<SharedFiles> Name=StorageClass,Value=Total \
    --statistic Maximum --period 3600 --evaluation-periods 1 \
    --threshold 100000000000 --comparison-operator GreaterThanThreshold \
    --alarm-actions <the ARN of an SNS topic that reaches you>
  ```

- **Replacing a private subnet.** A file system has one mount target in
  each zone, so an update that gives one of the first two private subnets a
  successor in the same zone fails: the new mount target is made before the
  old one is removed. Move it in two updates: first to a subnet of a third
  zone (with a public subnet there too), then to the new one.
- Treat the template as a starting point and review it against your
  account's own rules before relying on it.

## Measuring

`pnpm measure` says what each screen costs on a large installation. It
builds the web app, serves it on an empty data directory, fills it, walks
each scene in Chrome, and prints one table, a row for each scene. It takes
about half an hour, needs Chrome and [PostgreSQL's programs](#postgresql),
and writes under 1 GB.

It reads and writes only what it made: databases on a PostgreSQL server it
starts for itself, and an installation in a new folder of its own, whatever
`NOVI_DATABASE_URL`, `NOVI_TEST_POSTGRES_URL`, or other settings it finds
around it. When it ends, by itself, by an error, or by Ctrl-C, the server
is stopped and the data is removed; the folder keeps the table
(`table.txt`), the logs, and each scene's details.

| Option | Does |
| --- | --- |
| `--only <scenes>`, `--list` | Some scenes; `--list` prints them all |
| `--postgres` | Keeps the application database on PostgreSQL, as production does; embedded otherwise |
| `--times <n>` | Timed passes of each scene, 5 unless given and never fewer; `0` for the counts alone |
| `--out <folder>` | Where the run's own folder is made, `tmp/perf` unless given; nothing there already is touched |
| `--no-build` | Uses `apps/web/dist` as it is |
| `--hold` | Fills the installation, says whom to sign in as, and serves it until Ctrl-C, for looking around |

What the installation holds:

| Thing | Size | Made |
| --- | --- | --- |
| A data source on PostgreSQL | 2,000 tables, 40,000 fields | By its sync |
| Orders, in a DuckDB file and on PostgreSQL | 1,000,000 rows of 12 columns in each | |
| People | 2,000 in 100 groups | In the application database, but for three |
| Questions | 5,000 in 300 collections, 2,000 of them in one | 52 through the API, all in that one; the rest in the application database, as copies of 49 of those |
| Grants | 402 on collections, 203 on data, 101 of them with a row policy | Through the API |
| Dashboards | One on each engine: 24 cards, 4 filters | Through the API |

Three people walk it: an administrator, an analyst who may query
everything, and a member whose row policy keeps 12 of 20 countries.

**What a row says.** Counts come from one pass that notes everything, and
hold at any load. Times come from passes of their own, each in a new
browser context with an empty cache, and are the median with the least and
the most in parentheses. All passes share one server, whose caches hold
what the passes before them asked for: a time is that of a server in use,
not of one just started. The lines above the table say what the
installation holds and give the machine's load: on a busy machine compare
counts.

| Column | Is |
| --- | --- |
| `requests`, `API` | Requests the network carried, and those to `/api/` |
| `wire KB`, `whole KB` | Bytes as sent, and once decompressed |
| `app SQL` | Statements the server's queries sent to the application database, without those that begin and end a transaction, nor what jobs sent (but in the sync's scenes and the start's) |
| `source runs` | Statements given to data sources' drivers to run, and readings of a whole catalog, each as one: a sync's reading counts once, however many statements its driver sends |
| `rows read` | Rows data sources returned; of a catalog, its tables |
| `rows sent` | Rows in the answers the browser took to runs and to windows of a table, and in a downloaded file; not the items of lists |
| `heap MB`, `grew MB` | The largest of the samples of the server's heap, one every 10 ms and after each statement, garbage included, and how far that is above its heap at the start; a shorter peak can be missed |
| `CPU ms` | Processor time of the server's process |
| `script KB`, `run KB`, `used KB` | Script fetched, script of the files that ran, and the part of it inside functions that ran, each as bytes once decompressed |
| `renders` | Components React rendered, read from React's own record of each commit, which another version may keep differently |
| `of its parts` | Of those, renders of the component that draws the scene's parts (a dashboard's cards, a list's rows), and how many parts there are |
| `long tasks` | Times the page did not answer for more than 50 ms |
| `content ms` | Until the first sign of what was asked for: the browser's first contentful paint where the scene opens an address |
| `usable ms` | Until the next thing can be done |
| `answer ms` | Until what was asked for is shown |

Beside the table, a file for each scene lists its requests, the scripts
that ran, and every statement by the route that sent it.

### The cost of statements

`node scripts/measure-statements.mjs` says what
[Novi's rules about values](architecture.md#structured-queries) add to the
time of a statement: each question ordinary tables are asked, over a million
rows, against the statement a person would write for it, on every engine the
compiler's tests run here. It prints one table, takes some minutes an
engine, and fails for no time; an engine that another stands in for is left
out. What is the same on every run, a plan's shape and a statement's size,
is a test (`packages/sql/test/cost.test.ts`).

| Option | Does |
| --- | --- |
| `--engines <list>` | Some engines, by id or name: `sqlite,mariadb` |
| `--only <pattern>` | The questions whose name the pattern matches |
| `--out <file>` | Writes every measurement there too, as JSON |
