# Guide notes

Raw material for the documentation site: what an administrator or a
newcomer needs to know that the app does not say on screen. The app shows a
title, labels, controls, and the data ([How much to say](design.md#how-much-to-say));
the explanation lives here until the site is written. Notes are grouped by
the screen they belong to.

- [Home](#home)
- [Browse data](#browse-data)
- [Collections and the trash](#collections-and-the-trash)
- [Questions](#questions)
- [Visualization settings](#visualization-settings)
- [Data sources](#data-sources)
- [Data model](#data-model)
- [Account](#account)
- [Setup and signing in](#setup-and-signing-in)
- [Admin and access](#admin-and-access)
- [Planned screens](#planned-screens)

## Home

- Novi answers questions about the data in your databases. To begin, an
  administrator connects one: they need its address, its database name, and
  an account that can read it.
- Asking a first question: pick a table and Novi shows its rows; then sum,
  group, filter, and chart them without writing SQL.
- Home lists what you opened recently.

## Browse data

- Browse data lists the data you can ask questions about, by data source.
  Opening a table starts a new question on it.
- The row counts are the engine's own estimates, read when the data source
  was synced. Nothing on this page counts rows.
- On a data source you may only view, you can see saved questions built on
  it but not build new ones. An administrator can give one of your groups
  more access.
- While a data source's first sync runs, its tables appear when it ends.

## Collections and the trash

- A collection holds questions, dashboards, and other collections.
- Moving something puts it under the access of the collection it moves to.
  A collection moves with everything in it.
- Moving to the trash: people stop seeing it. A collection takes everything
  in it along. Dashboards that show a question in the trash say it is gone.
- The trash keeps what was moved there until it is restored, which puts it
  back where it was.

## Questions

- A new question starts from its data: pick a table to see its rows. Tables
  used recently are listed first.
- Saved questions can be found, shared, and added to dashboards.
- **View the SQL** shows the statement a question sends to its data source.
  Values are sent apart from the text, as parameters, never written into it.
- A result is cut short at a limit ("Showing the first 2,000 rows"). To see
  less, add a filter or a summary to narrow the question.
- Joins, custom columns, and filters written as expressions are read in the
  sentence but cannot yet be changed in it; they can be removed.
- Stopping a run leaves no answer, or keeps the answer from before the last
  change; Run again starts it over.
- A run that waits says so: it may queue behind other questions on the same
  data source before it runs in the database.

## Visualization settings

| Setting | What it does |
| --- | --- |
| Split by | Draws a series for each value of another grouping. |
| Missing periods | Periods with no rows along a time axis: leave a gap, show as zero, or connect across them. |
| X and Y axis titles | Empty means no title. |
| Y axis scale: Logarithmic | For values that span many powers of ten. |
| Goal line | Draws a line across the chart at this value. |
| Pivot totals | Only for values that add up, such as sums and counts. |
| Table: Columns, in order | Reorder by dragging or with the arrows. |
| Table: Format and colors | Thresholds color the cells by their values. |
| Table: Totals row | Sums the columns that add up: counts, sums, and amounts. |
| Gauge: Bands | Colored ranges of the dial, each up to its end. |
| Pie: Smallest slice | A share of the whole (0.02 is 2%). Smaller slices join "Other". |
| Histogram: Height | Empty counts rows. |

## Data sources

**What a data source is.** A database Novi reads: PostgreSQL, MySQL or
MariaDB, or a DuckDB or SQLite file. Once it is connected, Novi lists its
tables and fields (a sync), and people can ask questions of them. To add
one you need the database's address, its name, and an account that can only
read it.

**Adding one.** Fill in how Novi reaches it, test the connection, then
connect. Saving a connection that changed tests it first. When the test
fails because the database cannot be reached, the source can be saved
anyway, for a database that is not reachable yet; its sync fails until it
is. When a setting is wrong, it cannot be saved.

**Reading only.** Novi only reads from data sources. Where the database asks
for an account, give Novi one that can only read. How firmly each engine
holds Novi to reading:

| Engine | Read-only by | What it means |
| --- | --- | --- |
| PostgreSQL, MySQL / MariaDB | Transaction | Every query runs in a read-only transaction that Novi rolls back, so even an account that could write cannot change data through Novi. |
| SQLite, DuckDB | Connection | The file is opened read-only, so nothing can be written through Novi. DuckDB queries cannot read any file but the ones given. |
| An engine that cannot be told to only read | Nothing | An account that can only read is what keeps the data safe. The form says so in one line. |

**The connection form.**

| Control | Notes |
| --- | --- |
| Name | What people see it called: "Shop", "Warehouse", "Billing". |
| Host | The database server's name or address, as Novi's server reaches it. |
| User name | An account that can only read. Novi never writes, but an account that cannot makes sure. |
| Encryption (TLS) | *Encrypted and verified* checks that the server's certificate is valid for the host: the safest choice. *Encrypted, not verified* encrypts without checking the certificate. *Off* only on a network you trust. |
| CA certificate | The certificate of the authority that signed the server's, in PEM form (it starts with `-----BEGIN CERTIFICATE-----`). Empty trusts the usual public authorities. |
| Connections at once | How many connections Novi may open to the database at the same time. |
| SQLite: Database file | The full path of the file on Novi's server, such as `/data/shop.db`, in a folder the server's operator allows (`NOVI_FILE_ROOTS`, or the data directory's `files`). Opened read-only. |
| SQLite: Queries at once | How many queries may read the file at the same time; each runs in a background thread of its own. |
| DuckDB: Database file and Data files | A DuckDB database file, data files, or both. Data files are CSV, Parquet, or JSON, one full path per line; each becomes a table named after its file (`/data/sales.csv` becomes `sales`). Without a database file, only the data files are queried. |
| DuckDB: Memory limit (MB) | The most memory the source's queries may use together. A query that needs more fails instead of slowing the server. |
| MySQL / MariaDB | Experimental: not yet tested against a running MySQL or MariaDB server. Needs MySQL 8.0.17 or later, or MariaDB, with the server's time zone tables loaded. |

**Who may use it** (asked when adding a source; changed later in
Permissions, group by group):

| Choice | Means |
| --- | --- |
| Everyone can build questions | Everyone can explore its tables and build their own questions and dashboards on it. |
| Everyone can see saved questions | Everyone can see questions and dashboards built on it; only administrators can build new ones. |
| Administrators only | Nobody else can use it until their groups are given access in Permissions. |

**Advanced options.**

- *Sample tables after each sync.* After each sync, Novi reads up to 10,000
  rows of each table to learn what its fields hold. That gives filters lists
  of values and charts sensible bins. On a warehouse that bills by the data
  it reads, each sample is a query that reads rows nobody asked for, and
  costs money: turn it off there.
- *Database time zone.* Dates and times the database stores without a time
  zone are read as this zone's local time. UTC by default.
- *Sync tables and fields.* How often Novi reads the list of tables and
  fields. A sync reads no rows. Novi also syncs after the connection
  changes.

**Sync.** A source's title row says where its sync stands: waiting,
syncing, synced (with how many tables), or failed. A failed sync says why
and when the last one that worked was; check the settings, test the
connection, then sync again.

**An engine this server lacks.** A source whose engine is not on this
server cannot have its settings changed, and its questions do not run.
Whoever runs Novi's server can add the engine back.

**Removing a source** (from its title row's menu): questions built on it
stop working, and dashboards show their cards as unavailable; the questions
themselves stay. Its tables, fields, what was written about them, and every
group's access to it are removed. It cannot be undone, so the source's name
is typed to confirm.

## Data model

**What it is for.** Name tables and fields the way people talk, say what
fields mean, and tidy away what nobody needs. Sync never overwrites what an
administrator changes: a changed value is marked *Edited*, and *Put back*
returns it to what sync found. Every change can be undone from the message
that confirms it.

**Hiding does not restrict access.** Hiding tidies what people see; it does
not protect data. Hidden tables are left out of Browse data and the
question builder, and hidden fields are not offered, but anyone who may
query a table can still read every field of it. To keep data from a group,
use Permissions, or give Novi a view without it. The app says this in a few
words when a table or a field is hidden.

**Where a field is shown.**

| Choice | Means |
| --- | --- |
| Shown | Offered everywhere. |
| Only in details | Offered in the builder, left out of a table's first columns. |
| Hidden | Not offered or shown (see above: not a restriction). |

**Points to.** When a field points to another table's key, people building
a question on its table can use that table's fields too, without a join:
on Orders, "Customer → Name". Keys the database declares are shown as
declared and are not changed here.

**How values are written.** A field's number or time format applies
everywhere it appears: tables, charts, and filters. A currency is its
three-letter code, such as USD, EUR, or GBP.

**How times are stored.** Sync reads this from the database; change it only
when the database does not say how its times are kept. A number or text can
hold times; saying so makes Novi group and filter it as a time.

| Kind | Example | Means |
| --- | --- | --- |
| A moment, with its time zone | 2026-03-01 14:30:00+01:00 | The same instant everywhere. |
| A date and time, without a zone | 2026-03-01 14:30:00 | Read as a time in the data source's time zone. |
| A calendar day | 2026-03-01 | No time of day. |
| Text in ISO 8601 form | "2026-03-01T14:30:00Z" | Stored as text. |
| Seconds since 1970 | 1772371800 | A count of seconds since 1 January 1970, UTC. |
| Milliseconds since 1970 | 1772371800000 | A count of milliseconds since 1 January 1970, UTC. |
| It does not hold times | | Novi reads it as it is. |

**Sample.** What Novi learned from up to 10,000 rows read after a sync,
when sampling is on for the data source: how many different values, how
many are missing, the smallest and largest, and the values themselves when
there are few. Taken from a sample, it may differ from the rest of the
table; "All N rows" means the sample was the whole table. A field not
sampled yet is sampled after the next sync, if sampling is on.

## Account

- Your name is shown on what you make and change.
- A password needs at least 8 characters; its length is what makes it
  strong. Changing it signs you out everywhere else.
- The theme applies to this browser. *Same as system* follows the
  computer's light or dark setting.
- *Sign out everywhere* ends your sessions on every device and browser,
  this one included. Do it after signing in on a computer that is not
  yours.

## Setup and signing in

- A new installation prints a setup link in its server log when it first
  starts; it ends in `#token=`. Opening the whole link creates the first
  administrator. It works once; after that, everyone signs in on the
  sign-in page ([Running Novi](running.md)).
- People sign in with their email address and a password.
- An invitation link lets the person invited choose a password; they then
  sign in with their email and that password.
- A password reset link sets a new password for one person; their other
  sessions end when they save it.
- Someone who forgot their password asks an administrator for a link to
  choose a new one.
- When Novi's server cannot be reached, check the connection; if it is
  fine, the server may be starting or stopped. Tell whoever runs Novi if it
  keeps happening.

## Admin and access

| Area | For |
| --- | --- |
| Data sources | Connect databases, test connections, and choose who may use them. |
| Data model | Name tables and fields the way people talk, and hide what nobody needs. |
| People | Invite people, reset passwords, and deactivate accounts. |
| Groups | Put people in groups, which is how access is given. |
| Permissions | Decide what each group may see and build, written as sentences. |
| Sign-in | Single sign-on and how passwords are used. |
| Settings | The site's name, its time zone, and the day weeks start. |

- Only administrators (and groups given an area) can open admin.
- Access to anything is given to groups. Someone without access to a
  collection, a question, or a data source asks an administrator, saying
  what they need it for.

## Planned screens

- **SQL editor**: write SQL against a data source with completion for its
  tables and fields, run it, and chart the result.
- **Dashboards**: cards, filters, and tabs, with an editing mode to arrange
  them.
