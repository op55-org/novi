# Novi architecture

Novi is a self-hosted business intelligence app: connect databases, ask
questions without SQL (or with it), chart the answers, and arrange them on
dashboards that a whole organization can use safely. Charts and tables are
drawn by [Herceg](https://github.com/op55-org/herceg).

- [Goals](#goals)
- [Stack](#stack)
- [Repository layout](#repository-layout)
- [Domain model](#domain-model)
- [Queries](#queries)
- [Time](#time)
- [Data sources](#data-sources)
- [Running a query](#running-a-query)
- [Results](#results)
- [Large data](#large-data)
- [Visualizations](#visualizations)
- [Dashboards](#dashboards)
- [Sign-in](#sign-in)
- [Access](#access)
- [Subscriptions](#subscriptions)
- [Agents](#agents)
- [Security](#security)
- [Web app](#web-app)
- [Deployment](#deployment)
- [Extension points](#extension-points)
- [Testing](#testing)

## Goals

| Goal | What it means in practice |
| --- | --- |
| Ease first | Someone who has never written SQL can go from a table to a saved chart on a dashboard. Defaults are chosen for them; advanced options appear only when asked for. |
| Breadth of data | Many database engines behind one driver contract, with SQL written per dialect by one compiler: transactional databases, warehouses, and time-series stores. |
| Large data | Tables of billions of rows are normal. The database does the reading; Novi asks well, asks once, never scans behind a person's back, and handles only bounded answers ([Large data](#large-data)). |
| Breadth of charts | Every chart Herceg draws is reachable from a registry of visualizations; adding one is its own folder and one registration, and a chart Herceg does not draw can draw itself ([Adding a chart type](extending.md#adding-a-chart-type)). |
| Customizable | Dashboards, cards, charts, and field displays are settings, not code. |
| Safe to share | Single sign-on, groups, permissions on content and on data, row policies, audit events. |
| Self-hosted | One server with child processes for embedded engines, in one container. An embedded database for trying it; PostgreSQL for production. |
| Modular | Drivers, dialects, functions, visualizations, and sign-in providers are registries with public contracts. |
| Usable by agents | Everything a person builds is a typed document, and everything the app does is a typed route, so an assistant in the app and outside agents (through the Model Context Protocol) work with the same tools and the same access rules as people ([Agents](#agents)). |

Novi takes Metabase's ease (the question builder, collections, friendly
administration), Superset's breadth (engines, chart types, a SQL editor),
and a little of Grafana (time ranges, auto-refresh, dashboard variables). It
is not a monitoring tool: alert rules on streaming metrics and log
exploration are outside its scope. One installation serves one organization.

## Stack

| Layer | Choice | Why |
| --- | --- | --- |
| Language | TypeScript everywhere, Node.js 22+ | Herceg is TypeScript-first and renders in Node, so query semantics and chart building are shared by client and server. |
| Workspace | pnpm workspaces, Biome, Vitest | One lockfile; cheap worktrees. |
| Server | Hono on `@hono/node-server` | Small, standard `Request`/`Response`, handlers testable without a socket. |
| Running the server | Node runs the TypeScript as it is in development, the tests, `pnpm start`, and a build of one's own; the image ships it bundled by Rolldown, which Vite brings | No build step to work on it; a start and an engine's process that load a few files, not every module and its types. See [The image](#the-image). |
| API contract | Route contracts (zod) in `@novi/core`, read by server and client | One definition validates requests, types handlers, and types the client. |
| Application database | PostgreSQL through Drizzle ORM; PGlite (PostgreSQL in WebAssembly) in embedded mode | One SQL dialect and one set of migrations for both modes. |
| Web app | React 19, Vite, TanStack Router and Query, Radix primitives | Herceg's React adapter; typed routes; cached server state; accessible controls. |
| Charts and tables | `herceg`, `@herceg/react` | See [Visualizations](#visualizations). |
| Dashboard layout | `react-grid-layout`, behind Novi's own layout schema | Drag and resize on a grid. |
| SQL editor | CodeMirror 6 (`@codemirror/*`), loaded on demand | Light, accessible, works under the content security policy, and completes from the catalog a part at a time. See [The SQL editor](#the-sql-editor). |
| Sign-in | Sessions in the application database; OpenID Connect through `openid-client`, SAML's signatures through `xml-crypto`, directories (LDAP) through `ldapts` | See [Sign-in](#sign-in). |

Herceg is consumed as packed tarballs in `vendor/` until it is published to
npm (`pnpm vendor:herceg` rebuilds them from a checkout, and refuses to
where a package compiles against declarations other than those packed with
it).

## Repository layout

```
apps/server          HTTP API, sign-in, access rules, query pipeline, application database
apps/web             The single-page app
packages/core        Contracts: query model, results, metadata, access rules, forms, time, route contracts
packages/query       Query semantics that run anywhere: check, describe, scopes, names, edits, drills
packages/sql         Dialects and the compiler: resolved query -> SQL; native templates
packages/connectors  Data source drivers and their registry
packages/viz         Visualization registry and definitions: result + settings -> a drawing
deploy/              Dockerfile, compose file, AWS templates
docs/                This documentation
vendor/              Herceg tarballs
```

Imports point one way, and `pnpm boundaries` checks it:

```
core <- query <- sql <- server
core <- connectors <- server
core <- viz <- web          viz <- server (exports)
core <- query <- web
```

- Packages never import apps. `web` never imports `server`, `sql`, or
  `connectors`; they meet in `core`.
- `core`, `query`, and `viz` do no I/O and use no Node-only APIs, so they
  run in the browser, the server, and tests alike.
- A rule two packages need lives in the lower one. Query knowledge (what
  columns exist at a point, which operators fit a type, how a part is
  named) lives in `query` and nowhere else: the builder calls it, the
  compiler is built on it, so they cannot disagree.

## Domain model

The application database holds:

| Entity | Holds |
| --- | --- |
| User | Email, name, password hash (absent for SSO-only users), attributes (for row policies), active flag, and a revision number raised by every change to what an administrator edits: name, email, attributes, groups, active. |
| Identity | A user's subject at a sign-in provider: (provider, subject), unique. |
| Session | Hashed token, created, last seen, expiry. |
| Group, membership | Built in: *Everyone* (every user, implicit) and *Administrators*. A group has a name, a description, and a revision raised by every change of either; a change names the revision it was started from, and one someone else's change has passed is refused. A membership has an origin: an administrator, or a sign-in provider. A person can be in a group for several origins at once, each kept and removed apart, and is a member while any holds. |
| Sign-in provider | Type, name, the address of its callback (`slug`), settings, sealed secrets, whether it is on, admission rules, claim-to-group and claim-to-attribute mappings (each a versioned document), and a revision. |
| Sign-in transaction | One attempt to sign in or try a provider: hashed state, nonce, sealed verifier, return path, hash of the browser's binding, the provider's revision, used and expiry times; a trial's posted answer, sealed, until it is completed. |
| Sign-in answer | An answer good for one use that was used: the provider, a hash of its id, and when it would be refused for its age. It goes an hour after that. |
| Provided attribute | Which of a person's attributes a provider gives. |
| Data source | Driver id, connection settings, encrypted secrets, options (time zone, cache lifetime, statements at once, sync schedule, the schemas to read). |
| Table, field | Synced metadata and what admins say about it (see [Sync](#sync)). |
| Collection | A folder of questions and dashboards; nested under one root, at most 30 levels deep; each user has a personal one. |
| Question | A saved query, its visualization and settings, the columns it returns, and a revision number. It belongs to a collection, or to one dashboard. |
| Public link | A label, a hashed token, the token sealed until the link is stopped, a publisher, a versioned copy of one question or dashboard, a publication id and revision, a cache lifetime, an optional end day and the last day used. Revocation keeps the row for the execution and audit records; it goes when what it shows, or its publisher, is deleted for good. |
| Dashboard, tab, card | Layout on a grid; a card shows a question, text, a heading, or a link; parameters and their wiring to cards; a revision number. |
| Grants | Content grants (group, collection, level) and data grants (group, data source / schema / table, level, native flag, row policy). |
| Setting | Instance settings by key: site name, report time zone, week start, the optional base map, how many days runs' records and the audit trail are kept, how many days the trash keeps things ([Deleting for good](#deleting-for-good)), and from how many rows a table counts as large (which only administrators read) with the period one [opens on](#opening-a-large-table). Session lifetimes are the operator's configuration; a choice of language is planned. A change is audited with each setting it changed, from what to what ("Audit trail kept: 730 days to 30 days" on Activity); a setting core declares a secret (`INSTANCE_SETTING_SECRETS`, beside the settings' schema, where every setting is declared one or the other) is recorded as changed, never with a value. The agents' settings are recorded by the same rule (`agents.settings`, `AGENT_SETTING_SECRETS`), a budget as one setting written a part at a time. |
| Job | Scheduled and queued work (sync, profiling, pruning, emptying the trash), claimed by one server at a time. |
| Revision | [History](#history) holds a snapshot of a question or dashboard at each of its revisions, creation included, with who made it: its public document in one versioned format per kind (`core`'s `questionSnapshotSchema`, `dashboardSnapshotSchema`). A dashboard's snapshot names the questions that belong to it by id and revision; their documents are in their own history. One thing keeps its last 100 snapshots, and none older than a year but its last; jobs prune them, never a save (`content/history.ts`). The age bound reads only snapshots a newer one follows (`superseded`, set by the next save), from where its batch before ended, so its cost follows what it removes; it never removes a question's snapshot that a dashboard's snapshot still there names. |
| Audit event | Who did what to which entity, when, from where. Its kind is one of core's `AUDIT_ACTIONS` (the server's `audit` takes no other), and administrators read them on Admin → Activity (`GET /api/v1/activity`, decided in `access/activity.ts`): newest first in parts, by person (who did it, or whom it was done to) and by kind, each with the names of what it names as they are now, or as a deletion recorded them. Each way they are filtered has an index in the order of time (a person's events are the union of what they did and the ways it was done to them), so a rare kind or a person long gone is found without going over everyone's. The page has a sentence for every kind, and shows one it does not know by its name. Kept for the days an administrator sets, at least 30 (730 unless changed; or all of it): Activity, its only reader, goes back no further. |
| Query execution | One row per run: who, what, duration, row count, cache hit, error code, what cut a download's file (`cut`), and the rows and bytes the engine read (and billed) where it says. Kept for the days an administrator sets (90 unless changed; or all of them); one that sampled a data source's values and went well, for 7 at most unless all are kept. It is read back by the run that wrote it (an agent's `run_query`, for what was read and billed) and by whoever downloaded a file, for how that ended ([Running a query](#running-a-query), Downloads): nothing on a page lists runs, and agents' budgets are counted apart (`agent_usage`), so a shorter time removes only what an operator could query in the database. |
| Server, share, claim, stored result | What servers on one database share of query work: each server that is up, its part of each source's statement limit, the statements claimed to run once, and results kept for every server ([Several servers](#several-servers)). |

- Runs' records and audit events older than their settings keep are
  removed by the hourly `prune` job, oldest first, in statements of at most
  1,000 rows found through the index on their time, each its own
  transaction, and followed by a pause as long as it took, for what others
  ask; a row another server's sweep holds is skipped, not waited for
  (`jobs/retention.ts`). Good runs of sampling have such an index of their
  own, so their sweep does not read the runs kept for longer. A sweep
  removes 200,000 rows of a kind at most, and the whole job has five
  minutes: what is left then, the vacuum below too, is the next hour's.
- **The files of an embedded database grow far more slowly once as much is
  deleted as is written.** PostgreSQL writes new rows where deleted ones
  were only after a `VACUUM`, which a PostgreSQL server runs by itself and
  PGlite never. So the same job runs one, outside any transaction, for each
  table that loses or rewrites rows all day: runs' records and those of
  their inputs, audit events, jobs, recent items, and history. The server
  stands still for one table at a time, and other requests can ask the
  database between two of them. One that fails is logged and tried an hour
  later. A file gets smaller only by the empty pages at its end. No
  statistics are gathered: no list, search, or save was faster with them.
- Ids are UUIDv7 made by the server, in small letters. A request may spell
  one in any; it is read as the database writes it (core's `idSchema`), so
  an id kept as text is one text. A deletion compares such a text whatever
  its letters (`inWrittenIds` in `db/arrays.ts`).
- Queries, visualization settings, and parameters are JSON columns checked
  by `core`'s schemas. Queries and revision snapshots carry a `version`; a
  version this release does not know is refused. A visualization's
  settings are stored with the version its implementation reads and are
  brought up through that implementation's steps before they are read;
  settings from a newer version are not drawn
  ([Adding a chart type](extending.md#adding-a-chart-type)). Planned: a
  version on a dashboard's parameters.
- Saving a question or dashboard sends the revision it was read at; a save
  over a newer revision is refused with `conflict`. So does a change to a
  collection, a person, the instance settings (a counter kept with them), or
  grants,
  each of which writes only the properties it names; and a change to a
  data source, which writes only the fields it names: its connection under
  `settingsVersion` (raised only by a change to the connection, which also
  reopens its pool), everything else (name, description, sync interval,
  sampling, schemas, statement limit, result lifetime) under its
  `revision`. A form sends the revisions of what it changes, so a change
  to the connection does not refuse a rename read before it.
  The revision of a set of grants is raised too by deleting a group or a
  collection that some of them were on, each deletion by one of its own
  (`raiseCounter`; only a save names the revision it expects), and is checked before anything
  else in a save of them, so whoever still shows those grants meets the
  conflict. A grant made since for a group or a collection that is gone is
  refused by its name in `details.missing`.
- A change to a person is one request in one transaction: their details
  and the groups an administrator chose for them (replacing those, and
  leaving what a sign-in provider gives) succeed or fail together.
- Deleting moves to the trash (an `archivedAt` time, which the trash lists
  each thing with, whatever changed it since); the trash can restore,
  and is the one place from where a thing is
  [deleted for good](#deleting-for-good).
  Something is in the trash when it was put there, or when a collection it
  is in, or the dashboard it belongs to, is; listings, search, recent
  items, pages, cards, and runs all decide it in one place
  (`content/placement.ts`). Something in the trash is not changed, moved,
  or put there again; it comes back only when what holds it is not in the
  trash, and the refusal says to restore that first. A card whose question
  is in the trash is unavailable, and says so to whoever may see the
  question. Being in the trash is not a lack of access: a question built
  on one in the trash stays listed and opens for those who may see it,
  and running it is refused with "This question reads “Orders by month”,
  which is in the trash." (named only to someone who may see that
  question; to anyone else it is a question that does not exist). A
  question's route `GET /api/v1/questions/:id/dependents` says how many
  questions not put in the trash are built directly on it, counting those
  the reader may not see, so it answers only someone who may put the
  question in the trash (for a dashboard's own question, edit its
  dashboard) or change its query (`access/actions.ts`,
  `decideDependents`). Trashing a question asks it as the confirmation
  opens; a dashboard being edited asks it of its own questions, so
  removing one's card can say what stops running: the removal's toast,
  which offers Undo for that card, adds how many stop running once the
  dashboard is saved, when any do.
- Every change to a collection, question, or dashboard (a save, a rename,
  a move, the trash, a restore, deleting for good) sends the revision it read, raises it, and
  answers with the thing. It is decided inside its own transaction, on the
  thing's row locked against that revision and on its place as the
  transaction sees it, so a save authorized for a place it has since left
  is refused. Access is decided first: whether the person may change the
  thing is settled before its revision, its size, or what was sent is
  compared with what is stored. A change of a question's query is
  authorized against the query read before the transaction and compared
  again with the locked row: when they differ, the change is refused (a
  conflict if the revision moved), and the result columns written are
  always those of the query written: the server's, as `describe()` gives
  them or a run of a SQL question stores them; a request carries none, and
  they hold nothing chosen for whoever saved it
  ([Automatic units and bins](#structured-queries)). A change to a question
  answers with the question only to someone who may see it; someone who may
  change it
  but not read its data gets its outline (where it is, its revision, what
  they may do), and no comparison of a query or a size tells them
  anything of it.
- Changes to where a collection is are decided inside their own
  transaction under one lock on the collection tree, so moves made at once
  cannot leave a cycle; the content grants are saved under it too, so a
  grant and a move into a personal collection made at once cannot both be
  kept. A collection whose path does not reach the root or
  a personal collection is refused to everyone. Moving a collection, or
  putting it in the trash or taking it out, hands over or takes away
  everything in it, so it needs `edit` on every collection inside it at
  any depth; and a collection with its own grants, or holding one that
  has them, does not go into a personal collection (which is its owner's
  whatever the grants) until that sharing is removed. A collection's
  `personalOwnerId` is kept with it, so whose tree it is in is read
  without walking up.
- Stored documents (a question's query, chart, and columns; a dashboard's
  filters and cards; settings; snapshots) are checked by their schemas
  when read, and one of a version this release does not know is refused,
  never guessed at. The refusal fails only what reads that one thing
  (`content/unreadable.ts`): listings leave it out (a query of another
  version in their statement, reading nothing of it; a document they read
  and cannot parse with its kind and id logged once); opening it, running
  it, or a card showing it says "This
  question was saved by a newer version of Novi. Update Novi to open it."
  to whoever may see where it is, and answers as a thing that does not
  exist to anyone else; moving it, trashing it, and restoring it read
  only where it is (the snapshot of such a change is the one before it
  with the new place), so an administrator can still put it away, and
  answer its outline. Instance settings a release cannot read fall back
  to the defaults.
- Changes take their locks in one order (`db/transactions.ts`). Content:
  the collection tree's lock, then the draft if the save names one,
  then the content grants' revision, then a
  dashboard's row, then its questions' rows, then collections' own rows.
  Grants, on content as on data: the groups they are given to, then the
  revision.
  A change waits for the tree's lock at most four seconds
  (`lock_timeout`, which then bounds every lock it takes), and a server
  lets at most four of its changes hold a connection for that lock at
  once, the others waiting for their turn as long without one, so changes
  held up by it never take the connections reads and sessions need;
  either wait past its bound is answered "try again". A data source's metadata: the source's
  row, then its tables, then their fields; a save of the source holds its
  row. People: the person's row (several in order of id), then their
  memberships, then the last administrator's lock. A token or a draft
  someone makes holds the content it names, then their row, by which their
  own are counted, and is refused if they were deactivated since their
  request was let in (`identity/subject.ts`, `holdPerson`). Rows whose keys do not
  change are held `FOR NO KEY UPDATE`, which rows referring to them do not
  wait for, but for a change of a source's cache lifetime, which holds
  the source's row `FOR UPDATE` so that a result being written under the
  old lifetime (which holds the row `FOR KEY SHARE` before its entries)
  is written before the change removes the source's entries, or reads the
  new lifetime. A transaction the database gives up
  for another (a deadlock, `40P01`, or a serialization failure, `40001`)
  runs again from the start, up to four times in all, and is then
  answered `unavailable`, "Someone else was changing the same things at
  the same moment. Try again."; it is never a failure of the server.
- A passing moment of the application database is answered `unavailable`
  (which a page offers to try again), never as a failure of the server,
  decided in one place (`db/errors.ts`, `momentaryFailure`):

  | The database | The person reads |
  | --- | --- |
  | gave a transaction up for another (`40P01`, `40001`, after the tries above), ended a lock wait at `lock_timeout` (`55P03`), or cancelled a statement (`57014`) | Someone else was changing the same things at the same moment. Try again. |
  | lost the connection the request ran on (ended by an administrator, a restart, a failover, a proxy, or the idle-in-transaction limit; class `08`; a reset socket) | The server lost its connection to its database for a moment, and nothing was changed. Try again. |
  | lost it as the request's transaction committed, its work done | The server lost its connection to its database while saving, so it cannot tell whether your change was saved. Reload to see, and make it again if it was not. |
  | gave the request no connection in time (every one of the pool's held for longer than it waits, or a new one not opened) | The server could not reach its database in time: its connections were all busy, or the database did not answer. Nothing was changed. Try again in a moment. |

  What an error is follows from where it came from, not from what it
  looks like: the application database's pool marks every error it or
  its connections raise, and only those are answered this way. An error a
  data source's driver throws without describing it (a reset socket, a
  fault of the driver) is the data source's: a person reads that Novi
  could not reach the data source, an administrator the driver's own
  words.

  Every connection a pool opens listens for its own loss for its whole
  life, idle or held, so a lost connection fails the work that held it
  and nothing else: the process goes on, and the pool opens another. The
  log says a connection was lost, without statements' values or rows.
- A collection above one the
  person may see, but that they may not see themselves, is in its path
  without its name: the web app shows it as a restricted collection.

### Text the database can hold

PostgreSQL's `text` and `jsonb` hold every character but one, and only
whole characters:

| Text sent | Unchecked, it would be |
| --- | --- |
| U+0000 (NUL) | Refused by `text` and by `jsonb`, as a failure of the server |
| Half of a surrogate pair (an emoji cut in two) | Saved as U+FFFD, which is other text, in `text`; refused by `jsonb` |
| Anything else: blanks, line breaks, control characters, marks of direction, unassigned characters | Kept as it was sent |

Text is saved as it was sent or refused, never made to fit. One function
in `core` (`storable.ts`, `textProblems`) says which, and it is called
where text is read, before any statement, so no contract says anything of
it and a new route, field, or tool has it:

| Text comes in | Read by |
| --- | --- |
| A route's path, query, and body | The router (`http/router.ts`), before the contract's schemas |
| An agent's tool | The registry (`agents/registry.ts`), before the tool's schema |
| An agent's name for itself | The agents' endpoint (`agents/mcp.ts`) refuses the message, before anything is done for it |
| What an app that [connects by signing in](#connecting-by-signing-in) says of itself, in a document or registering itself | One reader for both (`readClaim` in `agents/authorization/metadata.ts`): a name or an address that cannot be saved is no app's |
| Who a sign-in provider says someone is: at a callback, from a directory, in a proxy's header | One function for every kind (`believable` in `identity/through.ts`). A subject that cannot be saved is a malformed answer; a claim that cannot is no attribute, and a name that cannot is none |
| A data source's listing | [Sync](#sync) leaves out a table or column whose name cannot be saved, and tells the administrator |
| A data source's values | A field's [profile](#sync) lists no values when one cannot be saved |
| A synced source's service | Its names never reach Novi's database: the copy names its tables and columns itself, and the record of how far a sync is says the copy's names. Where a sync goes on from is checked when the service gives it |
| An engine's or a service's error | Quoted with U+FFFD in place of what cannot be saved (`quotable`), so the failure can be told and kept, on the source and in its job |

- A refusal is `invalid-request`, with the text's place in
  `details.issues` ("body.description") and what to do. It never repeats
  the text, and the text is not logged: a request's path that holds some
  is left out of the log.
- Every refusal of a request lists at most 20 places (`listedIssues` in
  `core`), each path and message cut at 1,000 characters and saying so, so
  an answer does not grow with what was sent.
- A request whose bytes are not UTF-8 is refused as such: a body by its one
  reader (`http/body.ts`), an address before its path or query is decoded
  (`addressProblem` in `core`), by the parameter that holds them. Read
  leniently, they would become U+FFFD, or stay as escapes, before anything
  could tell.
- The web app's fake server asks the same two functions, so a test of the
  app meets what the server answers.
- Only what comes in is judged. What is stored is never held to it on its
  way out.

**Text that is not saved** is marked in its contract (`textUse`):

| Mark | On | Means |
| --- | --- | --- |
| `unsaved` | The bodies of runs, downloads, and lists of values; `check_query` and `run_query` | Nothing of the request is saved |
| `source` | Values a data source compares its own with, and a query in its language | In an `unsaved` request it may hold U+0000 and is sent as it is: many engines hold U+0000 in text, and only the engine can say what matches. In a question or a dashboard it is saved, and refused as any text is |
| `password` | A password checked against its hash | It matches no hash, and is told what a wrong password is told: hashing alone would take it for another password (scrypt gives `p` and `p` followed by U+0000 one hash). A password being chosen is held to the rule |

Half a character is refused in a run too: no engine can be sent one, and
most drivers would send U+FFFD in its place, a value nobody asked for. So
are the names in a query, which Novi looks up in its own database. An engine that takes no U+0000 refuses
the value, and that is a refusal of the query, not a source that cannot
be reached. Where an engine's library or protocol would end a statement's
text at U+0000 and run what comes before it, the driver refuses the
statement (`checkWholeText`).

### History

- A history belongs to a question or dashboard. Its list reads at most ten
  snapshots in descending revision order and one more for the last
  comparison. The cursor seals the last revision with the kind, id and
  reader. `compareVersions` in the query library compares neighbours,
  never across a gap. A SQL comparison shows the text and the bindings
  of its variables. A version whose query the reader cannot see is
  unavailable and has no comparison. A field without a readable name
  is shown as “a field you can’t see”, without its path or alias. Card names and changes to their settings are judged
  with today's access. A removed question of the dashboard's own keeps its
  name where the removal itself archived that revision. Listing reads no
  question history for a dashboard.
- A question snapshot is version 1. A dashboard's version 1 embeds its own
  questions, version 2 names their ids and revisions. Opening one reads
  those pairs together. Cards from collections have no recorded question
  revision and use the saved question as it stands today. A format Novi
  cannot read keeps its author and time in the list but cannot be opened
  or restored. A name or chart setting is read as stored.
- Restoring passes the document through the input schema and save of an
  edit, using the revision the reader saw as current. It writes another
  revision, with the selected version's date in `revisions.restored_from`
  so pruning that version leaves the event legible. The thing stays in
  the collection it is in, and one in the trash is refused as an edit of
  it is. A dashboard's own questions are restored
  only through its save, each from its snapshot over its revision today.
  A removed one comes back with its card. One missing, belonging elsewhere
  or unreadable refuses the save. The usual rules for stored unavailable
  cards, wiring and removal apply. The whole save commits together.

### Deleting for good

Nothing takes this back, so it is asked for twice, decided once, and done
whole or not at all (`content/deletion.ts`). It is done to a question, a
dashboard, or a collection that was put in the trash, never to one that is
not there, nor to one that is in the trash only because what holds it is.

- **Who may.** Whoever may put the thing in the trash (`access/actions.ts`,
  the action `delete`): one rule, for every kind. An agent never may.
- **Preview, then deletion.** `GET …/delete-preview` gives the thing's
  revision, what goes with it and what holds it (each counted, and up to
  five of each named where the person may see them: a subscription by whose
  it is, to who may stop it; a draft to its own person alone), and a seal:
  a keyed digest of who asks, the thing, everything that goes or changes,
  each at its revision, what holds it, and every number and name given.
  How many versions and results are kept is said and not sealed: the
  server thins both by itself. `POST …/delete` names the revision and the
  seal. Both are compared again under the locks of the deletion, and when
  either differs (it was restored, someone subscribed to it, a card was
  added, something named was renamed, what held it is gone) nothing is
  deleted and the answer is `conflict`. A thing already deleted answers as
  one that does not exist.
- **One transaction** under the collection tree's lock, held alone, so no
  save of content is under way beside it. Every row that goes or changes
  is locked before what refers to it is read. What refers to content
  without the tree's lock (a subscription, an agent's draft, the limit of
  an agent's token) holds what it names while it writes
  (`db/held-content.ts`), so it is found, or finds the thing gone. A dashboard saved with a card of a question deleted
  since, or a question built on one, is refused, as is restoring a version
  that shows one.

What names a thing that goes either goes too or holds it. A question
someone built on it, and an address strangers are reading, are not taken
from under anyone; what could only fail or point at nothing goes.

| Names what goes | What becomes of it |
| --- | --- |
| What a collection holds, at any depth; a dashboard's own questions | Goes. |
| A question built on it, wherever it is, in the trash too | **Holds**: the deletion is refused and names it, or says that an administrator can see it where the person may not. |
| An open public link to something else whose copy shows it | **Holds**, as above. |
| A question built on it that a dashboard no longer shows and keeps only for its history | Goes: nobody can open it to change it. |
| A card on a dashboard that stays | Goes: the dashboard is saved without it at a new revision, and its history says so. |
| A subscription to it, a public link to it | Ends and goes. |
| An agent's draft that would replace it, shows it, or reads it | Goes. |
| An agent's token limited to a collection that goes | Loses that part of its limit; with none left it is revoked, since a token without a limit reads more. The tokens that end are those the preview counted: one made since refuses the deletion, and none is made for a collection that is gone. An [app](#connecting-by-signing-in) allowed in it that has not traded its code gets nothing for it. |
| Grants on a collection, its history, recent views, kept results, closed links | Go. |
| Older versions of a dashboard that stays | Stay; a card that showed it has nothing to show. |
| Events in Activity, records of runs | Stay: they say what was done. |

Activity records each deletion (`question.delete`, `dashboard.delete`,
`collection.delete`) with who, when, and the thing's name as it was; what
went inside a collection or with a dashboard has an event each, which
names what it went with. No event holds a query, a row, or a secret.

**Adding a table or a column?** `test/support/stored-ids.ts` declares every
table: which of its columns are sealed, hashed, or packed and what is under
each, since no search finds an id there, and what becomes of every column
that can hold the id of content or of a person, or say who someone is, when
either is deleted. Left out are only numbers, times, fixed words, and
foreign keys that delete their row or let go. `test/stored-ids.test.ts`
reads the schema and fails on a table or a column the list lacks, with what
there is to decide. The tests of both deletions fill each column said to
hold something and each foreign key to what they delete, then look for what
went in every column of every table; one that was never filled fails, and
so does a sealed or hashed value in a column not said to hold any.

**The trash empties itself** when an administrator sets how many days it
keeps things (`trashKeptDays`; off on a new installation). The hourly
`empty-trash` job (`jobs/trash.ts`) deletes what was put there longer ago,
oldest first, 100 at a time, looking at 5,000 at most in a sweep. How far
it came is kept in the database: the next sweep goes on from there, and
from the oldest again once it has been through all, so what is held never
keeps it from what lies behind. Each thing is a
transaction of its own that reads the setting and holds it until it ends,
and decides again that the thing is there and older than that: once a
change of the setting is saved nothing goes by the days before it, a sweep
stopped midway leaves whole things, two servers sweeping at once delete
each once, and one restored meanwhile stays. What is held is passed over
until nothing holds it. It is done by Novi, not by a person, and Activity
says so.

### Removing a person

A deactivated person can be removed for good
(`identity/removal.ts`, `POST /api/v1/users/:id/remove`): an administrator
asks, never the person themselves, and only once the person is
deactivated, which the last administrator who can sign in cannot be. As
with content, a preview says what ends and carries a seal the removal
names, and it is one transaction.

| Of theirs | What becomes of it |
| --- | --- |
| Name, address, password, attributes, groups, identities at providers, sessions, links to set a password, tokens, drafts, recent items | Erased. |
| Their own items (their personal collection) | Moved into a collection the administrator chooses, or deleted for good as content is, with what goes with each. What still needs one of them holds the deletion, not the move. |
| Their personal collection itself | Goes, whatever becomes of what was in it, and with it any agent's token of someone else that is limited to it alone. The preview counts those apart from the tokens that end only if its contents are deleted. The person's own are erased with them, and in neither count. |
| Subscriptions they made, public links published as them | End: both read with the person's access. |
| Subscriptions of others that send to them | Go on without them. |
| What they made in shared collections, and its history | Stays. Its history says "Former member". |
| Tables they uploaded | Stay, managed by administrators. |
| Records of the queries they ran | Stay, with nobody's name. |
| Events in Activity | Stay, with a marker in the person's place and without network addresses or the names of their tokens. |

The marker is a random id made for the removal and kept nowhere else, so
events of one removed person can be told to be one person's, and not
whose. The event of the removal itself (`user.remove`) names the
administrator and the marker, never the person. Not covered: text people
wrote that happens to name them (a question called "Lea's plans"), the
server's own logs, and [backups](running.md#removing-a-person).

### Public links

A publication freezes the instructions and approved outputs for drawing the page. Rows come
from running those instructions. Each address has its own copy, even when
two addresses share a dashboard. A copy holds the layout, tabs, filters
and wires, and the questions reachable from the cards, including questions
saved in collections and those used as sources. Each question carries its
own revision. A question on its own is drawn as one card. Stored documents
are versioned and parsed at the database boundary. Version 2 records the
names each question can return and the fields and visibility available to
its builder. Version 1 lacks this evidence. Its addresses stay closed
until an administrator reviews and publishes each one again.

- **Address.** Find a visitor's link by the SHA-256 hash of the bearer
  token, which includes 256 random bits, and by nothing else. As for
  sessions, rotating the installation key leaves addresses usable. The
  review seal is keyed separately.
  Beside the hash, the token is kept sealed by the installation's key,
  bound to its link and field (`sealed_token`). It is the one stored
  secret Novi gives again: by one route (`publicLinkRoutes.address`), an
  action of its own that the access module gives to whoever makes and
  stops links (`mayManageLinks`), while public links are on, and only of a
  link that works. Each time it is given is an event in Activity
  (`public-link.copy`: who, which link, on which item), written in the same
  transaction, so the route is a `POST` and an address that cannot be
  recorded is not given. No other answer holds it, making a link included, nor do
  that event and the logs, and the page asks at each press of Copy and keeps
  nothing. Stopping a link erases it in the same statement, which the
  database holds to (`public_links_stopped_address`). So an administrator's
  account taken over can read every working address, as it could make new
  ones; and a copy of the database with its key holds them, where one
  without the key does not. A link without a sealed token offers no Copy.
  One sealed with a key the server does not have goes on opening for
  visitors, and asking for its address says which key to add.
  A unique serial number gives each link a fixed reference, including
  stopped links. Managers see it on creation, in lists, confirmations,
  Activity and beside the target revision in History. It grants no access.
- **Review.** At repeatable read, decide each question as a query the
  publisher composed, including unchanged SQL, and check every wire.
  Show the tables and the sources of native queries (SQL can read any
  table there). Name omitted cards, each with why it is left out in the
  words its refusal has. Beside them, `care` names the included cards to
  look at, worked out from the same reading: those Everyone cannot see all
  of (`seenByEveryone`: the card's question where it is, and by the rules a
  run has the data it reads, its filters' choices and a limit on rows
  included), those that list
  single rows (`listsRows`), those that read SQL, and the questions that
  will not answer. It also says where Everyone cannot open the dashboard
  itself (`closed`), which stands for the questions that are the
  dashboard's own. It is said and not sealed: a permission changed
  meanwhile does not expire the review. Compare a replacement with the prior
  copy in history's words. Show link destinations as text, including both
  addresses when a destination changes. Every review, including a
  takeover without edits, has one disclosure for all included cards,
  destinations, output names, queries, sources and visitor controls.
  Derive controls from the visitor layout. Show the kind, comparison in
  the filter bar’s words, required and multiple settings, all defaults,
  and each card with the column, step, join path, saved output or SQL
  variable it filters. Tell columns that would read alike there, in the
  table, a join or a lookup, by the name a person or the database wrote,
  or by place where Novi made the name or the names look alike too. Names
  are compared as they look (`asItLooks` in core): what is not drawn, such
  as a joiner, is left out and every blank is a space. They are shown as
  they are written. Where a card's words, its title
  and what the filter lands on, could be another card's, send its place on
  the dashboard, tab by tab, as a piece of its own (`cardNames`). The page
  marks it beside the words and never writes it into them, so no title can
  pass for it. The same mark follows the card to its query, to the choices
  it supplies and to the list of cards left out. Send each name of a review
  (a filter's cards, the fields of a list, tables, output columns) as an
  entry of its own, and show it as an item of a list: a name can hold any
  mark that could be put between two.
  Under a control that is not required, say that a visitor can clear it,
  and what that does: it takes this condition away, and no other. A card
  whose SQL cannot do without the value has no answer then
  (`needsValue`), which the review says, naming it where others keep
  theirs. A default is shown as the control reads it
  (`parameterValuesFor`): several values as a list, a period as one.
  Keep a filter's fixed list whatever its comparison, since it limits what
  a visitor may ask, and leave out what the comparison does not use:
  choices read from the data, and several values.
  Refuse a copy, naming the control, when its default is a value the
  control cannot take: a visit starts from the defaults.
  Show fixed choices or their sources separately. Keep distinct fields by
  source, schema, table, column and role. Quote dotted path segments and
  identify calculated lists by their expression. Name a field as a source
  of choices only if the expression can return its values. Qualify matching
  paths with the data source and, if needed, the card.
  A number of bins, in a filter or a formula too, has to have a width
  as the page opens and whichever filters a visitor clears: judged as the
  page resolves it, with no column's range (`ReviewedScope`), the required
  filters at their defaults, and every other cleared. Where one has none,
  the question is refused, or its card left out, in words that say what to
  do: give the bins a width, filter them to a range, or make the filter
  that holds them required. A visitor who then gives a required
  range by one end alone is asked for both.
  The comparison above the disclosure covers changes alone, and there is
  none for a link not made yet. Keep the
  builder sentences and SQL variable descriptions drawn from the
  authorized queries for future comparisons.
  List the approved outputs, including each addition on replacement: SQL's
  by name, a builder's by its label in the question's table. The names are
  what is compared and approved.
  Review and confirmation each discover SQL names with one fresh
  run per distinct SQL question through the pipeline, outside the
  transaction. One row is enough where the engine declares its kinds.
  Where they are read from the values (SQLite) the run is an ordinary
  one, so the review knows as much of a column as its owner does. Before running anything, ask for required variables
  without defaults, grouped by question. A dashboard must wire them to
  filters. Show the administrator every review value, including each item
  of a multiple selection, and bind them into the seal. Check the exact
  keys by question and require each value. An empty list cannot satisfy a
  required input. Review values are neither saved nor used as visitor defaults.
  The dialog keeps what was typed while the preview is asked again, and only
  the person's own act asks: not a return to the window or the network.
  Rebuild and authorize the graph in another snapshot. Match the exact SQL
  and tags before using any observation. An interruption requires a retry.
  SQL that fails or yields no columns prevents publication. An observation
  never edits the question or substitutes remembered columns for a failure.
  Only the fresh result supplies names, and kinds but for what it could
  not see ([below](#native-queries)). Assign its builder keys
  as on a signed-in rerun, so a review cannot move a saved reference to
  another output.
  A variable shows its name, kind, field and alias when bound, type,
  operator, whether it takes multiple values, whether a value is required
  and its default. For each added
  or changed question, including sources of other questions, the same
  response shows its sentence or SQL and the prior one when changed.
  It identifies the link and its revision at this reading.
- **Share.** Compare saved content and known columns in one snapshot.
  When SQL has no remembered columns, compare the rest of the saved
  content against each address, leaving its approved names in place.
  Offer explicit review for SQL even when no edit is known. Share,
  Admin and file previews run no data source statements. The hash covers the item, names,
  descriptions, queries, charts, dashboard layout, wiring, filters, tabs,
  omissions, output names and ids of tables and SQL sources. Only a difference in those
  choices marks the link as showing an older version. When no replacement
  can be built, the link can still be stopped. Admin skips the comparison.
- **Confirm.** Rebuild the document at repeatable read. Check the keyed
  seal of the publisher, review values and the same content hash. A replacement seal also
  covers the address id and its revision. Item revision counters,
  derived sentences, source display names and columns remembered by a
  run cannot invalidate the review. Store the columns at confirmation
  for questions built on saved SQL. Look up display names at review time.
  Lock the target and included questions against concurrent edits. Replacing
  a copy or stopping an address also requires its link revision.
- **Visit.** Check the address and publisher again for every request.
  Return a projection for drawing, without queries, wires, people or
  collection paths. A value a card's SQL cannot do without is told by the
  ids of the filters that give it, so the page asks for it and requests
  nothing meanwhile; one no filter gives is not told of. The card and choice requests must name that publication.
  After republication a card or choice conflict cancels outstanding
  requests and triggers one fresh document read. Keep compatible choices
  by filter id. A failed read or another conflict waits for Reload.
  Refuse a filter value its comparison cannot use or its fixed list does
  not hold (`visitorMayAsk`, which the page asks before it keeps a choice),
  except the filter's own default, which the review showed.
  A filter that is not required can still be cleared.
  Saved queries resolve only inside the copy. Project live metadata onto
  approved fields before expanding builders, joins, filter choices and
  inputs from other sources. A field's profile is left behind: it is made
  from every row, and a unit or a width chosen from it would tell of rows
  the page does not show. So a grouping by time takes the unit that fits
  the period the page shows, or a month, and bins divide a range it always
  shows or have a width of their own. Direct SQL runs intact and returns its
  current kinds. Before caching or sending a result, keep only approved
  outputs by exact reported name. Refuse an ambiguous match or no
  matching names. On ClickHouse, adding or losing a qualified sibling
  can move a name between joined tables, so the match is ambiguous
  even if the name occurs once. For every SQL input, compare against
  the names from review even after a refresh. Those names also
  distinguish cache entries.
  A builder on SQL starts with the columns observed at review. A later
  signed-in run of the exact SQL and tags, even for a source in the
  trash, can refresh kinds within those names. A shared builder key
  must identify the same output. A changed or deleted saved query leaves
  the published SQL and its columns in place. On a cache miss, check
  the original SQL before and after the statement as for signed-in
  runs. Even checked positions cannot authorize a repeated name. A
  visitor sees only “This question cannot be shown.” on failure.
  A visit never updates a question. A missing table can
  prevent one card from running while the others still answer.
- **A page's cards wait in the browser** (`CardLine`), each to be asked for
  by a request of its own: 12 at a time, the nearest to the window first.
  So one visitor does not fill the link's [line](#running-a-query) on the
  server with cards nobody looks at yet. From the first card refused because
  the line is full or its turn did not come, the page asks for two at a time;
  the others refused with it go back to wait in the page. One of those two
  that is refused is asked for again after about 1, 2, 4 or 8 seconds, by
  how often it was refused, up to half shorter or longer so visitors refused
  together do not come back together. No card is asked for more than five
  times by itself. A refusal by the limits a minute is told at once.

## Queries

A query is one of two kinds, both JSON documents defined in `core`.

### Structured queries

What the question builder edits. A query names a data source, a *source* (a
table, or a saved question read as a table), and a list of *stages*. The
first stage reads the source; each later stage reads the output of the one
before it.

```jsonc
{
  "type": "structured",
  "version": 1,
  "datasourceId": "0193…",
  "source": { "type": "table", "schema": "public", "table": "orders" },
  "stages": [
    {
      "filters": [
        { "type": "call", "fn": "time-relative", "args": [{ "type": "column", "name": "created_at" }],
          "options": { "direction": "last", "amount": 12, "unit": "month", "includeCurrent": false } }
      ],
      "breakouts": [
        { "name": "created_at_month", "expr": { "type": "call", "fn": "time-bucket",
            "args": [{ "type": "column", "name": "created_at" }], "options": { "unit": "month" } } },
        { "name": "category", "expr": { "type": "column", "name": "category", "via": ["product_id"] } }
      ],
      "aggregations": [
        { "name": "sum_total", "expr": { "type": "call", "fn": "sum", "args": [{ "type": "column", "name": "total" }] } }
      ]
    },
    {
      "filters": [
        { "type": "call", "fn": ">", "args": [{ "type": "column", "name": "sum_total" }, { "type": "literal", "value": 1000 }] }
      ],
      "orderBy": [{ "by": { "type": "column", "name": "sum_total" }, "direction": "desc" }]
    }
  ]
}
```

**One expression language.** Filters, custom columns, groupings,
aggregations, join conditions, and row policies are all expressions:
columns, custom columns, literals, and calls of functions from a registry.
Each function declares its kind (scalar or aggregate; window functions are
not supported), its arguments, the type of its result, when its result is
missing, and either each dialect's SQL or an expansion into other
functions, so a new dialect implements a small core. What else shared code
needs to know of one (whether totals of it mean anything, whether it can
make an infinity, whether a repeated row changes it) it declares too, and
none is known by its name ([Adding a function](extending.md#adding-a-function)). Time bucketing,
binning, and relative dates are ordinary functions, and a custom metric
such as `sum(total) / count-distinct(user_id)` needs no special case.

**Typing.** The registry checks how many arguments a call has. The values
of a parameter typed "same" (`coalesce`, `in`, the two sides of `=`, the
values of `case`) and the first argument must share one type, where a
missing value fits any: `coalesce(null, 1, 'x')` is refused, not left to
the database. A cast checks its argument's type (`to-number` reads numbers
and text). A literal is a string, number, boolean, or null, or text marked
`as` a `date`, `datetime`, or `number`; the last is an exact number of up to
38 digits (`9007199254740993`, `0.12345678901234567891`), bound as text and
cast by the dialect to an exact type, so no digit is lost to a double. A
dialect binds a number as it is written or the question is refused with a
message that says the limit: nothing is rounded, saturated, or wrapped on
the way in (SQLite holds whole numbers within 64 bits and doubles that read
back as written; MySQL holds 30 digits after the point, MariaDB 38).

**References and scopes.**

| Reference | Means |
| --- | --- |
| `{ type: "column", name }` | A column of the stage's input: the source in the first stage, the previous stage's output after. |
| `{ type: "column", name, join }` | A column of the explicit join with that alias. A join may read a table or saved question of another data source ([Questions over several data sources](#questions-over-several-data-sources)). |
| `{ type: "column", name, via: [fk, …] }` | A column of the table reached by following foreign keys from the source. The compiler adds the left joins, one per distinct path. This is what makes "Orders by product category" one click, and what lets a dashboard filter reach a card through a key. Only a key whose stored columns match exactly is offered or followed. A broken link names both ends and the reason to someone who can see them. |
| `{ type: "custom", name }` | A custom column of the same stage. |
| `{ type: "output", name }` | In `orderBy` of a stage that groups: one of its groupings or aggregations. |

Joins, custom columns, filters, groupings, and aggregations read the
stage's input scope; a custom column may read those before it; a join's
condition may read the joins before it. `orderBy` reads the outputs of a
stage that groups, and the input of one that does not.

**Names.** Every join, custom column, grouping, and aggregation has a
`name` that `@novi/query` assigns once when the part is added
(`sum_total`, `count`, `count_2`) and that never changes. Later stages,
chart settings, and dashboard wiring refer to names, so renaming a column
for display (its `displayName`) breaks nothing. In an unaggregated stage's
output, joined columns are `alias__name` and columns reached through
foreign keys are the path and name joined by `__`. Names in an output are
unique; a query whose output would repeat one is invalid.

**Stages** make "filter on an aggregate", "average of daily sums", and
"question built on a question" one mechanism. The compiler handles any
number. The builder makes a stage's summaries, groupings, filters,
sorting, limit, joins, custom columns, and listed columns, and a second
stage that only filters what a summary returns (a filter on the result);
it shows and removes the parts of any query it is given. A saved question
is offered as the data, or to join, beside the tables: `GET
/api/v1/datasources/:id/questions` lists, a part at a time and by name,
the source's questions the person may build on (`query` on every table
each reads; for one in SQL, SQL on the source), and says of one in SQL
whose columns are not known until it runs again (`columnsKnown: false`).
The same holds of a builder's question whose column names are used up,
by the rule a question built on it is refused by.
The builder's list of data reads it as every list in parts: each source's
first part, the next as the list is scrolled to its end, and what is
typed in its search from the first part again.
It lists none on a source whose engine builds no questions (no dialect),
and no question written in another of the engine's languages. The builder
offers a source to build on only when its summary says the engine builds
questions (`capabilities.structured`); Browse says of one that does not
which languages its questions are written in, by the summary's
`languages`.

**Defaults the compiler applies.** A stage that groups and has no sort is
sorted by its groupings, a limit or not: it reads every row anyway, and the
sort is of its groups, so "count by month, limit 12" is the first twelve
months each time. Groupings alone (no aggregate) with a limit of their own
are the exception (below). A stage that neither groups nor sorts
keeps the order of the stage before it, written on the outermost
statement; one that groups or sorts replaces it. Missing values sort last
in both directions on every engine. `/` is true division and gives null on
division by zero.

**Some rows.** A stage left with no order (no sort, none kept from the
stage before, and no implied sort by its groupings) takes some rows under
a limit, its own or the most a result holds: "any 10 rows", or, for
groupings alone with a limit of their own, any 10 of their values. The
engine may stop reading once it has them. The query library says so (`describe`, `rowsOf`), and
an answer a limit cut says its rows are some of the table's (`someRows`,
[Results](#results)). Opening a table, a drill to the rows behind a
summary, profiling's sample, and value lists are such stages. Where the
engine reads the table in some order for nothing (`Dialect.freeOrder`,
from what the driver reports), the stage is written in that order, so a
table with such a key gives the same rows each time; elsewhere it is
written with no order, and which rows come is the engine's choice:

| Engine | The order it reads a table in for nothing |
| --- | --- |
| SQLite, PostgreSQL | The primary key, where it is one column (SQLite's rowid, or the key's index read in order, which stops at the limit) |
| MariaDB, MySQL | The primary key, where it is one column (InnoDB keeps rows in its order) |
| ClickHouse | The table's sort key (`ORDER BY`), read in order |
| SQL Server | The primary key, where it is one column (clustered unless the table says otherwise; its index read in order, which stops at the limit) |
| DuckDB, Redshift, Databricks, Snowflake, InfluxDB, BigQuery, Trino, Amazon Athena | None: every order is a sort of every row read |

Groupings alone with no sort under a limit, as a value list asks, are
written `SELECT DISTINCT`, which MariaDB, MySQL, DuckDB, and
ClickHouse stop reading at the limit (their `GROUP BY` reads every row
first). PostgreSQL reads every row for either, unless the column has an
index, so a value list looks at a large table's first rows before it
([Value lists](#running-a-query)). A person's sort is always written as
given. A question that needs the same rows each time sorts them.

**A complete order.** Where a sorted stage's limit cuts rows and where rows
leave the statement, the order is complete, so the same question picks
and shows the same rows every time. After what the person sorted by come,
in this order of preference: the groupings, in their order; for rows of
one table joined only through foreign keys, its primary key; for a stage
after a summary, the summary's groupings. Each is ascending, missing
values last, and a column the person's sort already names is not added
again. Where none exists (a table without a key), rows that tie on the
person's sort still tie, and a limit among them keeps some of them:
nothing is sorted by every column, which an engine does by reading all of
the table. Rows that differ only in a column that cannot be sorted, or in
text a case-insensitive collation calls equal, still tie. It does not
promise the order of text: text is ordered by the engine's collation for
the column (byte order on SQLite, DuckDB, ClickHouse, and BigQuery by default; the
database's or column's collation on PostgreSQL, Redshift, and MySQL;
UTF-16 code units, under a binary collation the dialect names, on SQL
Server), which Novi does not override. So where text decides the order, two
engines may show rows in a different order, and a limit may keep
different rows; numbers, times, and booleans order the same on every
engine.

**Bins.** `bin` puts a number in the bin whose lower edge is the largest
edge not above it, and names the bin by that edge (`@novi/core`'s
`bins.ts`).

| Numbers | Bins | Filter on a bin, click on it |
| --- | --- | --- |
| Whole numbers and decimals, in bins of a whole width from a whole origin | Exact: the number less how far past its bin's start it lies, from remainders that never leave the column's type (`(x % w + (2w − o mod w)) % w`), so 9223372036854775807 in bins of 10 from −10 is 9223372036854775800 | A range of the column with exact edges (`exactBin`), as digits where a double would change them; the bin itself where an edge is past what the type holds |
| Doubles within 2^50 bins of the origin | Edge `k` is `(k × a + b) / p` in doubles, where `p` is a power of ten and `a` and `b` are the width and the origin times `p` (`binEdges`), so 0.6 is the edge of the sixth bin of 0.1 | A range of the column (`binIsRange`) |
| Doubles 2^55 widths or more from zero | Each is its own bin: the doubles there are more than four widths apart | A range from the double to the next; the largest double's bin is compared itself |
| Doubles between those, and other numbers in fractional bins | What the computation in doubles gives, the same on every engine, but not ranges: neighbouring edges round together (1e16's edges in bins of one are 1e16 and 1e16 + 2) | The bin itself, compared as computed |

The grouping, a filter on a bin, a filter on it a step later (moved into
the step that made it), and the click on it (`binRange`) agree, so the rows
a bin counts are the rows its filter and its drill select. A filter that is
a range touches the column as stored; one on the bin itself reads every
row. A decimal in a fractional bin is binned as the engine makes it a
double, which is the nearest double only while its digits fit one:
ClickHouse divides the digits, as a double, by a power of ten. Bins of
doubles wider than 2^960, or starting more than 2^1000 from zero or 2^1000
widths from it, are refused: their edges could pass a double's range.

**Automatic units and bins.** A grouping by time may leave its unit to
Novi (`"unit": "auto"`), and bins may be given as a number of them
(`"count": 10`), which is about how many there are: their width is a round
number, and the largest value may start one more. What a run takes is
decided from the question and what is already known of the column
(`automatic.ts` in `@novi/query`): no statement is run to find out.

| The column | A time's unit | The range the bins divide |
| --- | --- | --- |
| Held to a period or a range by the question's filters | The finest giving at most 100 points over it (`CHART_POINTS`) | That range, within the column's own where that is known |
| Held at one end, its own range known | The same, from that end to the column's | From that end to the column's |
| Held at one end, its own range not known | A month (`DEFAULT_TIME_UNIT`) | From that end to a sample's, with the warning `bins-may-not-fit` |
| Not held, its own range known | The finest giving at most 100 points over that range | That range |
| Not held, its own range not known | A month | A sample's, with the warning; refused where there is no profile |

- **What holds a column** (`held.ts`) is every condition its rows meet: the
  step's own filters, a dashboard's among them, those of the steps and the
  saved questions it reads, and for a time those a later step puts on the
  grouping. Each is read by the rules the compiler writes it by
  (`conditions.ts`), so filters that keep the same rows take the same
  unit. Filters joined by "or" hold it from the first of them to the last,
  relative periods too: the previous 7 days or the previous 30 are the 30.
  One of them that no value meets (a period that ends where it starts)
  counts for nothing. A condition that is not a comparison with constants
  or a relative period holds nothing.
- **What is kept of the filters is small whatever they join**: two ends,
  and one relative period of each unit, since two of one unit that both
  hold are the units they share (`together`). So a filter that would
  multiply out to millions of combinations is read in one pass.
- **Bins follow the filters only where nothing reads them**: a grouping of
  the last step, in a question no other question reads (`asSource`). A
  number of bins anywhere else (in a condition, in a formula, in a step
  another step follows, in a question another is built on or joins) divides
  the column's own range alone. So "the bin at 50", a filter on a bin's
  count, and all that is built on a saved question select the same rows
  whatever the question is filtered to.
- **A relative period counts by its length**, the most buckets it can
  hold wherever it lies ("the previous month" is 31 days), not by when it
  is. So the same period takes the same unit at any time, and the runs of
  it share a statement and its answer.
- **A column's own range is known** only from a profile that read the whole
  table ([Sync](#sync)). Someone whose rows are limited is given no
  profile, nor is a [public page](#public-links): there the unit is the
  default, and bins need a width, or a range where they follow the filters.
- **What is stored of a question says what it asks**, and nothing chosen:
  its columns are kept as "Created at: Automatic", with no unit, and
  "Total: about 10 bins", with no width (`unchosenColumns`). What is chosen
  follows what a reader may know of the data, so every place that gives a
  saved question's columns (the question, a version of it, a dashboard's
  card, an agent's tools) works them out for its reader as that reader's
  own run does (`columnsFor`), and no run stores what it chose.
- A run holds all of this. A page may not: it reads the questions and the
  tables under the one shown, but not a table the person may not see, nor
  the unit an automatic grouping of a saved question takes in this one,
  through whichever steps its column comes. There the unit is a guess
  (`isCertain`), and the page says none until the answer does. The unit an
  answer took is said of the grouping it was asked, and of no other the
  person is about to choose.
- Points are counted on the report's clock and week, as buckets are (R3),
  through a change of the clock too: an hour it reads again after another
  is counted with it (`holdsAtMost`). A relative period does not say which
  night it is, so it counts as the longest its zone gives it
  (`mostBuckets`): an hour in New York holds up to 120 minutes, the night
  clocks go back, so "this hour" there is one hour on any day.
- A date is never cut finer than a day, nor a column already in months
  finer than months. A period too long for a hundred years' points is by
  year.
- `auto` is a unit of a step's grouping and nowhere else: a filter or a
  column computed from a bucket names its unit, and any other unit is
  refused, never guessed. A release that does not know `auto` refuses the
  question at that option. A question saved with a unit keeps it.
- The unit is written into the question as the run is prepared
  (`withUnitsTaken`), so the compiler, the answer's columns ("Created at:
  Week", with their `unit`), and all that reads them (axes, clicks,
  cross-filters, downloads, reports, public pages) hold a unit like any
  other. A click filters the bucket or the bin of the answer it was made
  on, whatever the question would take since. A click that filters a
  summary adds a step that reads the bins, so the question it leads to
  names their width as it was drawn (`withStepAfter`). A saved question
  read as data takes its units from its own filters: those of what reads
  it do not cut it again.

A histogram of numbers the query did not bin is binned by Herceg. A click
on one of its bins is a range from the bin's start to its end, its end
left out, but the last bin's, which holds the largest value
(`ClickedValue.closed`); its drill is `>=` the start and `<` the end, or
`<=` the last bin's end. On a question of rows that drill is "See these
…" (`drills`, below): the question filtered to the bin.

**Rules every engine keeps.** A question gives the same answer on every
engine Novi supports, or it is refused. R1 to R4 are about times and are in
[Time](#time).

| Rule | Says |
| --- | --- |
| R5. A missing value is not anything | Comparisons with a missing value are false and their negations true (truth table below). `= null` asks whether a value is missing and `!= null` whether it is present. A list that holds a missing value matches a missing value in `in` and `not-in`. |
| R6. A function means the same everywhere | A function a dialect cannot write with the same meaning is not offered for it (`supportedFunctions`), nor one it can write so for some types only, of the others (`Dialect.withheld`). `round` halves away from zero and takes negative digits; `variance` and `stddev` are the sample statistics, computed without cancelling; `to-number` reads one grammar; matching that ignores case uses Unicode's simple case folding; `lower` and `upper` map each character to one; `substring` counts a start before the first character as positions before it, as SQL does, and takes no characters for a length below none. A quotient is a double on every engine, computed alike: each operand is first rounded to a double, then divided, so where an operand has more than 15 digits the answer may be a few units in its last place from the exact quotient, the same everywhere (`9007199254740993 ÷ 3` is `3002399751580330.5`, where the exact quotient `3002399751580331` is itself a double; `quotients.test.ts`). An exact whole number used in equality or a list of choices can match a double only if that double represents it exactly (`9007199254740993` cannot match `9007199254740992`). Fractional choices and ordered comparisons use the nearest double. A number already rounded to a double has lost the original digits. For example, a numeric literal rounded to `9007199254740992` can match that double. A whole number or a decimal is compared with a number exactly, so a choice that is no value of the column's type (a fraction against whole numbers, a number past the type's range) matches nothing and the rest of a list still applies (`lists.test.ts`). What may differ between engines is stated, and nothing else: the last places of a sum or an average of doubles (each within `n · 2^-53 · Σ\|x\|` of the exact one), and since a sum is the engine's own, a formula built on a sum at the range's edge can differ by far more than its last places (`[MAX, 2^960, -MAX]` sums to `9.7e288` on SQLite and to 0 on the others, and a margin built on it is 1 on one and missing on the others); the last place of a median or a percentile between two values, and whether one whose step between them leaves the range is missing or finite (Aggregates of doubles, below); where a double leaves the range in arithmetic for each row or in a running sum, an engine that fails there fails the question with the one message for a number too large, where the others give missing, since guarding it would cost past the budget (Numbers past what an engine holds, below); which of missing or the answer over the finite values an aggregate gives for a group holding an infinity (the table there); the order of text; and the few clock changes ClickHouse reads by its own clock ([Data sources](#data-sources)). |
| R7. Nothing makes the compiler do unbounded work | Limits below, each refused with a message the person can act on. |

R5, for a condition `c` on a value that may be missing:

| The value | `x = 1` | `not (x = 1)`, `x != 1` | `x in (1, 2)` | `x in (1, null)` | `x not-in (1, 2)` | `x not-in (1, null)` | `x is-null`, `x = null` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | true | false | true | true | false | false | false |
| 3 | false | true | false | false | true | true | false |
| missing | false | true | false | true | true | false | true |

`and`, `or`, and `not` read a missing condition as false. In a custom
column a condition is true or false, never missing. Each function's
`missing` rule says when its result is missing:

| Rule | Missing when | Functions |
| --- | --- | --- |
| `any` | Any argument is missing (and where its description says, such as dividing by zero or `sqrt` of a negative) | Arithmetic, text functions, casts, `time-bucket`, `time-part`, `time-diff`, `time-add`, `bin` |
| `all` | Every argument is missing | `coalesce` |
| `never` | Never | Comparisons and conditions, `concat` (missing parts are left out), `count`, `count-distinct`, `count-if`, `approx-distinct` |
| `no-values` | Its group has no value present | `sum`, `avg`, `min`, `max`, `median`, `percentile`, `variance`, `stddev`, `sum-if` |
| `described` | As its description says | `case` (no condition holds and there is no value for that), `share` (0 when no row matches) |

**Functions with one grammar.** `to-number` reads an optional sign, digits
with an optional decimal point (`5.`, `.5`), and an optional exponent of up
to three digits, with spaces around; anything else (`1_000`, `0x10`, `1,5`,
`Infinity`, text) is missing, as is a number past a double's range.
`round(x, digits)` rounds the number as it is written (1.005 to two places
is 1.01), once: no conversion on the way rounds it first, over the whole
range of its type (1e100 to two places is 1e100; a double from 1e19 is
already whole, and its digits are rounded as a whole decimal). A number
constant past 64 bits (1e100) is a double. `approx-distinct`
is offered only where the engine has an approximate distinct count
(DuckDB, ClickHouse, Redshift, Snowflake); it is not additive.

**Numbers past what an engine holds.** A double past a double's range is
never infinite or not a number in an answer, and never so to a later step:
it is missing, or the question fails with the message for a number too
large. Which, depends on where it is computed:

| Computed | Engines that hold infinity (SQLite, DuckDB, ClickHouse, Databricks, and Snowflake as far as its documentation says) | Engines that fail (PostgreSQL, Redshift, MySQL, MariaDB, SQL Server) |
| --- | --- | --- |
| For each row: `+`, `-`, `*`, `/` of doubles | The engine's own operator; past the range, missing; too near zero, zero | The engine's own operator; past the range, the question fails (`NUMBER_OVERFLOW`); too near zero, it fails on PostgreSQL and Redshift (`NUMBER_UNDERFLOW`) and is zero on MySQL and MariaDB, and on SQL Server the nearest double, however small |
| For each row: `to-number`, `power`, `exp`, `log`, `sqrt` | Missing past the range, zero below it | The same, never failing |
| Once for each group: arithmetic on aggregates (a ratio, a margin, growth) | Missing past the range, zero below it | The same, never failing: guarded exactly (`guardedSum`, `guardedProduct`, `exactDivide` in `dialects/doubles.ts`) |
| `sum`, `avg` of doubles | The engine's own; missing where a running total leaves the range | The engine's own; where a running total leaves the range, the question fails on PostgreSQL, Redshift, and SQL Server, and the answer is missing on MySQL and MariaDB |

BigQuery holds infinity and still fails a statement whose doubles pass the
range, so its dialect writes each step with the function that answers
missing there (`SAFE_ADD`, `SAFE_MULTIPLY`, `SAFE_DIVIDE`): it answers as the
first column says.

Dividing by zero, or by a divisor that is not finite, is missing. The
edge of the per-group guards is where IEEE 754 rounding puts it: a result
past the range is one that rounds to infinity, and a product too small to
hold is one of at most 2^-1075, decided exactly (by Dekker's product where
its 53 bits round to 2^-1075 itself). Powers and exponentials are within a
few units in the last place of the exact value, as engines' math libraries
give them, so a result within that of the largest double may be it or
missing. `exp`'s edges are decided by its argument; a power's by its
logarithm, and within 10^-9 of an edge by the product of its square root
with itself (`powerWriter`).

MySQL and MariaDB refuse a product, a sum, or a total of decimals whose
columns are declared with more digits together than they compute exactly
(their row in [Data sources](#data-sources)), whatever the values. The
refusal names the columns and what a person can do: fewer factors in one
step, column types with fewer digits, or “As a number” on one of them for
an approximate answer. Over money (`DECIMAL(19, 4)`), quantities
(`DECIMAL(10, 2)`), and rates (`DECIMAL(9, 6)`), products of each choice
of factors (`decimals.test.ts`):

| Factors | Products | Refused |
| --- | --- | --- |
| 2 | 9 | 0 |
| 3 | 27 | 0 |
| 4 | 81 | 9 |
| 5 | 243 | 121 |

MariaDB computed each refused one exactly for the values tried: the rule
is held to the declared digits, which the values rarely fill.

The compiler marks each value that may not be finite (a stored double, a
result of arithmetic on an engine that holds infinity, a sum, an average,
a variance, a smallest or largest of doubles: `Compiled.nonFinite`) and
makes it missing through `Dialect.finite` only where something would tell
it apart: a comparison, a function that would make it finite, a grouping,
a sort, a step after. An answer's own columns are read as the engine gives
them, and the driver turns a value that is not finite into missing
(`nonFinite`), so a plain sum is the engine's `SUM` and nothing more.

That is an edge, stated: for each row, arithmetic of doubles is left to
the engine, because guarding it costs past the budget below: guarded on
each row, a weighted average of a million rows took three times the plain
statement's time on PostgreSQL and four on SQLite.

**What the rules cost.** Two things hold it: `packages/sql/test/cost.test.ts`
what is the same on every run, and `node scripts/measure-statements.mjs` the
times ([how](running.md#the-cost-of-statements)). On ordinary values, on every
engine the tests run, a ratio of two
sums, a margin, growth, a weighted average, a sum for each group, a count
for each day or text, a range of days, and a join on whole numbers are
planned as the plain statement a person would write: read from each
engine's own plan (`test/plans.ts`), each table is read once, the
aggregate states are the plain statement's (ClickHouse adds a count of
rows beside a sum of 32-bit whole numbers, to know it fits 64 bits; a
count for each day keeps a total beside it where a stored date can show
blank, since the days are grouped as stored and then merged), and
no arithmetic check for values ordinary tables do not hold is computed for each row;
MariaDB's and MySQL's plans show the tables read and not where an
expression is computed. Their text is at most 30 times the plain text.
Their time over a million rows aims at 1.15 times the plain statement's
with the same bound parameters, measured in interleaved pairs, by processor
time where the engine runs in the measuring process and by the clock where
it is a server, and is reported with its spread. No test holds it: a time
is evidence, not a verdict. An engine that another stands in for is not
timed. SQLite keeps a blank as text among numbers, so each number
read is compared with the empty text: its aims are 1.4 for a ratio, a
margin and growth, 1.45 for a weighted average, 1.5 for the join and 1.8
for a sum for each whole number. SQLite can store unreadable text even between two valid
days. Its three-day range keeps the index and checks each candidate.
A day identical to SQLite's `DATE` output passes directly. Other spellings
go to the result reader, excluding text with a zero byte that would cut
the value short. The aim for this count is four times the bare range,
which takes about 0.04 ms for 3,000 rows on the million-row fixture.

A wall-clock time moved in a named zone, once and five
times (a day and an hour in turn), is measured the same way against the same
moves of the stored reading with no zone, each engine's aim a little
over what it reached: one move takes 2.6 times the plain statement's
time on ClickHouse, 3.3 on InfluxDB, 3.9 on SQLite, 6.9 on a PostgreSQL
17 server and 10.5 on PGlite, 17 on DuckDB, 38 on MariaDB, and 29 and 46 on
MySQL 8.0 and 8.4; five take 6.2, 7.7, 9.4, 99 and 63, 63, 98, and 70 and 106. Redshift's planner may copy each part into
each of its uses, so it is refused five. The aim was 3 for one move. Where a zone's conversions are the engine's own,
each costs several plain moves (on DuckDB a move of a `TIMESTAMP` is
about 18 ns a row, a conversion through ICU about 70), and R2 takes two
to show the stored reading as its instant does (a reading the zone skips
becomes the one after the change) and two to show the moved one; SQLite
calls two functions Novi gives it (`novi_iso_instant`,
`novi_move_local`); MariaDB and MySQL convert from UTC alone, checking
the offsets either side of each reading, and compute each copy of a part
a writer repeats; so does InfluxDB, whose text is 58 times the plain
text for one move and 162 for five, a quarter of it the check, on each
copy of a reading, that its time is before 2100. Each engine's aims and
text budgets are in its descriptor (`differences.costs`), and that each
statement grows by a step for each move is asserted. A step that groups is written as
two selects where something combines its aggregates: the inner one groups
and computes each grouping and each distinct aggregate once, as the
engine's own aggregate of the column as stored, so an index, a sort key,
or a projection that serves the plain aggregate still serves it; the one
around it computes what combines them once for each group, sorts, and
limits (`compile/groups.ts`).

**Aggregates of doubles.** No aggregate is infinite or not a number inside
a statement or in an answer, and none fails for the size of its values but
where an engine's own sum fails a running total past the range (below).
Over finite values each is near its exact value:

- `sum` is the engine's own `SUM`: within `n · 2^-53 · Σ|x|` of the exact
  sum of `n` values. `avg` is the engine's own `AVG`, except on PostgreSQL
  and Redshift, whose `AVG` fails on values far apart, where it is `sum`
  over `count`.
- `median` and `percentile` are the engine's own continuous quantile of
  the values as stored (`quantileOf`): the value at position `p · (n - 1)`,
  or the engine's step between the values either side, never a value
  changed on the way in, so the median of the smallest double is itself.
  Engines step in their own order (DuckDB as `a · (1 - f) + b · f`, the
  others as `a + f · (b - a)`), so an answer between two values may differ
  in its last place; where the second form leaves the range (two values
  near the largest double, of opposite signs) the answer is missing, and
  on DuckDB it is the value between. ClickHouse steps from a value even at
  its own position, so there such a position beside a value past the range
  from it is missing; its 0th percentile is the smallest value. InfluxDB's
  median is the mean of the two middle values, `(a + b) / 2`, so it is
  missing where their sum leaves the range (two values near the largest
  double of one sign, even equal ones) and 0 for the largest double and
  its negative; its percentile is missing for a step between two different
  values near the largest double (a quarter of it and half of it, in the
  test). Keeping
  every step finite would take a second quantile of each group's values,
  which took DuckDB 1.8 times the median's time.
- `variance` and `stddev` are the engine's own sample statistics, missing
  where the variance leaves the range, but for MySQL 8.4, which fails the
  question there (`NUMBER_OVERFLOW`), as 8.0.28 does not; on MySQL and MariaDB `stddev` is the
  root of the variance (MariaDB's own gives the largest double there).
  Where the engine computes the squares of the values (PostgreSQL), a value
  of more than 2^440 makes them missing: the variance of four 1e308 is
  missing there and 0 elsewhere. BigQuery computes both of whole numbers
  and decimals only: its own are not stable over doubles, and no exact type
  of its holds every double.
- On MySQL and MariaDB a derived table holds a sum, an average, or a
  variance past the range as the largest double, so one of exactly the
  largest double is read as past the range (`Dialect.finite`), as is the
  negative of it, which a variance that is not a number becomes.

`packages/sql/test/aggregates.test.ts` holds every aggregate of the
registry to this, on every engine, over values that are not finite placed
first, last, and apart among 300,000 rows read by several threads, shown
and passed to a step after. Where a group holds a stored infinity or not a
number, or its running total leaves the range, an aggregate is missing or
the answer over the group's finite values, as each engine gives it; that
is an edge, stated:

| Aggregate | SQLite | DuckDB | PostgreSQL | Redshift | ClickHouse | MySQL, MariaDB |
| --- | --- | --- | --- | --- | --- | --- |
| `count`, `count-distinct`, `approx-distinct` of the column | Count an infinity (not a number is stored as missing) | Count them | Count them | Count them | Count them | Store neither |
| `sum`, `avg` with an infinity or not a number | Missing; not a number is left out | Missing | Missing | Missing | Missing | |
| `sum`, `avg` whose running total leaves the range | Missing | Missing | Fails (`NUMBER_OVERFLOW`) | Fails | Missing | Missing |
| `min` | Missing with minus infinity | The same | The same | The same | The same | |
| `max` | Missing with infinity | Missing with infinity or not a number | The same as DuckDB | The same | Missing with infinity; not a number is left out | |
| `variance`, `stddev` with an infinity or not a number | Over the finite values | Missing | Missing | Not offered | Missing | |
| `variance`, `stddev` past the range | Missing | Missing | Missing | Not offered | Missing | Missing, but MySQL 8.4 fails (`NUMBER_OVERFLOW`) |
| `median`, `percentile` | Not offered | Over the finite values | The same | The same | The same | Not offered |
| `count-if`, `sum-if`, `share` | Over the finite values | The same | The same | The same | The same | |

SQL Server stores neither, and fails where a running total leaves the
range.

**Stored values read as missing.** A dialect may read a stored column
through an expression (`Dialect.storedRead`), on every path a column is
read: a table's, a hand-written question's, a saved question's, a field
filter's, and each subquery that passes the column on. A double stored as
an infinity or as not a number (PostgreSQL, Redshift, DuckDB, ClickHouse;
SQLite stores not a number as missing) is missing wherever a statement
would tell it apart: found by "is missing", false in comparisons, grouped
with the missing, and missing in an answer. So is PostgreSQL's `numeric`
not a number or infinite, which its driver hands over as missing: it is a
number where `SCALE` says so, and is compared as stored only with that
check beside it, since a `numeric` past a double's range cannot be
compared with a double's infinity. So is a date stored as infinite
(PostgreSQL's and DuckDB's `infinity`), a number where `ISFINITE` says so.
So is a blank in a SQLite table's column of numbers, which SQLite keeps as
text and would average as zero; a column of the primary key, and one of a
SQL question, whose values the statement checks, hold none
(`StoredFacts.complete`).
A comparison with a constant
compares the column as stored, bounded by the infinity on the far side
(`x > 0` is `x > 0 AND x < +∞`), so indexes, sort keys, and zone maps
still apply. Two such columns compared for equality (a join's key)
compare as stored, with one bounded by the infinities beside it, so an
index serves the join (SQLite looks each key up; PostgreSQL joins on the
bare columns). A group or a sort by such a column is by the column made
missing where it is not finite, which merges the infinities with the
missing: no index order or sort key serves that, so read in one pass,
SQLite and PostgreSQL sort or hash every row and ClickHouse does not read
in its sort key's order. Where the engine keeps the table in the double's
order for nothing (the first column of `Dialect.freeOrder`: the table's
key of one column, or ClickHouse's sort key), a sort by it under a limit
reads in two branches, each limited: the finite values in stored order (a
range the key serves) and the missing ones apart (`StoredRead.absent`,
the ranges past the infinities); the stage sorts the two together as the
rule says, over at most twice the limit (`storedOrder`). A grouping by
such a double that is the table's key of one column, sorted by it under a
limit, reads the rows between the least and the greatest of its first
values in the sort's order, and the missing ones (`storedGroups`). On
three million rows:

| Engine | First 100 rows by the double, one pass | Two branches | First 100 groups, one pass | Two branches |
| --- | --- | --- | --- | --- |
| PostgreSQL 17 | 59 ms | 0.5 ms (103 rows read) | 51 ms | 0.3 ms (303 rows read) |
| PGlite | 325 ms | 0.4 ms | 1,030 ms | 0.6 ms |
| SQLite | 78 ms | under 0.1 ms | 606 ms | 0.1 ms |
| ClickHouse (sort key) | 3 million rows read | 16 thousand rows read, 7 ms to 4 ms | 3 million rows read | Not narrowed |

Not covered: a grouping by ClickHouse's sort key, whose values repeat, so
finding its first groups' bound reads the whole table (it is left in one
pass, 1.3 times the plain statement's time on 200,000 rows); a double
with an index of its own that is not the table's key, which the metadata
does not report (one pass: PostgreSQL 17 59 ms on three million rows,
MariaDB 2.8 s and ClickHouse 21 million rows read on twenty million);
and DuckDB, Redshift, Databricks, InfluxDB, BigQuery, Trino, and Athena, which keep no order to read. The cost
test holds both plans on every engine. Aggregates read the column as stored, so they cost what the
plain aggregate does: each is missing over such a value, or the answer
over the finite values, as the table above says. A hand-written question run on its own returns what the database
holds, and its driver reports a value that is not finite as missing
(`nonFinite`).

The same hook reads MySQL's and MariaDB's other stored values as they
are shown:

| Stored | Read as | A filter on it |
| --- | --- | --- |
| A number offered as true or false (`TINYINT(1)`, `BIT(1)`) holding -1 or 2 | True: not zero | For false, the stored column equal to 0; for true, not 0 (an index range of two intervals) |
| A `DATE`, `DATETIME`, or `TIMESTAMP` that names no day: the zero date, a zero month or day, a day the month does not have (`2024-02-31`), or year 0 | Missing, whatever the SQL mode let the server store | A range of the stored column, and the day checked beside it (`StoredRead.present`) |
| Text of any character set and collation | `utf8mb4` by code point | The stored column first, then the text exactly; two columns under one binary collation without padding are compared as stored (`StoredRead.key`) |

Times are read through the hook before `time.read`, rather than inside
it, because the hook is the one place every path asks: a hand-written
question's columns never pass through `time.read`, and a filter compares
the stored column, where only `present` can reach. The driver checks the
same of a hand-written question's values run on its own.

Whole-number arithmetic never wraps, and never fails or narrows on a result
the widest type the dialect computes it in holds:

| Engine | Whole numbers are computed as | Past that |
| --- | --- | --- |
| SQLite | 64-bit integers (`novi_add`, `novi_sub`, `novi_mul`) | Fails with `NUMBER_OVERFLOW` |
| PostgreSQL, Redshift, Trino, Amazon Athena | `bigint` | Fails with `NUMBER_OVERFLOW` |
| DuckDB | `HUGEINT` (128 bits), which every sum, difference, and bin of 64-bit numbers fits | Fails with `NUMBER_OVERFLOW`; `UHUGEINT` columns are not offered |
| ClickHouse | `Int64` to `Int256` and `Decimal64` to `Decimal256`, chosen by the operands' digits | Refused before it runs, past 76 digits |
| Databricks | `DECIMAL(38, 0)`, since its whole numbers wrap where `ANSI_MODE` is off, which a statement cannot ask | Fails with `NUMBER_OVERFLOW` past 38 digits, whichever way `ANSI_MODE` is set |
| InfluxDB | `DECIMAL(38, 0)`, and sums `DECIMAL(76, 0)`, since DataFusion's whole numbers and sums wrap | Fails with `NUMBER_OVERFLOW` past 38 digits |
| BigQuery | `INT64`; products of decimals `BIGNUMERIC`, of at most 38 places | Fails with `NUMBER_OVERFLOW`; a product of decimals that may need more places is refused before it runs |
| SQL Server | `bigint`; a total as `decimal(38, 0)`, and one of 32-bit numbers as `bigint` | Fails with `NUMBER_OVERFLOW` |
| Snowflake | `NUMBER(38, 0)`, its widest | Fails with `NUMBER_OVERFLOW` past 38 digits; `DECFLOAT` columns are not added or multiplied |
| MySQL, MariaDB | As their row in [Data sources](#data-sources) says | |

**Limits (R7).**

| Limit | Value | Where |
| --- | --- | --- |
| Nesting of one expression | 64 levels | `MAX_EXPR_DEPTH`, `core/src/expr.ts`: refused when the query is parsed, and by the formula reader as it reads, in words |
| Values of one call | 1,000 | `MAX_CALL_ARGS`, `core/src/expr.ts`: refused when the query is parsed, and by the formula reader |
| One statement's text and bound values | 4,000,000 characters | `MAX_STATEMENT_SIZE`, `sql/src/sql.ts`: refused the moment a fragment would pass it |
| Saved question bodies one statement holds, repeats counted | 64 | `MAX_QUESTION_READS`, `sql/src/compile/query.ts` |
| Reads of tables in one statement, repeats counted | 256 | `MAX_TABLE_READS`, `sql/src/compile/query.ts` |

Custom columns built on each other are computed once each, one subquery
per level of dependency, so a chain in which each uses the one before twice
grows the statement linearly. A dialect whose planner would merge those
subqueries back, copying each definition into its uses, names a `fence`
that stops it (`OFFSET 0` on PostgreSQL). Each subquery passes on only
the columns and custom columns a later one reads, so a chain carries one
value from level to level, not every one before it. Where rows pass one
for one from the first subquery to the step's own select (the step
neither groups nor filters on a custom column, and keeps the table's key
order or none), the step's row limit picks its rows in the first, so the
levels after it are computed for those rows only. The query library's
walks over custom columns visit each once.

A dialect's writer may also write an argument more than once: a guard
tests a double before computing with it, a reading is converted through
the offsets either side of it. An argument it repeats whose SQL is 500
characters or more (64 in the select around a step that groups, where
each part is computed once for each group) is computed once, as a custom
column of the step in a subquery before the step's own
(`compile/share.ts`), found by compiling the step once on trial. A
stored date and time that time functions read is read through one
function of the compiler's own (`AS_INSTANT`), computed once for each row
in that way wherever a writer repeats it or several functions read it,
whatever its size; elsewhere the function reads the column itself, and a
reading stored in the report's own zone is the reading its instant shows
(through `shownLocal` where that is shorter). A moved time stays the
reading shown where the dialect shows one in a step, and an instant
elsewhere, and SQLite moves it in one call (`TimeDialect.moveInstant`).
So a chain of guarded arithmetic, or of moved times, grows linearly too:
ten moves of an instant, by a day and an hour in turn, are 0.5 KB on
SQLite, 3 KB on DuckDB, PostgreSQL, and ClickHouse, 31 KB on MariaDB, and
22 KB on MySQL (whose conversions from UTC alone check a reading's
offsets either side and the range of the server's zones), and of a
wall-clock time 37 and 27 KB on those two. Its cost grows by about a
move's each move, so no chain is refused for its length on these
engines: over a million instants, the latest moved one and ten times in
New York takes 1.6 and 11 times the same moves with no zone on SQLite,
2.2 and 20 on DuckDB, 6.5 and 69 on PostgreSQL (PGlite), 2.9 and 11 on
ClickHouse, and 18 and 132 on MariaDB; ten moves of a wall-clock time
take 16, 101, 98, 12, and 165 times
([how to time them](running.md#the-cost-of-statements);
[MySQL's](running.md#mysql-and-mariadb) are near MariaDB's). A value bound more than once in a
statement (a zone, an amount) is sent once where the dialect's
placeholders number their parameters (`RenderTarget.namesParams`: all but
MySQL's `?`).

A fenced select is computed whole: on PostgreSQL, SQLite, MySQL, and
MariaDB a custom column made of another is computed for every row, also for
one that a condition keeps from what reads it, so where it fails for that
row (a sum past a `bigint`) the question fails.

Redshift names no fence (the ones its planner is known to respect gather
a subquery's rows in one place), so its planner may merge such subqueries
back, copying each part into each of its uses
(`Dialect.mergesSubqueries`). The compiler works out the size of the
statement so copied, and refuses one past 1,000,000 characters
(`MAX_MERGED_SIZE`) before it runs: "This question's formulas build on
each other too deeply for Amazon Redshift to compute. Use fewer steps in
one formula, or compute part of it in a custom column of a step before."
On the PostgreSQL stand-in for Redshift, that allows three moves of an
instant or two of a wall-clock time in a zone, five guarded sums of aggregates, two products, and three
quotients; Databricks, whose optimizer merges projections and is
documented to respect nothing that stops it, is held to the same. Without
the refusal, the stand-in ran out of memory on eight
sums, four products, five quotients, or four moved times. Over a million
rows the stand-in takes 9.4 s for the latest instant moved once in a zone,
71 s for twice, and 44 s for a wall-clock time moved once, where
PostgreSQL takes 0.8, 3.0, and 1.0, since its planner copies each move
into each of its uses. What a cluster's planner merges, and how
far, is not known until one is run (`running.md`). SQL Server has no
fence either, and copies a value a `CROSS APPLY` names (below) into each
place that reads it: two moves in New York took 18 s over 100,000 rows,
and three were past what it plans. What stops it is an aggregate: a value
that a writer repeats (`once`) is the `MAX` of the one row that has it
(`Dialect.heldValue`), and computed once. A move reads the time before it
through such values, in one formula or from custom columns, so a chain of
moves grows by a move each: over 100,000 rows in New York one takes 0.2 s,
ten 0.6, and forty 2 to 3. A value held is computed for every row, also for one
that a condition keeps from it, so one made of a call that may fail
(`Sql.mayFail`: any the dialect does not name in `Dialect.neverFails`) is
named without being held. A source's own columns are taken to be readable
in every row, a view's, a computed one, and a SQL question's among them:
where one is not, its table or question fails by itself. Custom columns
are not held: they are counted as copied, and refused past the size above.
SQL Server also reads each step of a chain as a deeper subquery: a chain of
100 sums is answered, and one of 150 is past what it nests, and its error
(191) is given in the words above. It expands `COALESCE` and `NULLIF` into a
`CASE` that copies their argument, so its dialect writes that `CASE`, and
what is copied is counted. DuckDB expands
`NULLIF` into a `CASE` that copies its argument where the compiler cannot
see it, so its dialect writes no `NULLIF` around a computed value.

### Native queries

Text in one of the data source's languages with template tags. An engine
declares the languages its questions may be written in by hand: for each,
an id, the name people see, and how its text is written (strings, names,
comments, regular expressions, the engine's own placeholders), which the
template lexer reads. An engine that writes SQL lists its SQL first, and
the first an engine lists is what a new question starts in; nothing else
reads that order. A query names its language by id (`language`), and is
always saved with it, from the editor, the API, and an agent's draft (the
contract fills in `sql` where a query sent or stored names none). One that
names none is in the engine's SQL, which every query saved before
languages is; an engine whose languages hold no SQL takes no query without
the id. A question whose language its data source does not take (its
engine no longer lists it, or the source's engine was changed under it)
says so on its page, shows its text, runs nothing, and offers the
languages the source takes; choosing one is an edit, saved as any other.
Shipped: every engine's SQL, and InfluxQL on InfluxDB.

| Engine | Languages |
| --- | --- |
| Every SQL engine | `sql` (SQL) |
| InfluxDB | `sql` (SQL), `influxql` (InfluxQL) |

- `{{name}}` as a **value** is replaced by a placeholder and bound as a
  parameter of the statement; one that takes several values becomes a list
  of placeholders.
- `{{name}}` as a **field filter** stands for a whole condition on a field
  (`WHERE {{created}}`). Novi writes the comparison for the parameter's
  value, or a condition that is always true when it has none, so a
  dashboard's date range applies to SQL without the author writing each
  case.
- `[[ ... ]]` is a clause kept only when every tag inside it has a value.
  It is one only around a tag: `[[ … ]]` with no tag between is the
  language's own text and reaches the engine as written (a nested array,
  `ARRAY[[1,2],[3,4]]`, `a[[1]]`), and so is every `[[` in a language that
  declares no optional clauses. A nested array that holds a tag is
  written with a blank between its brackets (`[ [{{a}}, 2] ]`); the editor
  marks the brackets it reads as a clause.

Templates are read by one lexer (`lex` and `templateTags` in
`@novi/query`), given the language's rules as data (`NativeSyntax`: its
strings, quoted names, comments, regular expressions, and the engine's own
placeholders, which the text may not hold; and what of a template its text
may hold: whether it has optional clauses, `optionalClauses`, and which
kinds of tags, `tagKinds`). Each language declares them (the engine's SQL,
its dialect's), and a data source's summary carries them for each of its
languages, so the server's renderer, the browser's editor, and the
agents' tools read a template alike. Values are never written into the
text. A number tag given digits a double would change binds them exactly,
and one written with an exponent runs as the same number given as a number
does ([how a number is read](#dashboards)).

A language takes the tags it declares: values, bound apart from the text,
and field filters, which only the engine's SQL, the one language with a
dialect (`sql: true` in the summary), declares, since the dialect writes
their condition; it alone is built on. A language whose engine binds
nothing declares no tags. The template reader and the renderer refuse a
tag of a kind the language does not take, and any tag in one that takes
none, in words that say so; the editor offers only what it takes; the
registry refuses a declaration its engine cannot keep. A language the
engine does not take is refused.

A tag whose name is absent from the values takes its default; one given as
missing (null, blank text, a list of nothing else) has no value, so its clause or
field filter is dropped even when it has a default. A `required` tag
without a value is refused, naming it. No value fits a tag whose type
does not make its comparison, or a value tag that is a period
(`tagMisfit`): a save refuses it at the tag, a filter cannot be wired to
it, and a run that has a value for it fails in the same words. A save
refuses a default no run could use too (`tagIssue`: a word for a number, a
number neither 38 digits nor a double holds, several where it takes one).
A question stored with either still opens, to be mended.

A native question renders the same wherever it is used: built on by
another question it becomes a common table expression, rendered with the
same field metadata and functions as when it runs alone. One statement
separator at its end is dropped there, found by the dialect's own lexer;
text that holds two statements is refused. Only SQL is built on: a
question built on one in another language is refused, saying so.

The pipeline finds a native query's language when it loads the query,
refuses one its engine does not take, renders the text with it, and hands
the driver `{ kind: <language id>, text, params, kinds }`; the cache keeps
results by language too. An engine with no dialect is valid: it runs
native queries in its own languages only.

A native question's columns are known only from running it: a run of the
saved question with no values for its tags stores them, for the revision of
the query it ran, when they differ from those stored. Each keeps the exact
name the driver reported (`reportedName`), even a blank or a duplicate,
beside its unique name in Novi. A single nonblank name can keep its spelling
while it stays single. The spelling must match exactly and be unique
under the database's identifier rules. Novi cannot detect another expression taking
over a name that stays single through every observation. A blank or a
repeated name gets a key for its position. A saved pair such as `id`
and `id_2` for two outputs called `id` can keep those keys while the
layout and SQL hold. Without a recorded label even a matching
`column_2` in second place could stand for a blank. Run the SQL
question and choose that column again.

A key retires when its output disappears, its name becomes ambiguous,
or its position matters and the layout or SQL changes. A name that
comes back gets a fresh key even if the same output survived. A SQL
edit hides the columns until the next run, keeping candidates for
single names privately. On a move or restore across sources, the
issuing dialect determines which old outputs relied on position. The
names that wait for the run were single by its rules, and stay so
whatever the next dialect folds together, which is asked of the new
layout alone. Uncertain positions end with the move.

A builder's question can give names it was not saved with, when the SQL
or table below gains columns. Every good signed-in run that reads the
question, a file or a draft of another one included, notes such names
beside those it holds, for the revision the run read. It takes none
away, unless they would come to more than the 2,000 columns a question
holds: then the ones it did not read are given up. The question's own
whole answer takes away the ones it knew when it began and does not
give, and so does an edit, which first asks what the old query gives
now. A name the question holds that a question or table below has lost
since is then reserved, since its readers were shown it as missing. An
input that is not there or not known as a whole loses no name. The question carries
its reservations across edits, restores and changes between SQL and
the builder. Builders must give a conflicting output another name.
Public copies respect the live question's reservations too. Removing
a field in the builder reserves its name. Only a directly selected,
unchanged table field can reclaim it, identified by its data source,
schema, table and column. A SQL label or calculated field cannot. A
run that sees an output disappear under an unchanged builder query
retires its key unconditionally.

The builder and chart pickers distinguish matching labels by position
in the full result (for example, “amount, 2nd”). Public link review
shows the labels of a builder's issued keys while approval compares
the keys themselves. A generated key can carry a short hint for
the missing label. A key without one reads as “Missing column”.
Even when exactly one matching label remains, the person chooses
whether to use that output. Printing and reopening a formula cannot
make that choice. Files keep their own [column labels](#results).
An identifier composed for a join or foreign key must fit a later
column reference. Beyond 255 UTF-16 units it uses a 128-bit digest
of the full path and a short display hint. The planner and the
builder compose the same key.

A chart names its columns as the answer on screen did. A draft of a
saved question names the question it is of (`draftOf` on
`POST /api/v1/queries/run`), and its answer has the names a run would
give once that question is saved with this SQL. A past version of a
question is shown as such a draft. A save checks every
column chosen for a part of the chart against the question as the save
leaves it (`content/chart-choices.ts`), a dashboard card's own chart
among them, and stores the name the column has there:

| The chosen name | Is stored as |
| --- | --- |
| One the question's columns have, known or waiting for a run | Itself |
| A key made for this SQL, before the SQL has run | The key this question's next run gives the same place |
| A key made for this SQL and these ordered names, once they are known | The name the output has now |
| A key made for this SQL with variables and other names, of the generation that names its answers | The key an answer with those names gives the same place. A variable's value can add columns to an answer, and the question keeps only those it has without one |
| Any other key, a reserved name, or the label of a column under another key | Nothing. The save asks the person to run the question and choose again |

Both halves of a key's digest are keyed by the server. One proves the
question, the SQL and the place. The other proves the SQL and its
ordered names, which only an answer can check: where the first run
returns others, the chart says the column is missing. A key kept
through edits, or made before keys named their question, proves
nothing by itself.

Saving a question as a new one names the question it copies and the
revision the person read (`copyOf` on `POST /api/v1/questions`). Where
they may see it, the copy starts with what saving the same over that
question would leave: its layout, and its chart as checked against it.
A column the chart lost there stays missing in the copy, whose own
history starts with those of the chart's names that may not be given
again, and no other reservation. One lost since that revision counts
too. A dashboard's own questions in SQL start the same way in a copy of
the dashboard (`startOfCopy`), with the charts of its cards. A key the copied question was to give with its next answer
becomes the one the copy gives. A new question whose chart holds a
kept key without saying where it is from starts with the layout of a
question the person may see that has the key, preferring the same
SQL. With other SQL it starts with what an edit would leave of that
layout. It takes none of the reservations.

A name the chart held already, or that a copy brings with it, was not
chosen now. It is stored as it is, and a lost one still reads as
missing. A question never answers with a key it retired. Restoring a
version keeps the chart as it was.

The version 3 `result_columns` document keeps one generation number
for all keys issued in this question's namespace. A run issuing keys
advances it once, but for SQL with variables, whose answers can differ
by a value: they share one generation, and the ordered names tell
their keys apart. It is the one a layout of that SQL took, or the next
where none has. An answer with a value is not kept and advances
nothing. Where what the SQL reads has changed and the question takes
other columns, it stays in the generation, so a column chosen from any
answer since the change keeps its key, whichever run saw the change
first. Only the layout before is given up: one digest reserves its
generation and its names, and should an answer have them again, the
next generation names it. Going on to another generation drops those
digests. An edit gives the generation up, so SQL that comes back names
every answer anew. Ordinary names and keys outside that namespace cost
one SHA-256 digest each for the life of the question and a second
digest for a restorable table field. The bound is 4,096 names (up to
512 KiB of hex plus JSON punctuation). On overflow the question
records the layout and the reservation of every ordinary name in a
single write. SQL can still issue fresh keys. To use the builder then,
save a new question. Comparing a layout takes work linear in the
columns and the reserved digests, using a map for lookups.

Runs of one revision can overlap, on one server or several. Each
writes the columns only over those it began with. Where another run
stored others first, it locks the row and joins its answer to them.
Which of the two read last cannot be known, so what they do not agree
on is not settled. The layout of a SQL question is then the later
write's, every name that only one of the answers gave is given up, and
kinds add up even where the answer is whole. SQL with variables goes on
to another generation then, so a key chosen from either answer is given
up too. A run whose question has another revision by then writes
nothing.

A saved layout that contains a reserved key is withheld as a whole,
since removing one column could shift another column's position.
A question built on one whose columns are unknown asks the person to
run the SQL first. Clients never write columns. A structured question's stored columns are `describe()`'s,
refreshed the same way when a sync changed its tables, with the names
that runs of other questions read from it since. Runs never read them.

Each embedded statement must read the same tables it reads on its own.
A common table expression can hide a database table in a later part
of the statement, and on some engines even in its own definition.
The compiler checks every rendered SQL fragment and every unqualified
table read by the builder, including the ASCII names that Unicode and
hex escapes can spell in quoted identifiers. If a short alias can occur there, it chooses
the first unused prefix for the whole statement, including the aliases
in descriptions. The choice depends only on the SQL and identifiers.
The combining engine sees only loaded inputs. No SQL text from a
question runs where the combining engine's input names are in scope.

A question built on SQL reads the outputs used by the projection,
filters, joins, groups and sorts. The compiler quotes each single
reported name and normally qualifies it (`d0."orders" AS c0`). SQLite
can take an unknown quoted word alone as text. ClickHouse can take a
qualified reference as a column whose name contains the dot, so it reads
the quoted name alone and gives it its internal alias in the enclosing
column list, outside the scope of the other references. If a `b.orders` appears
or disappears alongside `orders` on ClickHouse, the engine may have
qualified one side of a join to disambiguate two outputs. Novi refuses the old
`orders` reference even if the dot was intentional.

**Before and after a statement.** A cache hit serves the answer as it
stands, without asking the source. The cache and shared execution key
include each SQL question's ordered names, types, used places and how
they are addressed. On a miss, the server describes each distinct SQL
question whose outputs it needs, once before running and once after
closing the cursor. The graph admits at most 32 saved questions. Both
descriptions use the same rendered SQL, tags and bound values as the
statement, on the same connection lease, inside the same authorization,
source limit and deadline. Pivot parts, scheduled reports and their CSV
attachments use these checks too. The descriptions ask for no result rows. Where a dialect
replaces an outer limit with zero it drops only the bindings of the
replaced clause. A count that reads no column needs no check unless
even unused duplicates can prevent the engine from reading the rows.

- A used name must appear exactly once, with its spelling and with no
  other name the dialect reads as that one. Other outputs can move,
  appear, disappear or change kind. Where duplicate outputs would make
  the subquery fail (MariaDB and MySQL), or the engine could give a
  duplicate a requested name (SQLite and DuckDB), Novi refuses the
  named read before the data statement and asks for distinct aliases.
  An unrelated duplicate on an engine that accepts it costs no check
  beyond the two descriptions.
- For columns saved without `reportedName`, the description must match
  all the saved display labels in order. The statement reads a unique
  label by name even then. This check writes nothing back.
- A used blank or repeated name requires all the names in the same order
  and an engine that can read them by place. In a mixed read the
  compiler projects the single names explicitly, then the subquery's
  whole output with `*`. Only the blanks and repeats are addressed in
  that tail by position. InfluxDB reports duplicates when describing
  SQL but cannot read two values by the same key in one result row.
- For every used output the base type and database type must match.
  PostgreSQL's `int2`, `int4` and `int8` can stand for one another, as
  can SQLite's declared integer spellings. A decimal that SQLite no
  longer declares is left to the check of each value, below. Other
  differences in a reported database type require a fresh run, even some
  widenings.
  The SQLite driver steps a prepared zero-row read of `sqlite_schema`
  before each statement. This refreshes even a view that reads no table
  and can otherwise keep its cached definition. SQLite expressions
  without a declared type give no kind at zero rows, and even columns
  declared numeric can hold text. For both, a scalar checks each value
  the outer query uses before the engine can coerce it. Missing values
  pass. Whole numbers can stand for floating-point numbers, and a
  decimal column may store whole or floating-point numbers. A SQL
  question's own statement goes to the driver marked as a person's
  (`RunRequest.byHand`), and there the driver checks declared numeric
  columns in every batch; one on tables and views alone is never
  checked ([the rule](running.md#sqlite)). A whole number stored
  as a real passes to a whole-number sum as an integer, keeping the sum
  exact through 64 bits or refusing overflow. A real
  outside the safe integer range cannot stand for a whole number,
  even when it has no fractional part. Convert mixed values to text in
  SQL to keep them as written.
- For an undeclared expression, and for a SQLite column whose declared
  type says nothing of its values (`UUID`, `STRING`, `POINT`), the
  driver reports no fixed kind.
  The collector infers it from all retained non-null values as they
  arrive, excluding every cell of a row cut by a limit. A fraction
  widens whole numbers to floating point when the numbers fit. Mixed
  kinds, including a fraction alongside a wide integer, travel as text
  of unknown kind. A direct file writes each value by its own kind.
  A builder checks against the kind saved from the SQL question's
  answer, even when it reads past that answer's limit. A table's column
  of such a type is typed by a sync, from its values
  ([what it reads](running.md#sqlite)).
- A builder that only selects a column of no one kind, groups by it,
  sorts by it, or counts where it is present passes each value as it is,
  text such as `0008` included, on screen and in files. The first use that
  computes from it (a sum, a comparison, a bin), in that step or a later
  one, refuses the answer in words. So does loading it for a question over
  several data sources, whose columns hold one kind each. Convert the
  values in SQL first.
- A smaller look never narrows a kind known of the same output of the
  same SQL. An answer with no value in the column keeps the kind there
  was. An answer cut short adds the kinds of its values to those read
  before, by the collector's rules: which rows come first decides
  nothing. A column known to hold more than one kind says so (`mixed`),
  which tells it from one that held no value. One of whole numbers says
  whether any was past 2^53 (`digits`), since a fraction read later then
  makes it mixed, not floating point. A whole answer or another
  SQL text settles the kind anew. This holds for a run of the SQL
  question and for a publication's review alike.
- The two descriptions must match in full, including unused outputs.
  None of the connection interfaces promises one database snapshot
  across these requests. A change made and undone between checks can
  escape them. When a name stays and its meaning changes, the answer
  follows the name. Two outputs with identical names and types can
  trade places undetected. Give each a distinct alias to make moving
  them safe.

The server withholds the answer, including inputs to a question over
several sources and downloads, until the checks pass. A person who can
see the question gets its name, what changed
and how to refresh it or ask its maintainer. A visitor gets only the
ordinary refusal. A check that passes leaves an unrelated database
failure to the usual error handling. Each request passes the run's
source place to the engine so it can give it back while waiting for a
host. An interruption at either check or during execution keeps the
engine's message to run the question again.

Only a run of the SQL question itself without tag values can teach
Novi its columns. A sync reads metadata and a visit writes nothing.
Running arbitrary saved SQL at sync time could be expensive and needs
a person authorized to run it. Automatic refresh would need that
person, a fresh run through the pipeline with the ordinary limits,
an unchanged revision and remembered columns, and the same name
reservation rules. Until then, run the saved SQL to refresh its types
before retrying dependent dashboards.

**Cost of checking one saved SQL question.** Warm median time in
milliseconds on one machine, including driver calls and consuming every
batch. The statement sums `orders` for two rows (120 and 180). The
small source is `SELECT * FROM activity`. The wide one has eight nested
inline views of 64 columns each. The innermost adds 63 expressions
`orders + i`, and each outer view adds one to each expression, passing
`orders` through. An engine can discard the 63 expressions in the sum
but must determine the types of all of them for each description.

| Engine | Small, statement alone | Small, both checks included | Wide, statement alone | Wide, both checks included |
| --- | ---: | ---: | ---: | ---: |
| SQLite | 0.256 | 0.619 | 1.053 | 3.173 |
| DuckDB | 1.913 | 4.917 | 10.259 | 29.271 |
| PGlite | 1.112 | 3.441 | 2.871 | 8.547 |
| PostgreSQL | 0.843 | 2.609 | 1.909 | 5.876 |
| MariaDB | 0.323 | 0.927 | 1.536 | 4.168 |
| ClickHouse | 2.960 | 8.385 | 13.609 | 129.770 |
| InfluxDB | 1.179 | 1.820 | 14.583 | 26.205 |

The comparison replays the requests from a fresh builder run on its
leased connection, with and without the two descriptions. Each pair
alternates which runs first. After five warm-up pairs, 41 measured
pairs all returned 300. Timings exclude HTTP, application database,
admission and compilation in Novi. Remote round trips, source load
and planning costs vary. Cache hits incur none of these source calls.

### Parameters

Parameters belong to dashboards (and native questions through their
tags): a label, a type (text, number, boolean, date, date range), an
operator, a default, and whether several values are allowed. A value
must be what the type names: a `date` takes a day (`2026-01-15`), not an
instant; a `date range` takes a range whose ends are days or instants; a
parameter without `multiple` takes one value (a `between` takes its two
ends). A value that does not fit is an error the person sees, never an
empty result. A parameter is wired to each card by a *target*: a column
in the input scope of one stage of a structured query (it becomes a
filter in that stage, so a date filter on a question grouped by month
goes where the date still exists), or a template tag of a native one. A
SQL field filter must agree with the dashboard on the comparison as well
as the type (a period's `between` and `equals` are one comparison), and
any tag must take as many values as the filter may ask for
(`tagMismatch`): a save refuses a new wire that does not. A value tag only
takes the value. The editor marks a mismatch ("No longer matches") and
keeps the wire, so changing the comparison back restores the selection.

A change to a question can leave a wire that fitted when it was made
unfit. The wire stays: nobody's dashboard becomes impossible to save, or
loses a connection, by a change to a question it reads.

| What | With a wire that no longer fits |
| --- | --- |
| A save that leaves the wire and what its filter asks as they were | Keeps it |
| A save that changes either, or makes the wire on another card | Refused, naming the filter |
| A run, its step or tag gone from the question | Refused, naming the filter, whether the filter has a value or not |
| Any other run without a value for the filter | Runs: nothing is compared |
| A run with a value the tag still takes: one, of a filter that may ask for several | Runs |
| A run with any other value | Refused, naming the filter. It never runs the SQL's own comparison under the dashboard's name for it |
| A public link made or replaced | Leaves the card out, and the review lists it |

A published copy's wires and a scheduled report's run by the same rules as
the page's.

The widget, settings, review and server ask one rule which settings a
comparison uses (`filterOptions`). A fixed list restricts what may be
chosen whatever the comparison. Without one, number comparisons other
than "Equal to" and "Not equal to" take typed bounds, and text patterns
take typed values, several where allowed, without listing field values.
Range boundaries in a repeated local hour include the UTC offset.

Values are sent by parameter id:

| In the values | Means |
| --- | --- |
| absent | The parameter's default; with none, no filter (a native tag falls back on its own default). |
| `null`, blank text, or a list of nothing else | Cleared: no filter, even when there is a default, the parameter's or a native tag's own. |
| a value | That value. A number whose digits a double would change stays exact. |

A run is refused, never answered unfiltered, when a `required` parameter
wired to the card has no value (the diagnostic `parameter-required` names
it, so the app can ask for one), or when a wiring's target does not exist
or does not fit the query, whether or not the parameter has a value: a
step the question does not have, a column target on a native question, a
tag target on a structured one, or a tag the native question does not
declare. A column its step does not have refuses only a run with a value
for it: without one nothing is compared with the column.

### The query library

`@novi/query` is the one home of query semantics. Every function is total:
it returns a value for every query the schema accepts, whatever the
metadata holds. For a query with a stale or wrong reference it returns
diagnostics with paths, so a broken question opens with the broken part
marked instead of failing whole. A property test runs every function and
every edit on generated queries broken in each of these ways.

| Function | Gives |
| --- | --- |
| `requiredMetadata(query)` | The tables and questions a query reads, so a caller can load them. |
| `tablesToRead(query, metadata, known)` | The tables a question's editor reads that a page does not hold yet: those the question reads, and those one foreign key away that its scope offers (`followedKeys`, the rule the scope's groups use). A page reads them and asks again until none are named: two rounds for most questions, at most five (a `via` path is at most four keys). |
| `resolve(query, metadata)` | The query with every reference bound and typed, and diagnostics. The compiler, `describe`, and everything below are built on it. |
| `describe(query, metadata)` | The columns the query returns (see [Results](#results)). |
| `scope(query, stage, point, metadata)` | The columns that may be used at a point, grouped by where they come from, including those one foreign key away. Each carries the field its values come from, custom columns that are a field unchanged, truncated, or binned included. Nothing for a stage or index out of range. With `buildableOnly`, the columns of tables the metadata says the person may not build on (`buildable: false`) are left out. |
| `listingAt(query, stage, context)` | The functions that may be offered at a step: those of the engine that runs it, which is the data source's until the question joins another data source's rows or reads a saved question that does, at any depth, and the combining engine's from there on (`stepEngine`). The builder lists operators, summaries, groupings, and a formula's functions with it. |
| `operatorsFor(type)`, `functionsFor(...)` | What the builder may offer for a column, and for a data source's dialect. Each operator says which editor its values need: none, one value, two, a list, a date, a range of dates, or a period relative to now. |
| `measuresFor(type)`, `groupingsFor(column)` | The summaries the builder offers ("Count of rows", then sum, average, minimum, maximum, distinct values, then the rest that take one column), and the ways to group by a column: a unit of time (preferring to leave it to Novi), bins, or its values. |
| `measureColumns(measure, groups)`, `groupingColumns(groups)`, `wholeMeasures(groups)` | The columns of a scope as those lists show them: a table's keys (`isKey`) after its other columns, and a table that offers keys alone after the others, except to count distinct values. The last gives every summary of every column with the words that find it, for a search that names a column. |
| `fittingUnit(held, known, calendar)`, `heldPeriod(place, of, output, metadata, calendar)`, `unitNow(query, at, expr, metadata)` | The unit an automatic grouping takes, what the filters hold its column to, and the unit a grouping would take in a question as it stands, or nothing where not all that decides it is at hand ([Automatic units and bins](#structured-queries)). `resolve` applies them: the server's run and the web app's sentence get one answer. |
| `withUnitsTaken(resolved)`, `leavesChoices(query)`, `asksForBins(query)`, `choicesTaken(resolved)` | The question with the units its automatic groupings take written in, which is what a run compiles; whether a query leaves a unit or the width of its bins to Novi, so that its columns are worked out for each reader; whether it asks for a number of bins anywhere, a filter included; and every unit, width and origin chosen in it. |
| `buildFilter(column, operator, input)`, `readFilter(query, ref, metadata)` | The filter "this column, this operator, these values" for every operator offered, and the column, operator, and values a filter was built from (or "custom" when it has no such shape); building what was read gives the same expression. A date and time compared with a date is compared by its day in the report time zone. |
| `editFilter(original, column, operator, input)` | `buildFilter` for a filter being changed: it starts from the filter it replaces, keeping each option the new operator takes that the input does not set (a "contains" that matches case still does). The builder changes filters only through it. |
| `exprText(expr)`, `filterText(expr)` | The words for a resolved expression and for a filter. A time is written to its finest part (`finestTimeParts`): its seconds where it has any, its milliseconds where it has any, so 18:00 stays "18:00" and times a second or a millisecond apart read apart. One whose reading the zone's clock shows twice, on the night it goes back, is written with its offset ("November 1, 2026 at 01:30 (UTC−4)"), and so are both ends of a range where either is, decided before an end at midnight is written as its day; a range of whole days is written in days. The drill menu, the sentence, and a dashboard filter's words all write times so. |
| `sentence(query, metadata)` | The question as an ordered list of parts: phrases (measures, the source, joins, custom columns, listed columns, groupings, filters, sorts, the limit) and the plain words between them. Each phrase carries its stage, its `PartRef` when it is one of a clause's parts, and the errors and warnings at or under its path in words for the person. A missing piece reads `…`, so a broken phrase stays in place to be fixed. Given the report's zone (`timeZone`), a range of times whose ends start days there reads as those days, or the whole months or years they make ("is in January 2026", "is from March 5, 2026 through March 11, 2026"; `timeRangeText`); any other time of a filter reads as that zone's clock shows it ("is after March 5, 2026 at 09:30"). A grouping by time that leaves its unit to Novi reads "Created at: Automatic", and given the columns of an answer to the question (`answer`), "Created at: Automatic (Week)", by its own name where it has one ("When: Automatic (Week)"); its words in a question's name (`name`) are "Created at", since the name stays when the period changes. A column's name says its times in UTC, whatever the zone, since it is the answer's heading too. |
| Edits (`newQuery`, `addFilter`, `addJoin`, `replacePart`, `removePart`, `addField`, `useDefaultFields`, `sortByColumns`, ...) | An `EditResult`: the new query, with names assigned to the parts added and the parts the edit broke dropped and listed (the base of undo); or the query unchanged with `refused`, the reason in words. A stage or part index out of range, a value its clause cannot hold, and removing a stage's last column are refused, never thrown; with `buildableOnly`, so is an edit that would make the query read a table the person may not build on that it did not read before. Edits never change the query given, and their result always parses. |
| `resultSort(query, metadata)` | The last stage's sorts as columns of the result, as a table's headers show them; `sortByColumns` sets them from a header click. |
| `keyMatch(field, key, types)` | The exact comparison for two stored columns, or nothing. The engine supplies its [comparison groups](extending.md#stored-column-comparisons). Without an engine only whole numbers with whole numbers, text with text, dates with dates and booleans with booleans qualify. |
| `joinCondition(query, stage, source, context)` | The condition linking a stage's input to a table or question through the one usable foreign key between them, in either direction. Suggestions, the join editor and resolution check the pair at the same step, including after a join to another source. `addJoin` uses it when given no condition, and passes the alias it allocates to a condition given as a function. |
| `joinSides(query, stage, join, context)`, `joinPairs(on, alias)`, `pairsCondition(pairs)` | For a join added by pairing a column of each side: the columns each side may pair (the stage's input and its joins; the joined table's or question's), and the pairs a condition is made of and back. Whether a row of the input can match several joined rows is the warning below, which `resolve` gives at the join. |
| `parseFormula(text, columns)`, `printFormula(expr, columns)`, `readFormula(query, target, text, context)`, `formulaOf(query, target, expr, context)`, `formulaCompletions(query, target, text, cursor, context)` | Formulas for a custom column or a summary: `[Column]`, numbers, `"text"`, operators, and functions by name (`coalesce([Discount], 0)`). The reader and the printer round-trip every expression the schema accepts, checked on generated ones. `readFormula` reads a formula in its place in the query and gives its type and each problem as a span of the text, from `resolve`'s diagnostics; completions are the columns at that point and the functions the engine has. Each problem is said in the formula's own terms (`formula-words.ts`): what is wrong, by what was written, and what to write instead ("“-” needs a number on each side, and "x" is text: write a number, such as 10, or a column of numbers."; "There is no function named sume: did you mean sum(…)?"). A summary without an aggregate is said once, of the whole formula, and nothing inside a function that does not exist is judged. The page shows the words as given. |
| `filterTargets(query, metadata)` | The columns a dashboard parameter can be wired to, with the field each comes from (custom columns that are a field included). |
| `parameterTypeOf(type)`, `filterRank(column)` | The kind of filter made on a column of a type (a period for dates and times), and its place in a list of them: categories and dates, other columns, keys. |
| `applyParameters(query, wiring, values)`, `parameterFilter(parameter, column, value)` | The query with parameter filters added, each made by `buildFilter`, and the values for a native question's tags. A value that does not fit, a required parameter without one, and a wiring to a target the query does not have are diagnostics, never dropped silently (see [Parameters](#parameters)). |
| `resolveRelativeTimes(query, now, timeZone, weekStart)` | The query with relative periods turned into half-open ranges of instants, and an end a change of the clock crosses back into a comparison of the bucket (R3). It never turns an invalid constant into a valid one; comparisons of buckets and days with constants are left to the compiler (R3, R4). |
| `canDrill(query)`, `canDrill(query, target)` | Whether anything of a question's result can be drilled: a structured question's can, a native one's never. Given a target, it checks the actions `drills` offers for the clicked values with the current metadata. The question page gives an answer a click only where the question can be drilled, and a target a click only where `canDrill` says yes for it; a dashboard card, where it says yes or a filter wired to the card takes one of the values. A target taking no click is not reported, shows no pointer, and the keyboard's cursor does not say Enter acts on it: the chart declares the items the page takes (Herceg's `interaction.clickable`, asked of each item the pointer or the keyboard comes to), and Herceg shows the pointer and the announcement for those alone. A grid's cells and a self-drawn visualization's parts are not reported, but their pointer is the grid's and the renderer's own. |
| `drills(query, clicked, metadata)` | The questions a click on a result can lead to, in the order every menu offers them: see the rows, zoom into a time bucket or bin, split by a field, filter by the value. The comparisons with the clicked values are one drill with `options` ("Filter by this value"), or, where there is one, that one; `drillChoices(drill)` gives the questions a drill opens. Given the clicked answer's columns (`answer`), a click on an automatic grouping or a number of bins stands for the bucket or the bin that answer drew, and its filter names that unit or width. A zoom into a bucket of an automatic grouping leaves the unit to Novi again, and is offered where the bucket alone takes a finer one. A click on a custom column that is a field filters the field. A click on a number opens the rows that number counts, and no others: its groups', under the condition of its own ("sum where"), read from the question however many stages later the number stands. Its groups are those the click's values name; or, for a number of several groups or of part of what those values name, those it lists (`ClickedValue.of`), named one by one, up to 100 of them, periods that follow each other as one; or every group holding those values (`whole`), where the question shows every group it makes (no limit, no later filter or join). Where a click does not say which rows its number counts, no drill is offered for them. A drill that changes the groups (a zoom, a split) starts again from the grouping stage: its rows (joins, own columns, filters) narrowed to the groups clicked, summarized by the new groups with the stage's summaries; a zoom keeps the stage's other groupings, a split replaces them. What the question computes of its groups is kept, and what it says to keep of them is not: the later stages' own columns, and the columns they show, follow (a ratio worked out in a later stage is shown for each finer group), up to a later stage that groups again, which ends them; the stage's sort and limit, and the later stages' joins, filters, sorts, and limits, do not carry over, since they would judge the new groups. So the new groups hold exactly the rows of the clicked group and their counts add up to its count. Where the later columns no longer resolve (a split replaces a grouping one of them reads), the drill is offered without them, never withheld for their sake (`regrouped` decides, for both). Only drills whose question has no errors are offered, so a partly broken question offers what still applies. Where the range a click adds and a fixed range the stage holds on the same column (`time-range` with fixed ends; a day read in the report's zone) are one inside the other, the narrower alone stays, in the wider one's place (`narrowedFilters`); ranges neither of which holds the other, relative periods, and a click written as the bucket itself rather than a range (a bucket that is not a span of instants, or, outside UTC, one reaching beyond the instants every engine reads in a zone; several such buckets, brushed or drawn as one day, from the first to the last), all stay. A click on a question of rows offers "See these …" where no one filter by a value says its rows: a range (a bin or a brushed span), values of several columns (a point), any value of rows a limit chose, or a part whose chart leaves out other rows holding the same values (a slice draws no amount below zero): the click then lists the numbers of its own rows (`of`), and the drill keeps to those numbers too. It is offered only where none of the rows left out holds one of them and the database returned every row; its conditions go in the stage the columns come from, or, where a limit at or after it chose the rows, in a step after the last, so the rows are among those shown. |

When an edit would add a table the person cannot build on, the editor
refuses it before suggesting or checking keys. This includes a lookup
through a field a saved question returns. A trial join that reaches a
limit reports that limit. The picker omits choices it cannot add.

Choosing other data can lead a question's lookups to other tables, since
the same key may point elsewhere. What was chosen is judged first; then
the parts that no longer fit are dropped and listed; then what is left is
judged. So data is refused where a lookup that stays would read a table
the person cannot build on, and one that goes refuses nothing.

**Errors and warnings.** A diagnostic is an error (the query cannot run)
or a warning (it runs, and the answer may surprise). `bins-may-not-fit`,
at a grouping, says that a number of bins may come out as many more, since
only a sample of the column is known
([Automatic units and bins](#structured-queries)). `join-repeats-rows` is
about an explicit join that may match several rows of what its stage
reads, when that changes a summary of the stage. "Sum of Price
from Products joined with Orders" adds each price once per matching
order. It is given once, at the join, and names the summaries it changes:
"Orders can match a row of Products several times, so Sum of Price and
Count count those rows more than once." A summary is changed when an
aggregate a repeated row changes (count, sum, average, median, percentile,
standard deviation, variance, and the `-if` and share forms) counts rows
or reads a column that is not the join's own; minimum, maximum, and
distinct counts are not. Each aggregate declares which
(`FunctionDef.changedByRepeats`); a summary by one that does not is not
named, and the warning says other summaries may be changed too. A join is taken to match at most one row
when its condition equates the joined table's single-column primary key
(or a saved question's one grouping) with something. A lookup through a
foreign key matches one row for each row of its target that holds the
value: at most one where the target holds each value once, as a key's
target is meant to. Novi does not check that it does, and gives no
warning for a lookup. A target with two rows for one code repeats each
row that has the code, or counts it twice in a summary (see [The
compiler](#the-compiler)). The answer is what SQL says; the page shows
the warning where the library puts it, on the join, and adds none of its
own.

Metadata reaches the library through a synchronous `MetadataProvider`:
the server builds one from its database, the web app from the metadata
API, which returns only what the user may see, each table saying whether
they may build on it. The question builder asks for `buildableOnly`, so
what a person may choose is what they may run; a draft that reads a table
they may not build on (a question saved by someone with more access) runs
as saved, and once changed says which table and keeps what repairs it.

### The compiler

A foreign-key lookup and an equality between two stored columns in a
join use `keyMatch` in the resolver and again with the compiling dialect.
Each uses the stored columns before display conversions or rounding to
milliseconds. The dialect can keep a conversion on the referencing field
(`keyEquality`) or specify exact text equality (`keyText`). Otherwise
text uses the dialect's byte order and other pairs use equality with the
dialect's test for missing values where needed. A direct comparison that
has no exact form stops the question. A saved SQL question supplies the
reported database type for each output. An unknown type stops the match.
Selections and identity aliases keep the source type through nested
questions. A grouping keeps a link only if grouping preserves the key.
The compiler carries the original value alongside its display value
through these steps and omits it from the final result. Unit changes,
bins and groupings that merge distinct stored keys lose the link.
For example, SQLite can read distinct ISO timestamps in a DATE
column as one calendar day.

For text, a grouping or DISTINCT can put A and a into one group.
Each grouping uses the question's own rules. A lookup with at most one
target row per key preserves the groups and counts. Two matching target
rows repeat a grouped row or, before a summary, count the input twice.
Where the order is unknown or can fold
different keys together, look up the label before grouping.

| Where the grouping runs | Evidence that preserves the link |
| --- | --- |
| SQLite | A table column with its default binary order or an explicit BINARY collation |
| DuckDB | A table column whose default or declared order is binary, C or POSIX |
| PostgreSQL | A deterministic collation on that column in the catalog |
| MySQL and MariaDB | The dialect reads the text by code point even under a folding collation |
| Combining database | Its own input tables group text exactly. Loading cannot restore a key a source has already grouped together. |

Sync records a column's evidence in the field's catalog details.
SQLite and DuckDB retain declarations in the table definition.
A view or an unrecognized definition there supplies no proof.
SQLite checks the schema version when a match depends on this evidence,
using the same version read that protects the statement's column names.
Sync after changing a column's collation.
A calculated output is marked so an explicit conversion can use the
expression rules (`compatible`) even through another question.

Missing values, including infinite PostgreSQL and DuckDB dates and
timestamps, never match. Each end uses its own field settings. The
compiler checks ISO text and epoch counts with the configured reader
beside the equality on stored values. The reading must fit the result
clock. A dialect can supply a more direct test with `keyPresent`.
An indexed time filter keeps its bound on the stored column and checks
the reading alongside it so a missing reading cannot pass the bound
("Times that show blank" in [Time](#time)).
Two counts a fraction apart can show the same time. Each still matches
only itself.
PostgreSQL checks the clock range,
the magnitude of a number and the length of its digits, including trailing
zeroes. SQLite checks the actual storage class, number and flag grammar
and configured time reader. Epoch storage accepts numeric values only.
For raw calendar days and dates and times from SQL questions, the
SQLite comparison calls the result reader with the report zone for
days and the source zone for local times.
Where equality makes one presence test enough, PostgreSQL can
filter the target before merging. DuckDB checks finiteness and the
readable calendar on the reference so it can probe the target's index. SQLite
uses each field's time storage when checking a key. For example, a
DATETIME field set to epoch milliseconds reads 1704067200000 as the
start of 2024 in UTC. The comparison uses the stored number. SQLite
compares the storage classes without affinity under BINARY. PostgreSQL
overrides text collations with the deterministic database default.

The catalog reflects the last sync. A dialect can check live types
(`keyGuard`). DuckDB checks the bound types and PostgreSQL checks the
numeric kinds on both sides, so a whole number changed to a double
cannot match on those paths. PostgreSQL type and operator errors ask
for a sync if a column changed. A statement's result describes its
outputs. It need not include either column of a join condition, so it
cannot reliably detect a type change there. Other changes can still
give a wrong answer or a database error. [Sync after changing a type](running.md#type-changes-and-indexes-for-links)
before resuming reads.

`@novi/sql` turns a resolved query into SQL and parameters for a dialect.

- It writes generated aliases (`t0`, `c0`) for every table and output
  column, and results are matched to `describe()` by position. Names made
  by Novi or typed by people never become SQL identifiers; only real table
  and column names do, always quoted, exactly as the database reports them.
- Every value is a bound parameter, with a cast where the engine needs one.
  A limit is written as a checked integer.
- What the driver said of a column (its database type) travels with it
  through every boundary: a stage, a saved question, a native question,
  the selects that compute custom columns. The dialect treats it there as
  it treats a table's column of that type (widening, checked arithmetic,
  text stored as another type). A number whose width the database did not
  report is not computed with where the dialect must know it (ClickHouse,
  whose arithmetic wraps); it is never assumed to be 64 bits.
- A row policy is applied where a table is read: the table is replaced by
  `(SELECT * FROM table WHERE policy)` at every reference (the source, a
  join, a foreign-key join, a nested question), before joins and
  aggregation. A column `SELECT *` leaves out (`Dialect.outsideStar`, an
  engine's pseudo-column) is read by the policy alone: whoever reads the
  table under it is not offered the column.

A dialect covers: identifier quoting and escaping; placeholder style and
parameter casts (an `exact` number is bound as text and cast to an exact
type); each registry function it supports (and a `supports` list the
builder reads: a data source's description carries it as `functions`,
beside the combining engine's as `combines`, and the builder offers and
accepts only those, while a question that uses another says which function
the data source cannot run), less the types it cannot compute one of by
the shared rules (`withheld`, carried as `functionsWithheld` and
`combinesWithheld`: such a function is offered for the columns of other
types, and refused of an expression of those); the joins it can make
(`joinStrategies`, carried the same way: MySQL and MariaDB have
no full join, so the builder does not offer "Every row of both"); how it reads each way of storing time (R1), which of them
sort as their times do (`time.ordered`), and time truncation and
arithmetic in a zone (R2, R3); null ordering; true division; boolean
results, and how a condition is made true or false for every row where
`IS TRUE` is not accepted (`definite`); limit and offset syntax; `LIKE`
escaping and case-insensitive matching by simple case folding; a `fence`
that keeps a subquery from being merged; how a column offered as text
whose stored type is not text reads as text, so it sorts, compares, and
takes text functions as text, and how a filter for one value, or a list
of them, still compares it as stored (`storedText`, or `storedRead`, which read the column's database
type; shared code never does); the functions it needs registered
on each connection (`session`, with the settings its SQL's meaning depends
on); limits on list lengths; and how its errors map to Novi's error codes.

**Engines whose SQL has another shape.** The compiler writes a select one
way for most engines, and asks the dialect where its engine takes another.
T-SQL is the one that needs all of these:

| T-SQL | The dialect says | The compiler writes |
| --- | --- | --- |
| A predicate is not a value: neither `SELECT a = b` nor `WHERE flag` | `truth` | Each writer marks its predicates (`Compiled.condition`). A predicate read as a value is a `CASE` that gives a `bit`; a value read as a condition is compared with 1 |
| A row limit is at the head of a select, or an `OFFSET … FETCH` that needs an order | `window` | `TOP (n)`, or `OFFSET … FETCH` where rows are skipped (`compile/window.ts`) |
| `GROUP BY` takes neither a position nor an expression that reads no column | `applies` | Each grouping is named by a `CROSS APPLY (SELECT …)` after the step's tables, and grouped by that name (`compile/applied.ts`). A value a writer reads several times (`once` in `sql.ts`) is named the same way, by an aggregate over its one row, which the planner does not copy (`heldValue`) |
| `ORDER BY` reads an output's name only where it stands alone, and takes no key twice | `orderByInputs: "always"` | A step that sorts does so in a select of its own, by names |
| A subquery takes neither a `WITH` nor an order without a limit | `nativeColumns.plainSubqueries` | A SQL question's `WITH` is moved to the head of the statement, and its order ends in `OFFSET 0 ROWS` (`native/derived.ts`). Two such questions that name a part alike are refused |
| Text is compared under the database's collation where a parameter stands alone | `textConstant` | Each text of a question built from parts carries the collation text is read under; a tag's value in a hand-written question stays bare |
| `COUNT(*)` is a number of 32 bits, and fails past it | `count64` | `COUNT_BIG` |

MySQL takes the expression a statement groups by in `ORDER BY` only where it
stands alone and holds no bound value (`only_full_group_by`, error 1055), so
its dialect writes a grouping's sort key by the output's name, and whether it
is missing with `ANY_VALUE` (`Dialect.groupingKey`). An index that serves the
grouping serves the order too where it is descending, or the column is `NOT
NULL`: MySQL then leaves the test for missing values out by itself. Ascending
on a column that may be missing, the groups are sorted once more, so that
missing ones come last. The mode stays on: it refuses a statement
that would answer with any row of a group.

**How the SQL compiler keeps the time rules.** A time the compiler
computes carries a marker of what kind of reading it is (`Compiled.reading`
in `dialect.ts`): `shown`, a reading the zone's clock shows, never one it
skips; `ordered`, perhaps a skipped one, but in its instants' order; or
none, a reading R2 reads (`TimeDialect.shown`) before anything compares,
sorts, or groups it. A reading not `ordered` is sorted, and its least and
greatest taken, by its instant. Steps and levels of custom columns are
subqueries, kept apart by the dialect's `fence`. These are the compiler's
means, not the rules: an engine compiled another way meets the rules
themselves ([An engine that does not speak SQL](extending.md#an-engine-that-does-not-speak-sql)).

Engine requirements the dialects rely on:

| Engine | Needs |
| --- | --- |
| SQLite | Functions registered on every connection, implemented in `@novi/core`'s `sqlite-functions.ts` from the same code as `time.ts`: `novi_to_zone`, `novi_from_zone`, `novi_iso_instant`, `novi_iso_day` (times in a zone and ISO text), `novi_number_text` (a number kept in a column of text, as it is shown), `novi_fold`, `novi_lower`, `novi_upper` (case), `novi_to_number`, `novi_round`, `novi_add`, `novi_sub`, `novi_mul`, `novi_neg` (whole-number arithmetic that fails past 64 bits, where SQLite's turns the result into a double), and the aggregates `novi_var_samp` and `novi_stddev_samp`. The driver binds whole-number parameters as integers. The dialect declares the list (`session.functions`, from `SQLITE_FUNCTIONS`) and the driver registers exactly that list. SQLite has no exact decimals: an exact number with a fraction is a double there, as its own values are. |
| PostgreSQL | Nothing beyond the server. `lower`, `upper`, and case folding follow the database's character tables, but for `ß`, which `upper` makes `ẞ` on every database (databases differ on it), and text is ordered by the database's collation: the tests run on a database of PostgreSQL 17's built-in `C.UTF-8` (code point order, Unicode's simple case mappings), where both agree with the other engines; on one of `en_US.UTF-8` text orders as that locale does, and macOS's tables also map titlecase letters and some Greek ones otherwise. Whole-number arithmetic and bins are computed as `bigint`s, so a narrow column's result fails only past 64 bits; a `real` is read as the double that is exactly its value. A type offered as text that is not one of PostgreSQL's text types (an enum, `uuid`, `inet`, `citext`, `xml`) is read as `text`, and a table's `character(n)` without its padding (a question in SQL keeps it, as its run shows it, in its windows too); a `citext` column therefore compares with case. A filter for one value compares a `uuid` or `character(n)` column as stored, and an enum as text, since text naming no value of the enum would fail. |
| MySQL, MariaDB | One family module writes both dialects (`dialects/mysql-family.ts`), and one the drivers (`drivers/mysql-family/`); each product's own file says what differs. MySQL 8.0.28 or later on a 64-bit server, MariaDB 10.6 or later, and the server's time zone tables; `test()` tells the products apart by what each answers, not by its version string: probes only one answers (MySQL's `ICU_VERSION()`, `REGEXP_LIKE` with `c`, and `CONVERT_TZ` past 2038, which needs 8.0.28 on 64 bits; MariaDB's dynamic columns and `utf8mb4_nopad_bin`), with the version as a second opinion where it names MariaDB. It refuses the other product's server (naming the engine to choose), a server neither vouches for (saying the version it reported), an older version, and a server without the tables (with the command that loads them). Each run sets the session to UTC, the SQL mode `ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION` (backslash escapes and double-quoted strings are as the statement gate reads them; a mode that changes them is refused), and a binary collation that keeps trailing spaces (`utf8mb4_0900_bin`, `utf8mb4_nopad_bin`). Comments the server runs (`/*! … */`, `/*M! … */`) are refused. Text is read as `utf8mb4` under that collation whatever the column's character set and collation, so comparison, grouping, sorting, and distinct counts are by code point with trailing spaces, as on the other engines; `ENUM` and `SET` sort by their text, not their number. A filter for one value compares the stored column first, so its index serves it, then the text exactly; for a column in another character set the value is converted to it, by way of `utf8mb4`: MySQL takes a bound value for one of the set around it and refuses the statement where that cannot hold it. Case is mapped with the tables of a collation fixed by name, plus `ß` to `ẞ` and the fold's exceptions, so it does not depend on a column's collation or the server's version: neither product has `TRANSLATE`, and a chain of `REPLACE` the size of the shared tables overflows MariaDB's stack. That is a difference from the other engines, accepted: MySQL's case follows Unicode 9.0 (`utf8mb4_0900_bin`), so a letter given a case later keeps its own (`upper('ა')` is `ა`, where the others give `Ა`); MariaDB's follows Unicode 5.2 (`utf8mb4_unicode_520_ci`), so `contains('Ɦ', 'ɦ')` ignoring case is false there and true elsewhere. `packages/sql/test/engines/mysql-family.ts` lists every such letter of the shared tables (each product's `differences.caseDiffers`), which `text.test.ts` reads. A regular expression's `$` is written so it matches only at the end (both products' match before a final newline). Exact numbers are bound as a `DECIMAL` of their own digits up to the product's scale (30, 38) and refused past it. Both servers multiply decimals in nine words of nine digits counted from each operand's declared digits, and where a product needs more words, or more than 65 digits or the product's places, they drop digits without an error (`12345678901234567890.12345678901234567891` squared in a `DECIMAL(40, 20)` is wrong in its whole part). A sum or a difference is computed in words too (the larger whole part's, one for a carry, and the places'), and drops places past nine without an error: `0.9999999999` plus 65 nines loses its last place. A result past 65 digits is given whole, but a select that passes it on keeps the type's largest value instead, without an error (the largest `DECIMAL(65, 30)` doubled in a subquery comes back unchanged). So the dialect works out the digits each product, sum, difference, and total of decimals needs from its operands' declared precision and scale (`dialects/mysql-exact.ts`: a product's whole digits in words and each operand's places in words, a sum's larger whole part, a carry, and its places, at most nine words, 65 digits, and the product's places; a total with 15 more whole digits, for up to 10^15 rows) and refuses before it runs one it cannot compute exactly, naming the columns whose declared digits add up past it (Numbers past what an engine holds): a `DECIMAL(38, 10)` squared, and a `DECIMAL(65, 30)` doubled or totalled, are refused whatever their values. The servers count the digits of the type they declare for a value, which for a computed one (a total, a rounded or floored value, a choice between values) may be more than it can hold, so such a value is cast to the digits the dialect worked out for it before it is multiplied or added. On MariaDB the rule was held against the server for every pair of 116 types (`decimals.test.ts` keeps a generated sample): it never allowed a near number; of the products it refuses, 1,284 of 7,535 were exact for the values tried, and of the sums 2,322 of 3,420. A hand-written question's decimal column has the digits the protocol reports for it; one whose digits are not reported is not computed with; whole-number arithmetic on unsigned columns is computed as `DECIMAL(20, 0)`; doubles are rounded through their shortest text as a decimal below 1e35, and kept as they are above it. `CONVERT_TZ` converts with a named zone only within a range (MariaDB 10.6: 1970 to 2038-01-19; MySQL 8.0.28 on 64 bits: 1970 to 3001-01-18) and returns its input unchanged outside it: there, a time read in a zone is missing (the instant is checked with `UNIX_TIMESTAMP` and `FROM_UNIXTIME` once, so a moved time grows the statement by a step), and so is its bucket. A filter on a bucket or a day that reaches outside the span every server converts (`ZONED_EVERYWHERE`, 1970 to 2038-01-19) keeps the server's range as bounds on the stored column (`TimeDialect.zoneRange`), and a click on such a bucket filters the bucket, so both select exactly the rows whose bucket is shown. A bucket that holds the first instant the servers convert but starts before it (Berlin's 1 January 1970 begins an hour earlier) keeps the first moment core works out for it, so it is shown, moved, compared, filtered on, and clicked as on the other engines. A wall-clock reading is read as an instant from the offset a day before and a day after (R2), since neither product documents what a conversion from a zone gives at a clock change; where the two offsets agree (away from a change) the reading is read with that one and the checks of which reading each candidate shows are skipped; a day before or after past an end of the range is probed at that end, so a reading is missing only where its own instant is outside the range. `TIMESTAMP` is an instant and `DATETIME` a wall clock, through hand-written questions too (`nativeTimes`); a `TIMESTAMP` or `DATETIME` of four to six digits of a second is compared with a shown time by its millisecond (`TimeDialect.finerThanMilliseconds`). `ORDER BY` refers to outputs by their expressions (`orderByOutputs`): MariaDB reads an alias inside an expression as the input's column; on MySQL a grouping is sorted by its name (`groupingKey`). Median and percentiles are not offered: MySQL has no such aggregate, and MariaDB's are window functions only. Both dialects run against servers in the tests: MariaDB 10.6, and MySQL 8.0.28 and 8.4. |
| ClickHouse | 24.3 or later, with the analyzer; `test()` checks the version. Each statement is sent with the settings the meaning of the dialect's SQL depends on (its `session.settings`: missing join sides are `NULL`, `ALL` join strictness, `NULL` never matches in `IN`, an empty aggregate is `NULL`, positional `ORDER BY`, the session zone UTC, and an error rather than a partial answer when reading, grouping, sorting, or joining outgrows a limit, and text read as the nearest double), and with `readonly = 2`; the user's settings profile must allow changing them ([Connecting ClickHouse](running.md#clickhouse)). Values are typed query parameters (`{p1:String}`), sent apart from the text, each as a field of the request's form beside the statement's; ClickHouse's HTTP interface takes 1,000 values and fields of 128 KiB (its server settings `http_max_fields` and `http_max_field_value_size`, which a request cannot raise), so the dialect states those limits (`maxParams`, `maxStatementBytes`) and the driver refuses past them before sending; the choices of a list (`in`, `not-in`) are one `Array` value (`x IN {p1:Array(Int64)}`), so a list of any length is one of the 1,000, and one longer than 128 KiB of text is refused in the person's words; numbers compared with a column of a known number type are written in the column's own type (`Array(UInt64)`, `Array(Decimal(19, 4))`; `Float64` for doubles), so the index serves them and a large identifier is compared exactly, and a choice that is no value of the type (a fraction against whole numbers, a number past the type's range, more places than its scale) is left out, since it matches nothing and ClickHouse would read it as another value (300 as an `Int8` is 44; 1.00005 as a `Decimal(19, 4)` is 1.0000); days and times are lists of `Date32` and `DateTime64(3, 'UTC')` against the stored column, which ClickHouse converts to the column's type exactly or leaves out; a whole number compared with a double column is bound as a `Float64`, since ClickHouse uses a `Float64` sort key only against one. Aggregates use the `-OrNull` forms; whole-number and decimal arithmetic, sums, rounding, and bins are computed in a type that holds every result they can have (from `Int64` to `Int256`, `Decimal64` to `Decimal256`, by the operands' digits), and refused past 76 digits, since ClickHouse's own wraps; floats are rounded half away from zero through `Decimal128`, where ClickHouse rounds half to even; text matching is `position`, `startsWith`, and `endsWith`, so no pattern escaping is involved; variance is the stable form, median and percentiles `quantileExactInclusive`, an exact distinct count `uniqExact`, an approximate one `uniq`. `DateTime` and `DateTime64` are instants whatever their zone; there is no type for a local date and time, so a column marked as one is read as its wall clock in UTC. Converting to a zone corrects ClickHouse's reading of wall-clock times a clock change skips. A number of seconds or milliseconds since 1970 is missing outside the years the server's `DateTime64` holds, which the statement asks it: 1 to 9999 from 26.8, 1900 to 2299 before. |
| Redshift | Provisioned clusters and serverless workgroups alike, over the PostgreSQL protocol; `test()` checks that the server is Redshift. Every run's transaction sets the session zone to UTC, `extra_float_digits` to 2 (a double arrives as it is stored; rounding and text work on its 15 significant digits, as Redshift shows it, apart from that setting), `enable_numeric_rounding` (a decimal cast to a whole number rounds rather than truncates), and `enable_case_sensitive_identifier` (a quoted name keeps its case). Functions that run only on the leader node (`SUBSTR`, `LOG`, `NOW`, `GENERATE_SERIES`) are not used, nor `IS TRUE`, which Redshift takes only in a `WHERE` clause. A wall-clock time is read as an instant with `CONVERT_TIMEZONE` from UTC only (the offset a day before and a day after, checked), since Redshift does not document what a conversion from a zone gives at a clock change. Case is mapped, and text matched ignoring case, with Unicode tables written into the statement (`TRANSLATE`), and text matched with case under the `case_sensitive` collation, so neither depends on the database's collation. Equality, grouping, and ordering of text follow Redshift's rules, which Novi does not override: trailing spaces are not significant, and a database or column created `CASE_INSENSITIVE` ignores case. Whole-number sums, differences, products, and bins are computed as `BIGINT`s; a result past that fails. Variance and standard deviation are not offered (Redshift promises no stable computation, and its results vary between clusters); medians and percentiles are `PERCENTILE_CONT` of doubles, and Redshift computes only those of one value in a statement, and none beside a distinct count, which is refused before it runs. Text is matched under one collation on both sides, with no length cast that could cut a pattern; a `CHAR` column is read as text without its padding. A `REAL` is sent as the double that is exactly its value, since its eight digits do not always identify it. An exact number is bound as a `DECIMAL` that holds it (20 digits where 19 exceed 64 bits). An approximate distinct count is `APPROXIMATE COUNT(DISTINCT …)`. The dialect is tested on PostgreSQL with stand-ins for Redshift's functions (`packages/sql/test/redshift-stand-ins.ts`) and has not run against a cluster. |
| Snowflake | Its SQL API, and a user with a key pair; before a connection is used, and every ten minutes after, the driver asks what a statement's session is: any role, warehouse, or database but the ones the settings name is refused, and so is a user with `QUOTED_IDENTIFIERS_IGNORE_CASE` on, for whom `"c0"` and `"C0"` are one name. Every statement is sent with the session zone UTC (`session.settings`), the one parameter its meaning depends on; the others an administrator may set, and the API gives no way to override (`WEEK_START`, `TIMESTAMP_TYPE_MAPPING`, the formats of dates and times), are not relied on: weeks are counted from ISO days, types are named in full, and every format is written out. The times of a result are asked for in one form, which the API lets a statement set, and read in no other (`TIME_FORMATS`). A placeholder is `?`, cast to its type in the statement. An instant is a `TIMESTAMP_LTZ`; a `TIMESTAMP_NTZ` column is compared with readings, as stored; a `TIMESTAMP_TZ` is read as the instant it holds. `CONVERT_TIMEZONE` is used from UTC only, as on Redshift, since what it gives of a reading a clock change skips or repeats is not documented. Text compares, groups, and sorts by its UTF-8 bytes. A column's collation may set aside case, accents, or blanks, and `INFORMATION_SCHEMA` does not say which columns have one, so every text column is read without (`COLLATE(column, '')`): filters, row policies, keys, field filters, and a native question's columns alike. Case is mapped, and folded, by Unicode tables written into the statement (`TRANSLATE`). A product of decimals with more than 12 places between them, which Snowflake rounds, is computed as a `DECFLOAT` and refused past 37 places. A sum, a difference, a product, or a total of a `DECFLOAT` column is refused, since Snowflake rounds it past 38 digits without an error; “As a number” computes it in doubles. A division casts both its sides to doubles, constants included: of two `NUMBER`s Snowflake keeps six places more than the dividend has, up to 12. `AVG` is of doubles, medians and percentiles are `PERCENTILE_CONT` of doubles, and variance and standard deviation are not offered (Snowflake promises no stable computation). A double's text and its rounding work on its 15 significant digits. The dialect runs on DuckDB with stand-ins for Snowflake's functions (`packages/sql/test/engines/snowflake-stand-ins.ts`) and has not run against an account. |
| Databricks | A SQL warehouse of any kind, over Unity Catalog, whose schemas are named by their catalog and themselves (`main.sales`, `NativeSyntax.catalogs`), through the Statement Execution API; written from Databricks' reference, and not run against a warehouse. The API takes no settings with a statement, and an administrator may have changed the two that would change its meaning (`TIMEZONE`, and `ANSI_MODE`, off in older accounts), so the SQL depends on neither: a `TIMESTAMP` (an instant) is compared and counted in microseconds since 1970 (`UNIX_MICROS`, `TIMESTAMP_MICROS`) and never converted, truncated, or taken apart, since those read the session's zone; every wall-clock time is a `TIMESTAMP_NTZ`, on which nothing reads one; text is cast with `TRY_CAST`; and a division by zero is made missing first. Times are handed over as text of UTC's clock, since how the API writes a `TIMESTAMP` is not documented. Values are typed named parameters (`:p1`, each with its type beside it), a decimal bound as text and cast where it stands to the digits it has; a fraction of a percentile is a literal, checked, since `PERCENTILE_CONT` takes no other. A decimal holds 38 digits, and the common type of two that need more drops places and rounds, without an error; what a sum or a product then keeps is not documented; whole numbers wrap where `ANSI_MODE` is off. So whole numbers are computed as decimals, and the operands of a sum, a difference, or a product of decimals with places whose type would pass 38 digits give up digits before the point until it does not, and never one after it (`dialects/databricks-exact.ts`). A sum's keep one digit less than the largest sum has; a product's share what its places leave, and it is refused before it runs, naming the column with the most places, where a factor would keep fewer than 8 (and fewer than its type has): `DECIMAL(38, 18)` times `DECIMAL(10, 2)` is computed, and times itself refused. A choice of decimals no one decimal holds is refused. A value that needs a digit given up, and a result that may pass 38 digits though its type has no places to lose (whole numbers, a total), fail with `NUMBER_OVERFLOW` whichever way the mode is set: what is then missing, the statement raises the error for (`RAISE_ERROR`). A stored number is compared as it is, never cast to a type it may not fit, with the digits a constant was written with: a constant with more places than the column is brought to the column's own (`> 10.5` on whole numbers is `> 10`), one past all the column holds is true of every value or of none, and numbers no decimal holds together in any other shape (two columns, a column among the numbers a constant is looked for in, constants alone) are refused, saying what to write instead. A decimal is put in bins of a whole width from its whole part. A conversion from a zone is not documented at a clock change, so a wall-clock time is read as an instant with `CONVERT_TIMEZONE` from UTC only (the offset a day before and a day after, checked). A `FLOAT` is read as the double that is exactly its value; not a number, which sorts above every number, and the infinities are missing where they are used. Text compares by its bytes; a column of another collation is read under `UTF8_BINARY`, and compared for one value as stored beside. Case is mapped, and text matched ignoring case, with Unicode tables written into the statement (`TRANSLATE`); matching is `CONTAINS`, `STARTSWITH`, and `ENDSWITH`, which take no pattern. Medians and percentiles are `PERCENTILE_CONT` of doubles, an approximate distinct count `APPROX_COUNT_DISTINCT`. Variance and standard deviation are not offered (the reference promises no stable computation). Both quotes make strings, a backslash escaping in each but the raw ones (`r'…'`, `NativeSyntax.rawStrings`). Nothing but the account's grants keeps a statement from writing (`capabilities.readOnly` is `none`): the driver lets through statements that only read, a `WITH` judged by what follows its named queries. |
| InfluxDB | InfluxDB 3 Core or Enterprise, whose SQL is Apache DataFusion's, over the HTTP query API; `test()` checks the product and version (`/ping`) and that the token reads the database. Values are `$n` parameters in the request's JSON body, each cast to its type in the statement. Rows arrive as JSON lines named by column, so a statement is first described (`DESCRIBE`) for its columns' types, and one with two columns of a name is refused. A table's `time` holds nanoseconds, from 1677-09-21 to 2262-04-11, and DataFusion's arithmetic on nanoseconds wraps past them without an error (`date_trunc`, `date_bin`, `AT TIME ZONE`, and a cast from milliseconds all go through them), so every time Novi computes is a `Timestamp(ms)`, which holds every instant stored and every bucket, move, and constant around them. `time` is read cut to its millisecond by dividing its nanoseconds toward the past, and compared as stored with a constant written in its own nanoseconds (`TimeDialect.storedInstant`), a constant past what it holds deciding the comparison outright; equality with a shown time is the range to the next millisecond (`TimeDialect.finerThanMilliseconds`), so a click on a shown time selects every row it stands for ([InfluxDB](running.md#influxdb)). A timestamp without a zone is an instant on UTC. A reading on a zone's clock is `to_local_time` of a millisecond timestamp marked with the zone; buckets are built from a time's parts and its date (`make_date`, `floor` of its seconds since 1970); a bound time is read from its text, years 1 to 9999 (one outside is refused), and so is text marked as a time, at the instant it names for every text of the grammar, an offset carrying it past year 1 or 9999 included. A zone's name is written into the statement as a literal, since no conversion takes one as a parameter (`AT TIME ZONE`, `from_unixtime`, and the type `arrow_cast` takes are literals; `tz()` is InfluxQL's): the name from Node's own list that the zone resolves to, never the text supplied, checked again against a grammar with no quote ([Security](#security)). InfluxDB's zone data (chrono-tz) holds each zone's rules through 2099 and reads a zone that changes its clocks as on standard time from 2100 on, where Node's reads its rules on (every one of Node's 418 zones agrees with Node from 1678 through 2099 but `America/Tijuana`'s history in 1965, a difference of zone data versions), so from 2100-01-01 a time is read on no zone's clock but UTC's: there its reading is missing, and so is its bucket and a move of it, as on MariaDB past its range (`TimeDialect.zoneRange`, `exact`, since every server has the same data); a filter on a bucket or a day that reaches past it keeps the range as bounds on `time`, and one wholly past it is false. InfluxDB refuses a statement whose conditions on `time` leave no time (from one day to an earlier one) rather than answer it with no rows, and Novi says so in the person's words. A wall-clock reading is read as an instant with conversions from UTC only (the offset a day before and a day after), since DataFusion's conversion from a zone fails on a reading a clock change skips or shows twice; an interval is read from text, since DataFusion multiplies none by a number. Whole-number arithmetic, rounding, and bins are computed as `DECIMAL(38, 0)` and sums of exact numbers as `DECIMAL(76, s)`, since DataFusion's whole numbers and sums wrap without an error. DataFusion compares, groups, and sorts doubles by IEEE 754's total order (`-0` below `0`, not a number equal to itself and above infinity): a double is made finite with zero's sign dropped where it is used (`finite`), a stored double is compared with a constant by its value and never compared as a key or with a list as stored, and a double beside a decimal in a comparison, `COALESCE`, or `CASE` is compared as a double (DataFusion makes both decimals there, and fails on a large double). Case is mapped one character to one around `UPPER` and `LOWER`, which apply Unicode's full mappings: `İ` and `Σ` are replaced by code point before `LOWER`, and the letters whose full uppercase is several are set aside before `UPPER` with `TRANSLATE`, which replaces grapheme clusters, so each is first fenced off as a cluster of its own, and the noncharacter its stand-ins begin with is escaped where the text holds it, so no stored text stands for anything. Matching that ignores case is one `regexp_like` of the needle's text, escaped in the statement and bound: Rust's `regex` matches without case by simple case folding one character at a time, as the shared tables do for every character with a case but the 56 whose case arrived in Unicode 17. Matching with case is `strpos`, `starts_with`, and `ends_with`, which take no pattern. A double is rounded through its shortest text, taken apart where DataFusion writes it with an exponent. Medians and percentiles are `median` and `percentile_cont` of doubles; an approximate distinct count is `approx_distinct`. Variance and standard deviation are not offered: DataFusion's `var_samp` loses digits far from zero (1e14 + 1, 2, and 4 give 2.3398 for 2.3333). `ORDER BY` keys that are not outputs are computed in a select of their own (`orderByInputs`), since DataFusion finds an output's name ambiguous beside an input column of that name. A statement is parsed at most 50 levels deep, so the time writers name a time once where they can and nest as little as they can. The query API plans reads only. InfluxDB has no time limit for a statement and cannot confirm a stop, so a stopped statement's place is held until the run's own time limit has passed (`capabilities.cancellation` is `disconnect`). Hand-written questions may also be InfluxQL (`influxql`, sent to `/api/v3/query_influxql`): `SELECT` and `SHOW` only, values as `$n` parameters (text, numbers, true or false, and times as ISO text; whole numbers from -2^63 to 2^64 - 1, the range its endpoint takes, those past 2^53 sent as JSON numbers, which InfluxDB reads as 64-bit integers, signed or not), and its columns' types from the plan's schema (`EXPLAIN VERBOSE`), since InfluxQL has no `DESCRIBE`; a column name that makes that list readable two ways is refused. A `SHOW` statement's columns are its answer's, which the driver holds for each class InfluxDB 3 answers (`SHOW MEASUREMENTS`, `FIELD KEYS`, `TAG KEYS`, `TAG VALUES`, and `RETENTION POLICIES`, whose plan names columns its answer does not have); `SHOW DATABASES` is refused, since it lists the server's other databases, and every other `SHOW` of InfluxQL's reference is refused before it is sent, naming the five. Regular expressions (`/…/`) are text no tag is found in. |
| BigQuery | GoogleSQL, over the REST API; written from Google's reference and not yet run against the service. Each run is a job of a name Novi gives it (`jobs.insert`), so asking for it twice is one job, and every page of its rows and every stop is held to that name, its project, and its location. Every statement is sent with the session zone UTC (`connectionProperties`), so a project's own default zone changes nothing. The call takes a token that may write, and BigQuery has no mode that only reads: what is not one query is refused before it is sent, one whose quotes or comments alone make it one is planned first (a dry run says what it is), and the account's roles are the lock behind that (`readOnly: "none"`). Values are typed named parameters (`@p1`), at most 10,000 of them; an exact number is an `INT64`, a `NUMERIC`, or a `BIGNUMERIC`, the narrowest that holds every digit, and is refused past 38 digits on either side of the point. A `TIMESTAMP` is an instant and a `DATETIME` a wall clock, both of microseconds, so equality with a shown time is the range to the next millisecond (`TimeDialect.finerThanMilliseconds`); conversions name their zone, and a week that begins before year 1 is missing. Doubles are added, subtracted, multiplied, and divided by the `SAFE_` functions, which answer missing where the operators fail. Whole numbers are `INT64`, which fails past 64 bits. Decimals are multiplied as `BIGNUMERIC`s, and a product whose operands declare more than 38 places together is refused before it runs, since BigQuery would round it. A double is rounded through its shortest text. Text compares by code point; a column with a collation of its own (`und:ci`) is read without it (`COLLATE(x, '')`), so it compares with case, as on the other engines. Case is mapped with Unicode tables written into the statement (`TRANSLATE`). Medians and percentiles are read from each group's values in order (`ARRAY_AGG`), since `PERCENTILE_CONT` is a window function only and `APPROX_QUANTILES` is approximate; a group past 100 MB of values fails, saying it ran out of memory. A place that is a value's own gives that value. Variance and standard deviation are BigQuery's over `BIGNUMERIC`s, which its reference calls stable, and are withheld from doubles, over which it calls them unstable; both distinct counts are withheld from JSON, lists, and records, which it cannot count so (`withheld`). A number of seconds or milliseconds since 1970 is the microsecond it falls in, found on the number's shortest text. A place, a span, and a range (`GEOGRAPHY`, `INTERVAL`, `RANGE`) are read as their text. A record's fields are columns named by their path (`device.category`); a list is JSON. The columns of a question in SQL come from a dry run, which reads nothing, since a `LIMIT 0` would be billed for the whole read; the second of two outputs of one name has the name BigQuery gives it (`a_1`). |
| SQL Server | SQL Server 2017, 2019, 2022, and 2025, Azure SQL Database, and Azure SQL Managed Instance, over TDS; one dialect, which uses nothing that came after 2017 (no `DATETRUNC`, `GREATEST`, or regular expressions). `test()` reads the product's version, its edition, and the database's compatibility level (110 or later, which `TRY_CONVERT` needs), and refuses Azure Synapse's and Fabric's warehouses, whose SQL is another. Each run's session sets the seven options SQL Server's own clients set (`ANSI_NULLS`, `QUOTED_IDENTIFIER`, `ARITHABORT`, and the others), and a language and an order of dates, so nothing depends on the login's. Values are parameters of `sp_executesql` (at most 2,096 in a statement). Text is read as Unicode under `Latin1_General_100_BIN2`, so case, accents, and code pages do not decide what is equal (`xml` as its text); that collation is written once for each text, where it is read or bound, since SQL Server takes no `COLLATE` over an expression that has one, and what is made from the text keeps it; SQL Server compares every text without its trailing blanks, whatever the collation, so `a` and `a ` are one group and one choice of a filter, except as a key a join or a link matches, where their lengths are compared too. A filter for one value compares the column first under its own collation, with the value given that collation and then the column's own type, so that no code page but the column's cuts it and an index serves it, then the text. `LIKE` takes patterns of 8,000 bytes, so text to look for past 3,998 characters is refused before it is sent. Case is mapped and folded with Unicode's tables written into the statement (`TRANSLATE`), as on Redshift. Exact numbers follow the documented rules of precision and scale (`dialects/sqlserver-exact.ts`): SQL Server drops places without an error where a result needs more than 38 digits, so a calculation that would is refused before it runs. `money` is computed as `decimal(19, 4)` and `smallmoney` as `decimal(10, 4)`, the digits the rules count them with, since their own arithmetic keeps four places; the values of a `CASE` or a `COALESCE` are each given the type the whole has, so that none is rounded to another's places. A double is rounded and written as text by its 15 significant digits, as Redshift's is. A quotient of doubles, a `real` read as the double it is, and an average are computed in doubles. SQL Server reads Windows' time zones, by other names and with rules that change with its operating system, so the dialect asks it for none: a zone's changes come from the zone database of the Node that runs Novi (`clockChanges`), and are written into the statement as a `CASE`, or for a zone that changes every year as tables of some 8,000 bytes at most, each bound as one value (`dialects/sqlserver-zones.ts`): its changes as they came, and from the year on that it follows one rule, those of 400 years, after which the calendar repeats and the statement reads them again. So every time a `datetime2` holds is read by its zone's rule, `9999-12-31` like any other; only a time whose reading would be in year 10000 is read as if on UTC. Text is read as an instant with its offset as minutes, up to the 14:59 Novi's grammar takes, since `datetimeoffset` stops at 14:00; seconds since 1970 are read to the nearest microsecond, but never into the next second, so a group and a filter agree. `datetimeoffset` holds instants; `datetime2`, `datetime`, and `smalldatetime` wall-clock readings. `datetime` holds three-hundredths of a second, shown to the nearest millisecond, and a constant compared with one is the first of its own values that shows the constant or later (`TimeDialect.storedReading`). Variance, standard deviation, median, percentile, and the approximate distinct count are not offered: Microsoft promises no stable computation of the first two, percentiles are window functions there, and `APPROX_COUNT_DISTINCT` needs 2019. The dialect is tested on PostgreSQL with T-SQL rewritten and its functions imitated (`packages/sql/test/engines/sqlserver-stand-ins.ts`); what PostgreSQL would take and SQL Server would not, by Microsoft's documentation, is looked for in every statement first (`sqlserver-rules.ts`: collations, code pages, places cut, arithmetic of `money`, sorts in a nested select). It has not run against a server. |
| Trino | Trino 418 or later (the first with `EXECUTE IMMEDIATE`), over its HTTP client protocol; `test()` checks the version (`/v1/info`), that the account may set the limits every statement carries, and that the catalog answers. One family module writes this dialect and the SQL of services built on Trino (`dialects/trino-family.ts`); each product's own file says what differs. A statement's `?`s are bound in order, each inside a cast to its type; Trino has no typed parameters, so the driver gives the values as constants beside the statement (`EXECUTE IMMEDIATE … USING`), written by one function (`trino-family/constants.ts`): text between single quotes with each quote doubled, the one escape such a string has, whole numbers as digits, doubles with an exponent. Sessions run in UTC (`X-Trino-Time-Zone`), which the driver sends itself. Times are held to the picosecond and a cast to fewer digits rounds, so a time is cut with `DATE_TRUNC('millisecond', …)` before every conversion. A wall-clock reading is read as an instant with conversions from UTC only (the offset a day before and a day after, checked), since Trino does not document what `with_timezone` gives for a reading a clock change skips or shows twice; an instant is sent as its reading on UTC. Whole-number arithmetic is computed in `bigint`, where Trino would compute two `tinyint`s in a `tinyint` and fail; a `real` is read as the double that is exactly its value; a stored double that is not finite is missing. `TRIM` takes away every kind of white space in Trino, so Novi's is a regular expression of spaces, whose ends are written `\A` and `\z`, since `$` also matches before a final line's end. A double as text is written plainly between 0.0001 and 10^15, where Trino writes an exponent (`1.5E0`). Text is compared by code point, an interval's as it is cast to `varchar`. A count since 1970 is added as hours and the milliseconds left, since `date_add` takes no more than 32 bits of a count before version 480. A statement longer than 1,000,000 characters as it is sent, with its values, is refused before it is sent. Median and percentiles are not offered: Trino only approximates them. Nor are variance and standard deviation: Trino's `var_samp` loses digits far from zero (1e14 + 1, 2, and 4 give 2.3398 for 2.3333). `OFFSET` comes before `LIMIT` (`Dialect.offsetFirst`), and a column Trino names itself (`_col0`) is read by its place (`NativeColumns.unnamed`). The dialect is tested on DuckDB with stand-ins for Trino's functions (`packages/sql/test/engines/trino-stand-ins.ts`) and has not run on a Trino server. |
| Amazon Athena | A workgroup of engine version 3, over Athena's API; `test()` checks the workgroup (turned on, its engine, a place for results), that the catalog can be read, and that a query with a value runs. Its SQL is the Trino family's (`dialects/trino-family.ts`), whose statements it writes letter for letter but for a nested value, sent as `CAST(… AS json)`: Athena writes one as text that is not JSON. Values are its execution parameters, the same constants as Trino's beside the statement (`trino-family/constants.ts`), each of 1,024 characters at most; one longer is refused before it is sent, and so is a statement past 262,144 bytes. A query is started with a token of its own, so one sent twice starts once. Results are text; whole numbers and decimals are kept as written, and a value not written as its column's type is ends the run. What Athena does not say is not guessed at: a result whose statement's kind it does not tell is refused, since its first row may be a header or data, and bytes it does not tell are missing, not 0. An Iceberg table whose own columns Athena cannot give is listed as not read ([Sync](#sync)), rather than with AWS Glue's; where one of a page fails the query for all of them, the page is asked again by halves until that one is known. Requests are signed by Novi (`packages/connectors/src/aws/sigv4.ts`, Signature Version 4), with no SDK. |

Engines map the case of letters by the Unicode tables they were built
with. They agree on every letter that has another case except letters
added in Unicode 13 and later and symbols with a case such as circled
letters, which PostgreSQL leaves alone and DuckDB maps; and except on
MySQL and MariaDB, which map by the tables of a collation fixed by name
and leave letters given a case after Unicode 9.0 (MySQL) and 5.2
(MariaDB) as they are (their row above). MySQL's `LOWER` and `UPPER` give a
result no more bytes than the text had, and cut the rest off after a letter
whose other case has more (`LOWER('ȺB')` is `ⱥ`), so its dialect replaces
those 19 letters first (`MysqlProduct.growing`). ClickHouse maps
with `lowerUTF8` and with a table of Unicode's simple uppercase mappings
that the dialect writes into the statement, built from the Unicode tables
of the Node that runs Novi. Redshift maps case, and folds it, with
such tables for both directions, and so do Snowflake and SQL Server.

## Time

- Every run has one **report time zone**: the query's, else the data
  source's, else the instance's (UTC by default), and one **week start**:
  the query's, else the instance's (Monday by default). A result says both
  (`ResultSet.timeZone`, `weekStart`).
- Truncation ("by month") and relative periods ("previous 30 days") are
  computed on that zone's calendar. The server turns relative periods into
  half-open ranges of instants before compiling, truncating "now" to the
  unit, so filters compare the stored column and cached results stay valid
  until the unit turns. A relative period selects exactly the rows its
  buckets count (R3): where a change of the clock sends readings back
  across one of its ends (Chatham's going back from 03:45 to 02:45 crosses
  the 03:00 hour), that end compares the bucket itself, and the other stays
  a range of the column.
- In results every time is an instant in epoch milliseconds. A calendar day
  and the start of a bucket are the first moment of that day or bucket in
  the report zone. The result carries the zone, and charts and tables write
  times in it, so two people in different places see the same bars.
- Filters of time in the web app (a dashboard's date range, the question
  builder's calendar) are shown in the zone the answers are in. An
  answer says it for the question it answers and no other: before that
  one has come, the builder takes the query's, else the data source's,
  else the instance's, as the server will, and says no time until it
  knows which. A range of instants, brushed on a chart or made by a
  drill, shows as its days there, an end at midnight as the last day it
  includes. Changing one end writes that end's day, which the server
  reads in the report zone; the other end stays the instant or the day
  it was, in a row policy too.
- A question's sentence says a filter's times on the same clock wherever it
  is told: on the page, in its history, to an agent, and in the review of a
  public link. A row policy belongs to no question, so its times are said
  and edited in the instance's zone.
- Sync records how each temporal column is stored (instant, local date and
  time, date, ISO text, epoch seconds or milliseconds).
- Drivers set their sessions to UTC and parse temporal and large numeric
  types themselves, so results do not depend on the server's own zone.

`core`'s `time.ts` has the calendar arithmetic everyone uses, and the SQL
engines are held to it by tests over instants around clock changes.

**Rules.**

| Rule | Says |
| --- | --- |
| R1. An instant stays that instant | ISO text with `Z` or an offset names that instant, value by value, on every engine, in a column that mixes offsets and forms too. Text without one is a reading of the data source's clock. Text outside the grammar below, or naming a day the calendar does not have, is missing. |
| R2. A local time has one reading | A reading the clock shows twice (when clocks go back) is the first of the two instants. A reading it skips (when clocks go forward) is read with the offset before the change, which lands after the jump: 02:30 on the night New York springs forward is 03:30 EDT. This holds for a change of any size (Troll's two hours, Lord Howe's half hour, Apia's skipped day). Every path agrees: reading a column, comparing it with a constant on the stored column or on its value, and core's `parseTime`. A reading a calculation makes (a time moved by days, the start of a bucket) is read the same way before anything else reads it. Times sort, and their least and greatest are taken, by their instants: readings near a skipped hour are not in their instants' order (02:30 that night is after 03:15). |
| R3. Buckets are clock buckets | A bucket of an hour or longer holds the instants whose reading on the report zone's clock falls in it: the two 01:00 hours of the night New York's clocks go back are one bucket, and an hour the clock skips holds nothing and is stepped over. A bucket is its first moment: the first instant the clock reads its first reading or later, which where a change skips that reading is the change (Chatham's clock goes from 02:45 to 03:45, so its 03:00 hour that night starts at the change and holds 03:45 to 03:59). It is that moment wherever it is used: shown, compared, moved, taken apart, joined on, and read in a later step. No engine names a zone's changes, so a statement finds the change from how far into one the zone's buckets can start (`skippedLabelDistances`: 15 minutes in Chatham, none in most zones), read once per zone over 1800 to 2128. A bucket need not be one stretch of instants: where a change sends readings back across one of its edges, its readings come again after another bucket's (Chatham's clock going back from 03:45 to 02:45 crosses 03:00, so the 02:00 hour comes, then part of 03:00, then 02:00 again). A filter on a bucket, and a click on one, select exactly the rows the bucket holds. Minutes are exact spans of sixty seconds. `startOf`, `shiftBucket`, `bucketEnd`, `bucketIsSpan`, relative periods, bucket filters, and drills all use this one definition. |
| R4. A date and a time compare by day | A date and time compared with a date is compared with that day in the report zone: "created at is January 15" is the half-open range of instants of that day, "after January 15" starts at the next midnight. A date compared with an instant, a constant or one computed, is compared with the instant's day the same way: a day equals every instant in it. |

**Times that show blank.** An engine can keep a time no result shows: a day
past the last one the result's calendar has, an infinite date, a count of
seconds no clock holds, text in a SQLite column of dates. It shows blank,
so it is missing (R5) to everything that tells a missing value from one
that is there: a filter, a list of values, a count, and a group. One test
decides (`packages/sql/src/compile/presence.ts`, from the dialect's
reading of the column), so three rows of which one shows blank count two,
and the blank is in one group with the rows that hold nothing.

| Where | How the test is made |
| --- | --- |
| A comparison with a constant | Beside the bounds, which stay on the stored column for its index. Not at all where both bounds lie in the years 1 to 9999 and the column's type holds only times (`TimeDialect.readableWithinCalendar`) |
| `is-null`, `not-null`, `coalesce`, a missing value in a list, `count`, `count-distinct`, `approx-distinct` | The value is read as missing where the test fails |
| A choice between values (`case`) | Each result is read as missing where its own test fails, so what is chosen needs none |
| A group by the column | Grouped as stored, which an index or a sort key serves, then each group tested once and the blank ones merged; for each row where an aggregate beside it does not merge (an average, a distinct count) |
| The first groups by the column, alone or beside others, sorted by the groupings in any order, with a limit | Grouped as stored, sorted and limited, which an index serves without reading on, then each group tested once. The rows are read again only where a blank time is among the groups asked for |
| A group by a bucket of it | For each row |
| The same column in a step a filter on it already narrows | Not again |

Snowflake recommends years up to 9999 and does not say how far past them
a column reaches, nor that it takes a bound there. So its dialect tests
counts and text, and takes every stored date and timestamp for one that
shows.

Only PostgreSQL reads the first groups that way (`Dialect.keyAbsent`,
`QueryCompiler.firstGroups`), whose B-tree gives a time in order. Missing
values sort last, so a blank time only ever moves a group later: groups
reached with no blank time among them are the first ones, each whole. So
are all of them where the limit is not reached, those that are one once
read merged, and as many as asked for that read in the one time that
sorts first, where `-infinity` comes before them: one group more is
taken there.

Elsewhere what was reached is left and the rows are read again, in two
parts: the first groups of those whose every such time reads, which an
index lets stop again, and the groups of those where one is blank or
missing, found by ranges of the column. The second part reads every row
where no index leads with the column.

| Read | What stops at the limit |
| --- | --- |
| A table, its joins, or a saved question of them | Both readings, as above |
| A SQL question | The first reading, its text written `NOT MATERIALIZED`, since PostgreSQL else keeps the rows of what is read twice. Where a blank time was reached too soon, every row is read: the text may take other rows each time (`LIMIT` without `ORDER BY`), and an answer is of one reading |
| A step or question a limit has narrowed | Nothing: its rows are grouped once |
| A step that groups with no limit of its own, which later steps filter, or group again by its groupings, taking its times as they are | A reading of the whole question with its times grouped as stored, as below |
| The same where a later step computes with a time, or computes anything beside or after a filter | Nothing: every row is read |
| The same where a later step joins, or an aggregate has a part in the order or in a later grouping | Nothing: every row is read, since a blank group is whole only then |

A question whose summary has no limit and whose last step has one is
written twice in one statement (`QueryCompiler.eitherWay`): with its times
grouped as stored in every step, and as elsewhere. In the first, each group
of a blank time is marked, a later filter lets a marked row through, and a
later grouping keeps the mark. Where no marked row is among the first ones,
they are the answer, and the second reading does not run; else the second
is the answer, which may read every row. Where no index serves the first
reading, it reads every row too, so a blank time among the first rows costs
two readings of the table.

A later step may use such a time only as a grouping, a sort key, a column
it passes on, or what a filter compares with constants (`takesAsIs`). What
is computed from a blank time is not what is computed from a missing one:
`coalesce` puts it elsewhere in the order, and an infinite time has no year,
which is an error in PostgreSQL. A row that only its mark took through a
filter can fail any other computation too (a product past the widest whole
number), so beside or after a filter a step computes nothing but counts,
least and greatest values.

A later join on something grouped reads the column it came from, such as
the UUID behind its text. That column goes through both groupings beside
it, and one that can hold what reads as missing (a time that shows blank, a
double that is not finite, a blank in a SQLite column of numbers) only where
its value reads, so it never splits the group of missing values.

The test goes with the value: a later step, a question built on this one,
a column of one's own, and a bucket keep it. A SQL question's column is
tested as its driver reads it. A time computed from one (moved, or taken
apart) and the least and greatest of a column are not tested, and a sort
of rows keeps the stored order, so an index still gives its ends.

`addUnits` and `time-add` move minutes and hours as exact spans of the
instant: an hour after 01:30 on the night New York springs forward is 03:30.
Days, weeks, months, quarters, and years move the reading on the report
zone's clock and keep the rest of it: a day after 01:30 is 01:30, which on
the night clocks change is 23 or 25 hours later; a month after January 31
is the last day of February. The reading a move lands on is then read by
R2, so one the clock skips is the reading after the change, and a chain of
moves is each move in turn. `time-diff` in minutes and hours counts
exact spans. Relative periods read "today", "this month", "the previous 7
days", "the previous 7 days and today", "the next 3 months": the whole units
before (or after) the current one, and the current one when it says so.

**The grammar of times in text.** A day `YYYY-MM-DD` with a four-digit year
from 0001, optionally `T` or a space and `HH:MM`, `:SS`, and a fraction of up
to nine digits, optionally `Z` or an offset `±HH`, `±HHMM`, or `±HH:MM` of
at most 14:59. Nothing before or after it. The day and time must exist on
the calendar (no 30 February, no hour 24). Novi carries times to the
millisecond: digits of a fraction past the third are cut, never rounded, on
every engine, so 23:59:59.9999 is still that day. A stored column that holds
finer times, or whose type is not known on an engine that has such types,
is compared with a constant by the millisecond the constant names
(`TimeDialect.finerThanMilliseconds`), so a filter on a time as shown
selects every row shown at it. A column of seconds or milliseconds since
1970 that may hold a fraction (a decimal, a double, SQLite's `INTEGER`, a
type not known) is compared as a range of its numbers, and at the ends of
that range by the time the engine reads, since each engine rounds or cuts a
fraction its own way. One of whole numbers is compared as it is stored. A
number past the times an engine holds is missing (`countWithin`).
`counted-times.test.ts` holds this on every engine the tests run, at the ends
of its number types and of its times. A constant names no time after year
9999, so a comparison that would need the next millisecond or day has no
upper end. Constants in queries are read by
the same grammar (`parseTime`), and rewriting a query never turns an invalid
constant into a valid one.

**Filters reach the stored column.** On tables of billions of rows a
filter is fast only when the engine can use it to skip data. A comparison
of a stored time with constants (any operator, `between`, "is on a day", a
relative period, a bucket compared with a constant, `time-range`) compiles
to comparisons of the column as it is stored with bound constants, with no
function or cast around the column, for every way of storing time whose
stored order is time order:

| Storage | PostgreSQL | DuckDB | MySQL, MariaDB | SQLite | ClickHouse | Redshift, BigQuery | Databricks | Trino, Amazon Athena | Snowflake | SQL Server |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| instant | range on the column | range on the column | range on the column | converted (text) | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column |
| local date and time | range on the column | range on the column | range on the column | converted (text) | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column |
| date | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column |
| epoch seconds, epoch milliseconds | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column | range on the column |
| ISO text | converted | converted | converted | converted | converted | converted | converted | converted | converted | converted |

"Converted" storage kinds are text that may not sort as its time does
(offsets and forms may be mixed), so no range on the raw text is correct:
the statement reads each value as R1 says and compares that. Near a clock
change a local column keeps the range on the stored column as a coarse
filter and adds the exact condition beside it. A bucket compared with a
constant is a range of the stored column where each bound of the range is
an edge no change of the clock sends readings back across
(`bucketEdgeIsExact`); otherwise it compares the bucket as computed, by its
first reading, which is exact, and beside it a range of the stored column
that surely holds every time in the buckets: each end moved out by as far
as the report zone's clock moves within two days of it, so the column's
index, sort key, or files still narrow what is read (Chatham's hour from
02:00 on the day its clock goes back is 12:15 to 13:15 UTC and 14:00 to
14:15; the range is 11:15 to 14:15). A comparison of a number
after binning (the drill from a histogram bar) is a range of the column
too, where the bin is one ([Bins](#structured-queries)). Tests assert the range form in the SQL of every dialect, and check it
in DuckDB's query plan and in ClickHouse's account of the parts and
granules it reads; the cost test checks that the range beside a bucket at
a clock change chooses what PostgreSQL, PGlite, the Redshift stand-in,
MariaDB (by an index), DuckDB (by row groups), and ClickHouse (by
granules) read (SQLite's instants are text, compared as read), and an
InfluxDB server that reads at most two files in a query answers that hour
from its own.

A filter in a later step on a bin or a bucket a step before made (or a
saved question it reads made) is moved into the step that made it, where
it is a range of the stored column, when that gives the same rows: the
earlier steps it passes have no limit; the later step has no right or full
join; the filter is one of the step's filters and reads only that column
and constants; and the column is one of the earlier step's groupings, or a
row's own column where it does not group (`compile/move.ts`). Otherwise it
stays, compared as computed.

## Data sources

### Drivers

An engine is a driver and, when it speaks SQL, the dialect its SQL is
written in, registered with the server as one entry
(`apps/server/src/engines.ts`). The driver is an object with an id:

| Member | Does |
| --- | --- |
| `id`, `displayName` | Names it; the id is stored on each data source. |
| `experimental` | Whether it has never run against the engine or service itself, only against documentation, a relative, or a stand-in. The screens that offer it say so beside its name, which does not. |
| `form` | The connection form, as a `FormSpec`: controls, which are secrets, defaults, and the rare short help (labels and placeholders say the rest). The admin form is rendered from it, with every advanced control under one "Advanced options". A text control that takes paths of files on the server says so (`serverPath`): the form lists under it the folders the server may open files from, which `GET /api/v1/engines` sends beside the engines (`fileRoots`), in place of an example path. |
| `capabilities` | What it supports and how firmly (below). |
| `defaultStatementLimit` | How many statements a source of the engine runs at once, all servers together, unless an administrator sets another number: `DEFAULT_STATEMENT_LIMIT` (16), or fewer for a warehouse with a fixed number of slots. |
| `statementLimitPerServer` | Whether each server reads its own copy of a source's data (a synced source's copy on that server's disk), so the limit holds on each server instead of being divided among them; false where the servers read one database. |
| `readingRevision` | The revision of how the engine's values are read, 1 where left out: part of what every saved result and combining input is known by, so none is served once its engine's values read as something else. Raised by whoever changes that. |
| `engineVersion` | The version of an engine that comes with Novi (DuckDB's): part of what an answer kept with its copy is known by, since another version may compute another. |
| `connect(config, context)` | Opens a pool and returns a connection with the members below. The context checks hosts and files, gives the source's time zone, what the dialect needs of every session (`session`: functions to register, settings to send), and a work folder of the source's own where the driver lets the engine write temporary files. |
| `test()` | Checks reachability, credentials, and that the account allows what the dialect needs, with errors a person can act on. |
| `introspect(options)` | Lists schemas, tables, columns, keys, and the columns each table is partitioned and sorted by, in pages, with schema filters; where it declares `resumesListing`, from after a given table (`after`), each page at the cost of a page. One table it cannot read is listed with why (`unread`), and the listing goes on. |
| `run(request, options)` | Runs one statement and returns its columns, an async iterator of row batches, what the engine calls the statement, and what it read. |
| `close()` | Releases the pool. |

| Capability | Says |
| --- | --- |
| `structured`, `native` | Whether it runs compiled questions, and queries people write in its languages. |
| `schemas`, `foreignKeys` | Whether tables live in schemas, and whether it reports foreign keys. |
| `cancellation` | How cancelling reaches the engine: `confirmed` (the engine says the statement stopped), `disconnect` (the connection is destroyed and the engine is expected to stop), or `abandon` (the engine may run it to its end). The engines route answers it; showing it on the admin screen is planned. Nothing promises more. |
| `readOnly` | How firmly a run is kept from writing: a read-only transaction rolled back, a connection opened read-only, each statement in the engine's read-only mode, or only the credentials. |
| `binds` | Whether the engine takes bound values. Without them only native queries without tags run: Novi never writes a value into a statement's text, so the pipeline refuses questions built without SQL and tags on such a source, saying why. |
| `limits` | Which of a run's limits the engine itself enforces: time, rows, bytes of the result, and bytes a statement may read. |
| `billsByRead` | Whether the engine bills by the data a statement reads; profiling is off by default for its sources. |
| `resumesListing` | Whether a listing can begin after a given table, so a sync that stopped goes on from there. Every built-in driver does; a pass of a driver that cannot lists from the start. |

- A request is `{ kind: "sql", text, params, kinds }`, or the same shape
  with the id of another of the engine's languages as its kind
  (`influxql`), or a kind of the driver's own, so engines that are not SQL
  fit the same contract with native queries only. `kinds` says what each value is (text, a whole
  number, a number, an exact number, a boolean, a day, a wall-clock time,
  an instant, a zone), as the compiler knew it, so an engine with typed
  parameters declares each from that rather than from the value.
- Options carry Novi's id for the run, the abort signal, and the limits:
  time, rows, bytes, and optionally the most the statement may read. A
  driver gives the run's id to the engine as the statement's id, label,
  or comment where the engine has one (`novi-run-<id>` in PostgreSQL's
  `application_name` and MySQL's process list; ClickHouse's query id
  begins with it, each statement's its own), so an administrator finds
  the run in the engine's own log and cancelling reaches exactly that
  statement; the handle says what the engine called it.
- A limit the engine can enforce is set as the engine's own as well, never
  tighter than Novi's: a time limit a little above the run's time left (at
  least 2 seconds, or 5%, more), so Novi's limit stops the run first and
  says why and a statement Novi lost track of does not run on; a row limit
  at the rows asked for. Novi's own measure is what cuts a result: an
  engine's limit is a backstop that fails the run with an error the driver
  recognizes, or ends the rows saying they were cut. A byte limit whose
  count the driver cannot relate to Novi's measure is not set (ClickHouse
  counts a `FixedString`'s padding that Novi does not).
- The rows end saying how (`RunEnd`): complete only when the engine said
  there are no more, else cut by rows or by bytes. `collect` marks such a
  result truncated, so it is neither cached nor downloaded as whole.
- Cancelling works before a run's columns have arrived (the promise of
  `run` rejects) as well as after (the batches end with the error), and a
  caller that stops reading early (`return()` on the batches) releases the
  connection and stops the rest of the work in the engine where it can.
- An error the engine reports after rows began to arrive ends the batches
  with that error: a result cut short never looks complete.
- What a statement read (rows and bytes, and the bytes billed where the
  engine bills by data read) is reported to `RunOptions.reportRead` where
  the engine says, however the run ends: while it runs, and as totals
  once the statement has ended, completed, cut, stopped, or failed. An
  engine that records totals only after the statement ended reports them
  then: ClickHouse from `system.query_log` when the rows did not reach
  their end, Redshift from `SYS_QUERY_HISTORY` and `SYS_QUERY_DETAIL`
  after every run, BigQuery from the job itself, whose totals the end of
  the rows waits for, up to three seconds. BigQuery counts bytes and not
  rows, and says what it bills for. The pipeline records the last report on the run's
  `query_executions` row, with whether it is the totals (`read_final`),
  and updates the row when totals arrive after it was written.
- Keys are reported as the engine keeps them. A primary key the engine
  enforces is `primaryKey`, and only it is trusted to be unique (the
  warning that a join repeats rows relies on it). A key a table declares
  without the engine enforcing it is `declaredPrimaryKey`, shown as
  declared only (Redshift's, Databricks', and BigQuery's primary keys, and their foreign
  keys, which are reported as not enforced; Snowflake's, except in
  hybrid tables, which enforce theirs). A sort key that is not unique (ClickHouse's
  primary key, Redshift's sort key) is a sort key, not a primary key. Sync stores each table's partition and
  sort columns.
- A driver names each table's **main time column** (`mainTime`): the date
  or date and time the engine partitions the table by, or else sorts it
  by, as `timeOfKeys` finds it among the keys; null where the engine keeps
  the table by no time or does not say, never a guess from a name. Sync
  reads it knowing no engine.

  | Driver | Reports |
  | --- | --- |
  | `clickhouse` | The partition key's first time (`toYYYYMM(day)`: `day`), else the sort key's, inside a function too (`toStartOfHour(at)`: `at`). A part of a key that names two times says neither. |
  | `redshift` | The sort key's first time, compound or interleaved; of an external table, the partition key's. |
  | `influxdb` | `time`, which every table has. |
  | `postgres` | The partition key's first time, of a partitioned table; no key written as an expression. |
  | `mysql`, `mariadb` | The first time among the columns the partition expression names (``to_days(`at`)``: `at`), and not a column named like a word of the expression (`year`). |
  | `databricks` | The partition key's first time. |
  | `snowflake` | The clustering key's first time, as far as the key names columns: from its first expression on, nothing is taken for a key. |
  | `trino`, `athena` | The first time a Hive table is partitioned by; none of an Iceberg or Delta table, whose partitions their catalogs do not tell so. |
  | `sqlite`, `duckdb`, synced sources | None: they keep a table by no time. |

- A row estimate is the engine's own statistic. PostgreSQL's of a
  partitioned table is its partitions' together (`reltuples`, at any
  depth), since autovacuum counts them and not it. MySQL's and MariaDB's
  is the catalog's `TABLE_ROWS`, for engines that keep a count of their
  own (InnoDB, MyISAM, Aria, RocksDB): exact for some, and for InnoDB a
  guess from a few pages, often within half of the count and far off for
  a table changed much since it was sampled, which `ANALYZE TABLE` mends.
- One shared normalizer turns driver values into result columns (below), so
  every engine's numbers, booleans, and times arrive alike.
- Connections return to the pool with their session state reset.
- Rows arrive in batches that end at a row count or at about 4 MB. A run
  says how many bytes it may still read; a value larger than that is not
  handed over (its size stands in for it, and the rows end there, cut),
  and a binary value is handed over as its length only. Bytes are counted
  one way everywhere: the value's JSON text in UTF-8.
- A reader that writes the rows into a file says so (`RunOptions.file`). A
  driver may then write rows where they arrive (`RowBatch.fileText`); a
  driver that does not know of it hands over rows, and a run that did not
  ask never gets text. The row that cuts a file is handed over as a row,
  so the reader alone says what cut it.
- A run's room bounds what a driver holds while it reads (`RunRoom`,
  [Results held](#running-a-query)): it takes the room's first grant
  together with its connection, or neither, sends its engine nothing
  before, counts every row it takes in, read ahead or
  not, and gives it back as it hands it over (`RunHandle.readAhead` says
  what it holds); beyond that it holds 64 kB at most of its own
  (`READ_SLACK`), what its client library buffers beneath it, the first
  16 kB of a message that is not a row (`MESSAGE_BYTES`), and one row its
  engine's library hands over whole before it can be measured, until it
  is measured. A run that may still read less than a
  row has the row handed over as missing values with its size, and the
  rows end cut. The conformance suite holds every driver to it with a
  room that records what it is asked, told, and given: rows of one size
  and of many, a row larger than a batch, and a row larger than the room.
  PostgreSQL's and Redshift's drivers watch the protocol's messages as
  they arrive (`row-gate.ts`): a row is counted by its header before the
  client reads it, waits at the server while its room is asked for, and
  one too large for the run is passed on as missing values, its bytes
  dropped unheld, so the connection stays usable. A read is asked for by
  its number of rows, before their size is known: where they come to more
  than two batches, or than the run may still take in, those that passed
  are handed over first, and the next waits at the server until the
  reader asks. A row is kept out only where it is too large by itself.
  MySQL's and MariaDB's
  watch packets the same way (`packet-gate.ts`), and count a row exactly
  once their library has parsed it. ClickHouse's and InfluxDB's read the response's lines
  on only with room for another piece (`Lines`). Trino's, Athena's, Databricks', and BigQuery's
  read the rows of a JSON document a row at a time in the same way (`JsonRows`), and refuse a
  document that has its rows twice, not as a list, or not a comma apart; what lies
  under the same keys inside of a list is not taken for them. Databricks' documents come
  one part of a result after another. A page of Trino's or Athena's that describes the
  result's columns otherwise than the first did, in any part, is refused, and so are rows
  of Trino's that come before their page has described them. Snowflake's driver keeps to one
  JSON answer in a reader of its own, each held to the statement it names,
  its code, and the rows it announced (`drivers/snowflake/result.ts`).
  Snowflake writes those after the rows, so its driver holds a partition's
  rows, counted in the room, until the partition was read to its end,
  whatever cut them short, and only then gives on the first
  (`drivers/snowflake/rows.ts`). SQL Server's library hands
  over a row whole, so the driver has the server cut long values at what
  the run may read (`SET TEXTSIZE`), watches the bytes that arrive for
  one row, and stops the statement where they pass the run's limit; it
  stops reading while a batch is full, and stops the statement after the
  rows it was asked for. What it reads for itself (a description, the
  catalog) is held to a size too.
  SQLite and DuckDB read in their
  [engine hosts](#engine-hosts), outside the server's memory: with each
  batch it asks for, the server says what room the run has left, the host
  hands over the rows that fit and keeps the rest, and the server counts
  each row as it arrives. A row the room has no place for stays in the
  host while its run asks for the row's room. (DuckDB's engine reads
  a text's length from DuckDB's own vector before it makes a string of
  it; lists and structs are converted first.)
- A stopped run ends at once for its caller, and keeps its places until
  the engine confirms its statement ended or a bound passes: the driver
  hands each stop it sends to `RunOptions.lingering`, which settles with
  a `StopOutcome` saying which. The request to stop goes on a connection
  of its own, apart from those statements hold, of a fixed number.
  PostgreSQL and Redshift send the protocol's cancel request and wait for
  the statement to fail as cancelled: PostgreSQL for 1.5 seconds, Redshift
  until 5 seconds past the statement's own time limit, and the connection
  is cut then. The server closes the connection a cancel came on once it
  has dealt with it. Where that ends in any other way the cancel may still
  arrive, and the run's connection is closed rather than used again, so it
  cannot stop the next run's statement. ClickHouse sends `KILL QUERY … SYNC`,
  which answers once the statement has ended. MySQL and MariaDB send
  `KILL QUERY` and read the process list until the thread runs no
  statement or is gone, reading and dropping what the statement still
  sends meanwhile, and destroy the run's connection after: a server cut
  off while it writes a row nobody reads can fail itself (MariaDB 10.6
  ends with signal 11). Where the connection ends by itself under a
  statement, the run fails at once, and the process list is read before
  anything is killed: a thread seen to run that statement is stopped the
  same way, and one whose number another statement may have by then is left
  alone. DuckDB interrupts the query in its own process.
  InfluxDB closes the run's request, which it notices and stops the
  statement on, but cannot say that it did. Trino is sent a `DELETE` of
  the statement's next page, and asked for its pages until one says the
  statement ended. Its answer to the `DELETE` is its word too where that is
  204 for a page of an executing statement, which it has failed by then; not
  for a queued one, which it cancels only once it has created it, and never
  where it does not know the page (404, 410). Athena is asked to stop the
  query, which it answers with an empty 200 that says no more than that, then
  how the query is doing until it says that it ended; a query whose
  start is still on its way is first waited for, since Athena may have
  started it.
  Databricks is sent a cancel
  request and asked for the statement's state until that is one the API
  documents as an end; a statement it does not know, a state nobody
  documented, or an answer that says two things confirms nothing. A
  statement stopped while its start is on its way is stopped once that is
  answered, since the answer names it; one whose answer never came, or is
  neither that nor the API's own refusal, is looked for by its label in the
  query history, where the credentials may read it. Every request that starts, stops, or
  refuses is bounded to the last byte of its answer, and closed as the
  bound of the stop passes.
  Snowflake is asked to cancel
  the statement by its handle, and, where it does not say that it did, how
  the statement stands: it refuses to cancel one that has ended. Only an
  answer of its API, whole, that names this statement as cancelled, failed,
  or done confirms the stop; "not found", "still running", or an answer of
  a proxy's does not. That a request may be sent again is another question:
  a statement not yet accepted is, and never once it was stopped.
  BigQuery is sent `jobs.cancel`
  with the name Novi gave the job, and asked for the job until it says it is
  done. Stopped before the job is known to be there, the run waits five
  seconds for the answer to its start, and then stops the job by its name
  all the same, again and again until the job's own limit where BigQuery
  knows of none.
  SQL Server is sent TDS's
  attention signal on the statement's own connection, the one stop that
  protocol has, and answers it once the statement has ended; the driver
  reads and drops what still arrives meanwhile, and cuts the connection
  after 15 seconds without an answer.
  A stop not confirmed within 5 seconds (10 for Trino and Athena), or whose connection was cut,
  keeps the places until the engine's own time limit for the statement
  has passed; where the engine has none (InfluxDB, Athena, SQL Server), or takes none with a
  statement (Databricks), until the run's own
  time limit with its margin has passed (`RunControl.engineLimit`), the
  longest Novi would have let the statement run. Where servers share a
  source's limit, the place stays this server's part meanwhile, and a run
  on another server waits for it; that wait is the run's own, counted
  against its time for a turn as any wait for a place. The pipeline counts
  stops (`Pipeline.stops`) and logs each that was not confirmed.
- SQLite and DuckDB run in [engine hosts](#engine-hosts). The server
  can stop either, including during a single native step.
- DuckDB uses no disk when a query outgrows its memory limit, unless its
  form turns that on. Each host then has its own folder under the
  source's work folder and its own cap on temporary space. Opening or
  closing an instance empties only its folder.
- Limits: a pool size per source and server (the form's own setting),
  and the run gate's: a person's runs on a server, and a source's
  statements at once, all servers together, by class of work
  ([Running a query](#running-a-query)).
- A source's pool is replaced when its connection settings change. Runs in
  flight finish on the pool they started on, which closes once they end,
  and at the latest after the longest a run may take; deleting a source
  ends its runs at once. A connection test, connecting included, has 30
  seconds, and its answer never waits for the connection to close.

The contract's rules are written in full beside its types
(`packages/connectors/src/types.ts`), and the conformance suite holds every
driver to them. [Adding a data source engine](extending.md#adding-a-data-source-engine)
says how to add one.

| Driver | Covers | Status |
| --- | --- | --- |
| `postgres` | PostgreSQL and wire-compatible engines | First release |
| `sqlite` | SQLite files | First release |
| `duckdb` | DuckDB files; CSV, Parquet, and JSON files through it | First release |
| `mysql` | MySQL 8.0.28 and later | First release, tested against MySQL 8.0.28 and 8.4 servers |
| `mariadb` | MariaDB 10.6 and later | First release, tested against a MariaDB 10.6 server |
| `clickhouse` | ClickHouse 24.3 and later, over HTTP or HTTPS | First release |
| `redshift` | Amazon Redshift, provisioned and serverless, over its PostgreSQL protocol | First release, experimental until tested against a cluster |
| `databricks` | Databricks SQL warehouses over Unity Catalog, through the SQL Statement Execution API | Written, not yet run against the service |
| `influxdb` | InfluxDB 3 Core and Enterprise over HTTP, with SQL, and InfluxQL for hand-written questions | First release, tested against InfluxDB 3 Core 3.12 |
| | InfluxDB 1 and 2 with InfluxQL; InfluxDB Cloud (Arrow Flight) | Planned |
| `trino` | Trino 418 and later, one catalog a data source, over its HTTP client protocol | Written, not yet run against a Trino server |
| `athena` | Amazon Athena with engine version 3, one data catalog a data source (AWS Glue's, with its Iceberg tables, a bucket of S3 Tables, or one registered in Athena), over its API with an access key | Written, not yet run against Athena |
| `snowflake` | Snowflake, over its SQL API with key-pair sign-in | Written, not yet run against the service |
| `sqlserver` | SQL Server 2017 and later, Azure SQL Database, and Azure SQL Managed Instance, over TDS (`tedious`, on a socket Novi opens and checks) | Tested on SQL Server on Linux; Azure's two and Windows not yet |
| `bigquery` | Google BigQuery over its REST API, with a service account's key | Written, not yet run against the service |

#### Engine hosts

A driver registered with `hostedDriver` opens a proxy for each pool.
The host is a Node child process started on demand. It loads the binding
and the driver's own module. It receives the source's form values, time
zone, session requirements and language syntax over a private pipe.
It asks the server to check each file or address and to supply the work
folder. The server passes no environment, startup flags, or standard
streams of its own. These are trusted drivers running as the same OS
user as the server. Process isolation contains native faults and does
not sandbox third-party code.

A run opens a cursor and returns columns. Each pull asks for one batch
or the reason the rows ended. Listings work one page at a time too.
A run takes its host together with its first room, or neither, and
nothing of it reaches a host before (`RunControl.leased`). A host that
its runs share works on as many at once as its engine has connections
(`atOnce`): more wait at the server for one to end, holding no room, so
nothing sent to a host waits there for another run. Each pull
says what room the run has left: the host hands over the rows of its
batch that fit and keeps the rest, and where the first does not fit it
hands over none and says what that row needs, which the run asks for
before it pulls again. The host gives up each batch as it hands it
over, including the first rows used to describe columns. The server
counts a batch as it arrives, by what its driver counted. The rows of a
run for a file (`RunOptions.file`) the host writes itself, by the function
the server writes rows with (`file-text.ts`), a part at each pull: 512 K
characters and what its last row adds. The rest of the batch waits as
rows, since its text can be many times its values (a line of JSON has
every column's name), and other statements of the host have their turns
between parts. Such a run's values cross the pipe only from the row that
cuts the file, and for a batch the run's room has no place for.
Advanced serialization preserves bigint and binary lengths. Each side
can ask the other a question while a call is pending. The server keeps
the signal and clock, and counts the stop until it is confirmed.

- SQLite has one process per open pool member. A cancellation or time
  limit kills just that member. Its exit confirms the stop.
  With one processor or less (`oneProcessor`: the machine's, or the share
  its container is held to by control groups version 2) a member's process
  starts once no other of the pool is starting (`inTurn`), so that the
  first card of a dashboard does not wait for two starts. A run cancelled
  as it waits leaves at once. One whose turn comes as a start has failed is
  refused, as any run is while the source's starts back off (below).
- DuckDB ordinarily shares one instance and process across a pool's
  connections. A stop interrupts just that connection. If its driver fails
  to confirm within two seconds the server kills the host. Other
  cursors there fail with instructions to run the question again.
  A synced copy uses this same driver with just its own file.
  A chunk of rows is freed as its last row is made into a batch, or as
  the reader leaves (`clearChunk`): the library frees it only as V8
  collects a small object, which can be many answers later. DuckDB's
  builds for Linux with glibc, as in the image, have an allocator of
  their own (jemalloc), which gives what is freed back to the system soon
  after, from a thread of its own (`allocator_background_threads`), also
  in a host at rest. Its builds for musl and for macOS use the system's,
  where the setting does nothing. The writer of an uploaded file frees each chunk
  once it is appended. It and a combining step exit with their work,
  and leave the allocator as it is.
- Each sync pass owns a separate writer. Novi supplies its SQL, but
  values from the service can still exhaust memory or fail in the
  binding. The writer receives copy paths, table declarations, batches
  and progress marks. Service access stays in the server. A failed
  pass never publishes. A later pass resumes at a committed batch.
- A temporary SQLite host builds the sample database. The server
  publishes the file only after the host has finished and exited. The
  host has 30 seconds to load, as every host has, and then five minutes
  to write, so that a server given a twentieth of a processor gets its
  sample; one that takes longer is ended as hanging.
- **The sample is made ahead with the image** (`sample/ahead.ts`), since
  writing it is most of what a first start computes. The file (25 MB, 6.5 MB
  compressed) is of a shop that opened three years before the build, and
  goes on for 183 days after it. A first start copies it and takes off the
  days that have not come (`endAt`), so each day has its own weekday and
  season, and the rows are those the shop would be given if it were made
  that day: a day's rows depend on the days before it alone. The copy stays
  as large as the file. Later than those days, on a clock before the build,
  and from the source, where nothing is made ahead, the sample is written
  whole, of a shop that opened three years before.
- Combining opens a private process for the step's in-memory database.
  Each input is loaded before the next. Closing drops the process and
  its entire database.
- Exit fails all outstanding calls and releases the pool member.
  A process exit or an outside interruption is a failure of the engine
  itself (`EngineFailure`). Neither justifies a column check or says
  anything about the columns of a saved SQL question. Reviewing a
  public address then fails with the engine error. It cannot conclude
  that any approved output was lost. The private engine pipe and
  sealed claim carry the failure's kind so that waiters on another
  server reach the same decision. The execution keeps no result.
  Cursors never continue in a replacement. Only another request starts
  one. Cancelling the last caller during startup retires that start at
  once. The next caller waits for the process to exit before reusing
  its folder. Closing a pool also ends waits for a first memory grant.
  Repeated startup failures of one data source back off from 250 ms
  to five seconds, and delay no other data source's start.
  A writer backs off by data source across sync passes, a sample
  database by destination file, a combining step by the question's
  execution key, and a version check on its own. Each reports an
  unexpected exit to its caller for the operator's log.
  An unused pool member closes after 30 seconds, or earlier for room
  (`IdleHosts`): before a host starts, a server whose container, or
  machine where nothing limits it, has less memory left than those
  starting may need ends its idle hosts of any data source, the longest
  idle first, each gone before the next is chosen. A host leaves the idle
  ones in the step that gives it work, and work that reaches one already
  chosen waits for its exit and starts another. If the server dies,
  the host exits on disconnect. A separate thread watches the parent
  and resident memory even when a native call blocks the event loop.
  See [running Novi](running.md#engine-hosts) for capacity planning.
- On Linux each host makes itself the system's first choice when memory
  runs out (`oom_score_adj`), before it loads its engine. The server
  stays: the work in that host fails like any other lost with its engine,
  a sync or an upload is recorded as failed, and the next request starts
  another host.
- A data source's host that ends without a run or its pool ending it,
  or that the server ends for not answering, is told to the server
  (`ConnectContext.engineEnded`). The server logs the source, how
  the process ended, the counts of calls waiting and people running,
  and whether the host ran apart. On Linux it says too where the system
  ended the process because no memory was left (`cause: "memory"`, by the
  system's own count of such ends). A stop that kills an exclusive
  member is an ordinary end and is not written.

**Running apart.** When a shared engine ends unexpectedly, every
person with a statement in that process runs apart on that source
on that server for ten minutes from the exit. This includes a person
alone. An unexpected exit in a host apart starts the ten minutes
again. Each server keeps its record in memory until it restarts.
No attempt is made to identify which statement caused the exit.

- The server keeps the person with the execution starter's pool
  lease, through any outstanding stop. A reader returning early,
  even on an oversize value or a row or byte limit, registers the
  same stop as an interrupt before the reader can release the run.
  The registration, lease, personal and source places and pin to the
  host last through its reply or exit. The run id covers a column
  check, the statement and a retry. Downloads, value lists, windows,
  reports, SQL observations for a public link, background refreshes
  and inputs of combined questions use the same rule. Agents and
  sessions count as their person. A public link's visitors count
  as that link, separately from its publisher and
  other links. Every account and link running in the process at exit
  is set apart. Two links asking the same thing with the same cache
  lifetime can share one execution. A run joining it shares the
  starter's failure but puts no statement in the host.
- The driver reports the run ids still in the process, including
  cursors between pulls, before releasing its turns. The connection
  manager maps these to people and gives each an opaque key. The
  driver asks for the key at admission and checks it after opening,
  so a run queued before the exit also runs apart. Neither people nor
  keys go to a child.
- One starter can be in at most one process of a shared engine on
  this source and server at once. An opaque token follows overlapping
  leases. The group counts reservations from before opening until the
  last cursor and any outstanding stop have ended. A statement for
  another generation (a settings change or a published copy) waits for
  the last such reservation. So does a return to sharing when ten
  minutes expire with a private cursor still open. A wait takes the
  starter's own time and personal place, and uses neither extra host.
  The driver rechecks the key before sending work.
- Setting someone apart never stops work in another process. At most
  once in ten minutes per source and server between restarts, a
  starter can cost others their statements in one shared process.
  Only work already there can fail with it, including the answers
  of runs joined to that work.
  Signed-in readers see “This data source’s engine was restarted. Run
  the question again.” with advice if it persists, or that the server ran
  out of memory where the system ended it for that. Visitors see only
  “This question cannot be shown.”
- A process with an unanswered stop accepts no more statements.
  This includes a cursor closed early, a cancellation and a time limit.
  Admission checks again after taking room, immediately before dispatch.
  The watchdog allows two seconds per stop before killing the process.
  Waiting for confirmation or exit spends the remaining turn allowance,
  with both the driver's and execution's clocks paused. Other waits
  for this engine use the run's own time.
- A `HostGroup` belongs to one source on this server across changes
  of settings and published copies. It admits a run to the ordinary
  host or to a host for its key alone. Each generation of settings
  or of a copy has its own pool and its own `atOnce`, shared by the
  hosts of that pool. While one generation drains, different people
  can use both pools' turns. The source's statement limit spans all
  generations. The group has at most two extra hosts in all, with
  at most one for a key. A run on another pool waits for that
  key's member to be idle. An idle member can change pools or keys
  once its process has exited.
- A run waiting for a host keeps its place in
  the host queue and counts against its person's limit. It gives back
  its source place, pool turn and any offer of room, so ordinary work
  can use all three. The group checks the key and the pool again when
  the source queue admits the run. A wait for a first grant gives
  back the source place, pool turn and host. A failed binding releases
  its unused grant before any diagnostic column check. A run keeps
  its original arrival order in its class at the source and in the
  host group, including when it returns after waiting for room. The
  oldest run that can take the free place goes first. Returning to
  the source queue and waiting for room spend the same remaining
  time for a turn. There is no bound in releases on how long a
  reader can be passed over if the place, pool turn, host and room
  never line up. Its time limits still apply. See
  [running Novi](running.md#engine-hosts) for what to adjust.

#### Files and access

**Reading only.** Novi never needs to write to a data source, and says so
in three layers: documentation asks for credentials that can only read;
each statement runs in a read-only transaction that is rolled back where
the engine has one (which also undoes session changes), or in the engine's
own read-only mode where it has no transactions (ClickHouse's
`readonly = 2`, which refuses writes and schema changes whatever the
account may do; InfluxDB's query API, which plans reads only); and only one statement is accepted per run, through the
engine's prepared statement protocol or its single-statement requests. A
driver's `capabilities` say which of these it enforces. The admin
screen warns where only the credentials keep a run from writing; showing
the rest there is planned. Snowflake's SQL API has no read-only mode:
the role it signs in with is the only lock behind the check of each
statement, and it does not cover what the user's earlier statements gave,
so data sources that may read different things sign in as different users
([Snowflake](running.md#snowflake)).

**Files.** SQLite and DuckDB sources may only open files in the `files`
folder of the data directory and under directories the operator lists
(`NOVI_FILE_ROOTS`), resolved through symlinks, and never the rest of
Novi's own data directory. The folders of synced copies and uploads, and
of the copies syncs are writing, are never opened, even where a listed
directory names one or a folder inside it: a copy is read through its
source, whose access rules hold there. A folder kept back is that folder
by whatever path it is reached, a second mount of it or of a part of it
included (device and number are compared, `folders.ts`), and a file whose
folders cannot be read is not opened. SQLite is opened read-only with
extensions off. DuckDB is opened read-only with external access disabled
except for the source's own data files, extension installation and
loading off, its home and secret directories set to a path that names
nothing (`/nonexistent`), secrets never stored in a file, and its
configuration locked; only `SELECT` statements run.

**What SQL on a DuckDB source can still read.** DuckDB has no switch to
turn off a function, and checking the statement's plan does not catch
what it folds to a constant (`current_setting`), so someone with native
SQL on a DuckDB source or a synced source's copy can read, besides its
data:

| What | Through |
| --- | --- |
| The full path of the source's database and data files, and of their `.wal` files | `duckdb_databases()`, `duckdb_settings()` (`allowed_paths`), `current_setting` |
| The folder a source spills to, where the operator turned spilling on | `duckdb_settings()` (`temp_directory`) |
| The platform, DuckDB's version, the memory limit, the thread count, and the database's size and storage blocks | `pragma_platform()`, `version()`, `pragma_database_size()`, `pragma_metadata_info()`, `duckdb_settings()` |
| The functions, keywords, and types DuckDB has | `duckdb_functions()`, `sql_auto_complete()`, and the like |
| The source's own file, as bytes, blocks no table uses any more among them | `read_blob()` and `read_text()` of the path `duckdb_databases()` shows |
| The databases open, and their files | `pragma_database_list` |
| The memory DuckDB holds, by what holds it | `duckdb_memory()` |
| DuckDB's user agent: its version, platform, and API | `pragma_user_agent()` |

None of it is a secret, another file's contents, or another source's
data: `query()` and `query_table()` run text made at run time, but within
the same source and the same limits. A synced source's copy holds no
bytes of a row deleted at the service once the next sync publishes, where
every table of that sync is read whole (its working copy begins empty);
one that pulls changes builds on the copy before, so a deleted row is
gone from every table at the next sync and from the file's bytes by the
one after. A synced source's copy is a file named
by a random token (`copy-<token>.duckdb`) in a folder named by the data
source's id under the sync folder (`NOVI_SYNC_DIR`), so its path says
where the operator keeps the sync folder and nothing more. Native SQL is
for people who may read the whole source; the operator chooses the sync
folder's path knowing that it shows.

**Hosts.** Connections, tests, sync, and provider discovery refuse
link-local and cloud metadata addresses, checked on the resolved
address. An operator may list the hosts and networks sources may use
(`NOVI_ALLOWED_HOSTS`). How an entry names a host, a domain, or a
network is read in one place, `packages/connectors/src/host-rules.ts`,
for that list and for a data source's own setting of hosts (SQL
Server's). Requests over HTTP (a sign-in provider's, a synced source's
service's, those to the storage a data source's service leaves its
results in, that for the document an app that connects by signing in is
identified by) go through one module, `packages/connectors/src/outbound.ts`,
which states each caller's rules in one table: what it reaches by
default, what the operator adds, where plain `http` may go, and whether
answers are decompressed and waits honoured. A client of another
protocol (an email relay's, a directory's) is given a socket the same
module opened to the address it checked (`outboundSocket`). Each reaches
this machine only by `localhost` or a loopback address as written, never
by a name that resolves to one
([running.md](running.md#who-may-reach-what)).

**Sample data.** A new installation starts with one data source, "Sample
data": a SQLite database of a made-up online shop, written to the data
directory's `files` folder, so the first person in has something to
explore. It is offered once; deleting it does not bring it back.

### Sync

After a source is added, and on a schedule, Novi:

1. **Introspects** it and upserts tables and fields, with each table's
   partition and sort columns, its main time column, and which keys the
   engine enforces. New fields get a
   humanized display name and an inferred semantic type. Tables and fields
   that disappear are marked inactive; one that returns under the same name
   is the same table, with its metadata and grants.
   - There is no limit on how many tables a source has. A sync (a round)
     reads in passes of at most 10 minutes, page by page, each page in a
     transaction of its own; when a pass runs out of time, the next one
     starts within a minute and goes on where it stopped: its listing
     begins after the last table the round listed, so a pass costs what it
     reads, not what came before. Each table records the round that last
     read it.
   - A round ends **unfinished** when a pass makes no progress (its
     listing neither ended nor gave a table the round had not read, as
     when it fails at the same place each time), when it began more
     than 24 hours ago, or when it left out names Novi's database cannot
     hold (below). What it read stands; the next sync reads every
     table from the start, so a round that ends `ok` has read every table
     once since it began, but those it says it could not. The administrator
     sees "Sync did not finish" and why.
   - A table the engine names and cannot give the columns of (an open table
     format's missing metadata file, say) is listed as not read, with why
     (`IntrospectedTable.unread`). Everything Novi has of it stays as it
     was, an administrator's edits included, however many syncs in a row
     cannot read it; one Novi never had is not added. The sync goes on and
     ends `ok`; an administrator sees on the data source's page how many
     tables could not be read, the first ten by name and why, and in the
     data model each of them marked "Not read". Only a listing that does
     not name the table marks it inactive, and one that is inactive comes
     back only when it is read. A sync that finds tables and can read none
     of them is `failed`: that is the source's fault, not its tables'.
   - What a source names and says is kept in a sync's state without the
     source's saved secrets, and bounded (`wordsOf`), since a service may
     echo a key as a table's name. Trino's and Athena's drivers send a key or
     token as it was saved, and refuse one with blanks around it, so that what
     comes back is what is looked for; a Trino catalog that repeats the
     password as its header has it (base64) is not read. Snowflake's and
     BigQuery's keys are several values, any of which may come back, so their
     drivers refuse an answer that holds one.
   - Drivers list each schema's tables together, so once a listing moves
     past a schema, that schema was read in full. Only tables missing from
     a schema read in full are marked inactive; when the listing ends, so
     are tables of schemas no longer there or no longer chosen.
   - A pass that stops early (its time ran out, it was stopped, or the
     database failed after some tables were read) leaves the source
     `incomplete`, saying what it has read and why it stopped; what it has
     not read stays as it was. One that could not read anything is
     `failed`.
   - A table or column whose name
     [Novi's database cannot hold](#text-the-database-can-hold) is left
     out: a name is how it is found again, and it is never kept under
     another. The sync then ends **unfinished**, and the administrator
     reads how many schemas, tables, and columns were left out and why. A
     sync that leaves names out goes on to its end and is not tried again
     before its time.
     - What a name was left out of was not read in full, so nothing in it
       is marked inactive: a table's fields, a schema's tables, or, for a
       schema's own name, the tables of schemas the listing did not name.
     - Keys name only columns that are there. A sort or partition key ends
       before the first column left out. A primary key with one left out is
       none, since part of a key does not tell one row from another. A
       foreign key goes with either of its ends.
     - A comment, or the words a type is described in, is left out alone:
       the column stays, of the kind the driver read, and what was kept of
       it before stands.
   - An administrator may limit a source to chosen schemas (`schemas`, for
     engines whose tables live in schemas), by name in the connection
     form's Advanced options. Where a source's tables are counted, a
     limited source says so.
   - A sync reads one database, once. Changing a source's connection or
     its schemas ends the sync under way: a pass that was reading records
     nothing more, the source waits for a sync, and the next one reads
     every table through the connection as it now is. A pass still running
     after its sync finished records nothing either, nor does one whose job
     was given to another run: each transaction that writes asks first,
     holding the job's row, whether it is still the run's.
   - A listing reads no rows. Where a column's type is told only by its
     values (`typeAssumed`: a SQLite column declared `STRING`), the sync
     reads them before it records the table, with a statement the dialect
     declares (`Dialect.readKinds`) that gives kinds and no values. It is a
     run through the [pipeline](#running-a-query) like a profile's sample:
     the system's, as maintenance, over the first 10,000 rows, at most 30
     seconds a table, within the pass's time. Where a statement fails, each
     column is read by itself. A column that could not be read keeps the
     type it had, or its declaration's, and the sync says of which tables.
     A row policy does not change a column's type: it is the table's.
   - The admin screens follow a sync through every pass the server will
     continue, saying how many tables and schemas it has read, until it
     ends; one that stopped and will not go on says why and what to do.
   - A server takes a sync's job, says so on the source, says there how the
     pass went, and ends the job or puts it back for another attempt: four
     writes, one after another. So a source alone does not say whether its
     sync goes on: administrators also get its job until it has ended
     (`sync.job`, read before the source), and the screens ask until then.
2. **Profiles** fields from a sample: distinct count, share missing,
   smallest and largest. That decides whether a filter offers a list or a
   search, fits [bins and units of time](#structured-queries) nothing
   else fits, and marks low-cardinality text as a category. Profiling is a `profile` job queued after each sync, unless
   the source turns it off (`profiling`, on by default; engines that bill
   by data read default it to off). Its samples are runs through the
   [pipeline](#running-a-query) as the system, as maintenance: one
   statement at a time, within what the source's limit does not keep for
   people's questions, and never on a source limited to one statement
   ([Running a query](#running-a-query)): some 10,000 rows of each table
   ([Some rows](#structured-queries): in the order the engine reads the
   table in for nothing, or none, so the engine stops there), at most 200
   fields, 30 seconds per query. The sample is the rows the engine reads
   first, not rows drawn at random: a table kept in an order (by time,
   say) is profiled by its first rows in that order.
   - A profile says how many rows its sample read and whether that was the
     whole table (`complete`). Only a complete profile describes the
     table; otherwise its counts and range are a hint. A complete profile
     of a field with at most 200 distinct values also keeps them all
     (`values`), sorted.
   - Smallest and largest are exact or left out: a number a double cannot
     hold is not rounded. A profile stands until the next sync, so its
     sample is read past the cache; it is stamped with when that was.
   - A sync that gives a field another type drops its profile, in the
     transaction that changes the type, and a change to the source's
     connection drops all of them: they tell of the database it named
     before. What a profile read of a table is
     kept only while no sync has begun or ended since it read the table's
     fields; else the next pass reads that table again.
   - Each pass profiles at most 200 tables within 10 minutes, the least
     recently profiled first, so the next pass continues where one
     stopped. A table that fails or runs out of time is skipped.
   - Someone whose rows of a table are limited by a row policy is given
     nothing learnt from all its rows: no row estimate of the table and no
     profile of its fields (decided by the access module, `seesAllRows`,
     for a table's metadata, the app's routes and the agents' tools alike,
     and for an answer that is the table whole; units of time and bins
     are fitted for them without a profile). A foreign
     key to a table the person may not see is left out, by the metadata
     API and in what the query library resolves their queries against, so
     no problem a query reports tells such a key from a column that is
     none.

Admins can edit display names, descriptions, semantic types, visibility,
displays, how a column stores times, foreign keys, and a table's main
time column: any of its fields that hold dates or times, or none. A working key the
database declares is read-only. An unusable one can be cleared or redirected.
A key can be saved only to an active column in the source that passes
`keyMatch` with the referencing field. When asked for `checkKeys`, the table
list checks both ends of each link in that part. A broken link to a table
outside the reader's access contributes only to a count. An administrator
can see stored references even to tables that are gone. A target named by
a failed lookup still counts among the reads checked for access.
When a target table or column disappears, only administrators can see
the saved reference. Other readers get the same request to have an
administrator check the data model as for a hidden target. A table read
by id carries its own link issues, independent of any list. The agents' `describe_table`
marks each visible link with `usable`.

A table's or a field's PATCH includes `expected`, the identity, editable
values and edit marks the administrator saw (and a field's stored type).
Under the source lock the server compares that snapshot with the current
table or field. Object member order is immaterial, including in nested
display settings. Array order, types and text must match. A difference
returns a 409 with the current values in `details.current`.
The draft keeps its snapshot through a background read. A successful save
advances other edits in the same queue only when based on that same
snapshot. Undo uses the table or field returned by the save.

A sync never overwrites an edit: every change to a source's tables
and fields (a sync's page, an edit, putting a property back) holds the
source's row first and reads what it changes after, so a page and an edit
wait for each other and an edit committed at any moment is kept. The lock
is `FOR NO KEY UPDATE`, so a run recording an execution on the source does
not wait for a page. Sync also records what it read
from the database (comments, how times are stored, declared keys, main
time columns), so an edit can be put back to what sync found, one property
at a time; sync then keeps that property current again. Administrators see
which properties are edits. An administrator's main time column outlasts a
sync that reports another, and so does having none; a table synced before
Novi kept it has none until its next sync. The data model offers "From the
database" beside the columns and "None", so choosing the column sync found,
or none where it found none, is a choice that later syncs leave alone.

Field visibility tidies what people see. It does not protect data: anyone
who may query a table may read all of its fields. To keep columns from a
group, give Novi a view without them.

**Reading metadata.** A screen reads the tables it lists and the fields of
the tables it shows, never a source's whole catalog:

| Route | Gives |
| --- | --- |
| `GET /api/v1/datasources/:id/table-list` | The tables a person may see, without fields, a part at a time by schema and name, with a search (`q`). SQL lookups can narrow by `schema` and `name` before paging, with `ignoreCase=true` for ASCII case-insensitive names. With `buildable=true`, only those shown in the data model that the person may build a question on, left out in the list's own statement, so a picker's part is never emptied after it is read. Otherwise a table hidden in the data model is listed, marked `visible: false`. |
| `GET /api/v1/search/tables` | The tables of any data source whose name or display name holds the words (`q`), a part at a time, each with its source's name: those a person may start a question on, decided for every source in one statement as `buildable` is for one. The name that is the words comes first, then names that start with them. |
| `GET /api/v1/question-data` | Whether there is anything a new question could start from (`any`), which is when a page offers one: a table (`table-list`, `buildable`) or a saved question (`datasources/:id/questions`) that the person would be given on some data source, each list read to the first thing in it, or a source of theirs whose first sync has not ended (`content/building.ts`). While that is not known, or cannot be read, pages offer it. |
| `POST /api/v1/datasources/:id/tables/fields` | Up to 100 tables with their fields, by id or by schema and name as questions name them: those active that the person may see, hidden in the data model or not (a saved question may read one). One that is not there and one they may not see are left out alike. |
| `GET /api/v1/tables/:id` | One table with its fields. |
| `GET /api/v1/permissions/data/:id/schemas` | A source's schemas, by name, a part at a time with a search, each with how many tables it holds: for administrators, to add an exception on one. |

A table read with its fields carries an opaque `accessKey`. The access
module signs the person, table, effective level, union of row policies,
only the attributes those policies use, and the active fields and their
visibility with the installation's key. Unrelated grants and changes to
other people leave it alone. A list without fields carries only the
level and whether rows are limited.

The page reads each list with `useListParts`, or several together with
`useListsParts`. A part belongs to its route, source, search and cursor.
The next part is read when the person scrolls to its boundary or asks
for more. A list that fills its view waits there, even if the boundary
stays visible. An empty part with a cursor reads on immediately. A
failed part waits for Retry, which asks only for that cursor and keeps
focus in the list. Pickers and Browse keep the row under the pointer
or keyboard at the same height in its scrollport, measuring after the
browser has anchored the page. That correction never asks for more. Searches use the route's
200-character limit. SQL completion reads the statement with the template
lexer. A dot in a table position scopes the search to that schema.
In a field position the qualifier can be an alias or a table name.
The engine declares whether names are exact, bare names fold to lower
case, or all names ignore ASCII case, including quoted ones. A partial search cannot establish that an unqualified
name is unique.

A list's search, and the search over everything, ask for the words typed
by one rule (`useTyping`, `apps/web/src/api/typing.ts`):

| What is typed | Asked |
| --- | --- |
| A letter after typing rested, when what was asked then is answered; a word pasted then | At once |
| A first letter; a letter that follows another within the pause; any while an answer is on its way, or after a failure | Once typing rests: 200 ms in a list, 150 ms in the search over everything |

A list is answered with its first part. So someone who types slower than the pause has each answer as soon as the
server gives it, and a server that is slow to answer is asked no more
often than typing rests. The first letter typed takes away what answered
the words before and ends their request; a list whose answer for the new
words is kept shows it meanwhile. Rows, counts, that nothing was found,
and failures are shown as they come. A screen reader is told them apart
from that (`Told`, `apps/web/src/ui/Told.tsx`), once the words have stood
unchanged for 200 ms, so what lasted less is not told. A failure that
takes a page's place (`ErrorState`) is told at once. What runs on a data source for
the words typed (a filter's values) always waits for the pause.

The server reads no further for a search nobody waits for: the routes of
the searches, and of the lists people search, look before each statement
whether the request was given up (`whileWaited`, `db/waited.ts`). So on a
server that is slow to answer, the words typed last do not wait behind
those before them.

A choice keeps its identity apart from its wording. Groups are keyed by
purpose and source. A table label includes enough of its qualified name
to distinguish even a display name that looks qualified. The closed
picker keeps that distinction until the person confirms the choice.

The table cache holds a table by source, schema and name and shares that
entry with reads by id. A save stops older reads before updating both
keys and the listed summaries. It reads pending parts again, and searches
after a rename, since a table can enter a search as well as leave it.

A field read that omits a table withdraws it under both keys. A refusal
on a list, a saved question or a run also ends the affected offers,
including recent choices and SQL searches. A run can name several inputs
without saying which one was refused, so the page rechecks the sources
it reads. Active lists read again, and an inactive list must read before
it can offer a choice. A transient failure does not revoke access.

The editor and dashboard plan each question’s metadata independently.
They share reads of saved inputs by id and use the revision of each
answer for its name and columns. A failed input holds up only its
dependants. Retry asks only for failed reads.

### Synced sources

Some services hold data people want to chart but cannot answer Novi's
questions: no joins, few functions, and an allowance of requests that
every dashboard view would spend (Azure DevOps Boards, Amazon DynamoDB).
Novi copies such a service into a DuckDB file of the source's own and
asks its questions there.

- **A kind** (`packages/connectors/src/synced/types.ts`) declares its id,
  connection form, how often it may sync, what its copy depends on
  (`scope`: the account and what it reads, never the credentials), and
  connects. A connection says which tables the service has now (columns,
  types, key, relations, or `openColumns` for items of several shapes)
  and pulls each one: batches of rows, keys that are gone, keys still
  there (a sweep, for a service that does not say what it deleted), and a
  mark to continue from. Each pull says what its rows replace: the whole
  table, the rows of the keys it names, or every row from a value of one
  column on. [Adding a synced source](extending.md#adding-a-synced-source)
  walks through it.
- **An engine like any other.** A kind is registered as an engine
  (`syncedEngine` in `apps/server/src/engines.ts`): its driver is the
  DuckDB driver over the copy, its dialect DuckDB's. Questions on it go
  through the [pipeline](#running-a-query) unchanged: access rules, row
  policies, limits, the cache, downloads. Its tables have no schema.
- **Relations.** The store checks every pair of columns it will compare
  against DuckDB's key groups before changing any declared table, and
  again before finishing, since an open column can widen during a pull.
  Lookups and owner checks use the stored values, with binary text and
  finite numbers and times. An incompatible pair stops publication.
  When the service omits a related table entirely there is no comparison.
  Its labels are missing and its owners cannot cause deletions.
- **The copy.** A sync writes a working copy (`work-<claim>.duckdb`),
  never a file a question reads: only files named `work-` are ever opened
  for writing. It begins as a copy of the published file, which a pull
  of changes builds on, or empty with the same tables where every table
  will be read whole (none has a mark), so nothing of the copy before is
  in its blocks. A copy made of [uploaded files](#uploaded-files) that
  loses rows begins empty too, and takes the tables it keeps from the
  published copy one by one. When it has read every table it publishes the working copy
  under a new name (`copy-<token>.duckdb`, with its tables' declaration
  beside it) and, in one transaction, makes it the copy questions read and
  raises the source's metadata generation, so no result kept from the copy
  before is served as this one's. Pools open on the new copy at their next
  lease; runs in flight finish on the one they began on, which is kept
  until no run, download, or sync can still be reading it (`tidy-copies`,
  every five minutes).
- **A sync owns what it writes by a claim.** The job's key keeps one sync
  of a source queued or running, but a server that only stalled may wake
  and run on after its lease passed. So a sync writes a token on the
  copy's row when it begins (`synced_copies.claim`), and every write it
  makes there and to the source's sync state (progress, publishing, a
  failure, a stop, the status) is made in a transaction that holds the
  row only while the claim is still its own. What follows a publish is
  too: the job reads the copy's tables under the claim (each transaction
  of that sync holds the copy's row shared first, then the source's), and
  lets the claim go after. Its working copy is named for the claim; it
  goes on with the one before only when that sync let its claim go
  (having closed the file), and otherwise begins its own from the
  published copy, leaving the abandoned file to `tidy-copies`. Publishing
  renames the working copy and writes its declaration while the row is
  held, after checking the claim, the job's signal, and the generation,
  and only then names it in the row. A sync that lost its claim, or whose
  job was stopped, publishes nothing and reads no tables. `pnpm
  several-servers` checks it with real processes, one server suspended
  before publishing and one after.
- **Working copies on a server's own disk.** With `NOVI_SYNC_WORK_DIR`,
  for a shared folder on a network file system, a working copy is written
  in `<that folder>/<installation>/<data source>/` instead of the folder of
  copies. Publishing first copies the closed file into the folder of
  copies under its working name, flushed and closed, and then goes on as
  without the setting. The working copy names its server
  (`working.server`) and says when its last pass let it go
  (`working.leftAt`): the other servers leave the source's job alone in the
  statement that claims jobs (`maySync`, `mayTake` in `jobs/queue.ts`), so
  passes of one round stay on the server that has the file, however the
  servers' polls fall. They leave it from when the pass before ended and
  the job was queued, for at most the 15 minutes a sync job may run, and
  for no longer than a job's lease (2 minutes) from when that server was
  last seen up: a server paused past its lease in `servers` looks there
  like one that is gone, and its row goes with it, so while a server is up
  it says so on the working copies it has let go, every 10 seconds
  (`working.seenAt`, `showWorkingCopies`). All of it is judged on the
  database's clock. After that the round begins
  again from the published copy, and the log and the sync's note say so; it
  keeps the age it had, so a round servers keep taking from each other
  still ends after a day. Copying a large file over takes minutes, and a
  finished copy that was not published cannot be gone on with, so a pass
  that read the last of the service in the second half of its time leaves
  finishing to the next. Each server tidies its own folder by the rules
  below. `pnpm several-servers` (`own-disks`) suspends a server between two
  passes, and as it copies a finished file over, for less and for more than
  its job's lease, and kills one there.
- **The run that has the job decides.** A job whose lease ran out is given
  to another run, which takes the copy's claim a moment later; the run
  before notices only at its next renewal. So a sync that takes the claim,
  publishes, says how it ended, or clears an administrator's stop also asks
  in that transaction, holding the job's row, whether the job is still its
  own (`JobRun.holds`). One whose job is not lets its claim go and writes
  nothing else, and the run that has the job obeys the stop.
- **Who may write the copy's row and its files.** Every write to the row
  is made holding it and is conditional on what its writer read there:
  a sync's on its claim; an administrator's stop and start over, and
  tidying's list of superseded copies, on the row read under the hold. A
  file is removed only by tidying, deciding while it holds the row, after
  it listed the folder: a file the row names (published, working, or
  superseded within the time a run may still read it) stays; a working
  copy of the claim the row holds stays; anything else goes once it, its
  log, its declaration, and its temporary files have not changed for that
  time (a rename keeps a file's time, and DuckDB writes to the log until
  it folds it in).
- **A publish that cannot say whether it was made.** When the publishing
  transaction throws, the row decides: one that names the new copy was
  published (the COMMIT was made and its answer lost), and the sync
  finishes it as one; one that does not gets the file back under its
  working name, and the failure is recorded; one that cannot be read is
  left alone. Every state a crash or a lost answer leaves is one the next
  sync to take the claim begins from: nothing renamed, or the copy renamed
  with or without its declaration beside it, and the row naming neither
  (it begins a working copy of its own; what no row names is tidied); or
  the row naming both (published). `synced-writers.test.ts` walks each,
  on PGlite and on PostgreSQL.
- **A pass that stops its server is not handed on and on.** A server
  that dies part way through a pass (out of memory on what a service
  sends, or killed) records nothing, and the queue hands its job to the
  next server when its lease runs out on the database's clock. So taking
  the claim counts a pass begun (`synced_copies.unended_passes`), and
  recording how it ended, or letting the claim go after what follows a
  publish, counts none. A pass that finds two before it (one that died,
  and one more, which may have died for another reason) runs nothing: the
  round ends, its working copy is let go, the source's last sync says the
  sync stopped the server running it twice and that questions read the
  copy before, and no schedule reads it again until an administrator
  syncs it now or starts the copy over. For uploaded files, the count begins
  again with each change a person confirms, so one that stopped its server
  twice has failed and holds up no other.
- **A failure the next pass would meet again** (one the store marks
  `discardWorking`: a value its column cannot hold, the copy's largest
  size, a full disk, a statement of its own that DuckDB refuses) ends the
  round and is not tried again by the queue; the source waits for its
  interval or an administrator. Any other failure (the service
  unreachable or refusing) keeps the working copy and is tried again
  after 30 seconds and 2 minutes. The table of every way a pass ends, the
  source's status, and what the queue does is in `datasources/synced.ts`.
- **The folder of copies belongs to one installation**: a marker in it
  (`.novi-installation.json`, written whole and linked into place) names
  the installation (its id is in the application database's settings)
  and the folder itself (an id of its own). A server of another
  installation refuses to start on it, and tidying touches nothing in a
  folder that is not its own. A marker Novi cannot read (empty, damaged,
  of a newer release, a link to nothing, a folder, unreadable) is refused
  too, with words saying which. Each copy records the folder it was
  published in (`synced_copies.folder`), so a server that cannot find a
  copy says whether its folder is not the one the copy was made in (the
  servers do not share it) or the copy is gone from the folder they
  share.
- **Starting over.** "Start the copy over" (an administrator's, `POST
  /api/v1/datasources/:id/copy/start-over`) lets go of the copy and any
  sync under way, whatever state the copy is in (missing, damaged, written
  by another release, its working copy of another version), and queues a
  sync that reads the service from the beginning. Until it publishes,
  questions are refused with words saying the copy is being made.
- **Questions read only their copy.** The copy is opened read-only with
  external access off and the configuration locked: another source's
  file, a local file, an extension, or an attached database are refused
  (`packages/connectors/test/synced.test.ts`). The folder is not served,
  and is removed with the source.
- **The sync.** The source's `sync` job reads the service into the
  working copy, then, only when it published a copy, reads the copy's
  tables as any sync does. A pass reads for at most 10 minutes and the
  next goes on from the last batch written: each batch is written with
  where its pull goes on from, in one transaction. Rows reach the file a
  batch at a time, so a sync holds one batch whatever the size of the
  service, and the working copy's writer uses at most 64 MB
  (`WRITER_MEMORY_MB`; 256 KiB a column for a table of more than 256
  columns, so 500 MB for the widest), spilling to the copy's folder beyond
  it. It writes row groups of 8,192 rows, since writing one holds a block
  of each of its columns. A failure keeps the copy before. A failure the
  next pass would meet again (a value the column cannot hold, a statement
  of the store's own that DuckDB refuses, a split that would leave rows
  out) ends the round: its words name the table and the column, the
  working copy is discarded (`discardWorking`), and the next sync reads
  the service again from the start. A change of scope starts the copy
  over; a new token does not. A round goes on only with what it was begun
  with: every setting and secret of the source but those its kind
  declares as reading alike, kept with the working copy as a digest under
  the server's secret key (`working.settings`). Any other change (another
  sign-in, a replaced secret) ends the round: its working copy goes,
  questions read the published copy, and the next round begins from it,
  so no copy holds what two sign-ins read. A copy's declaration
  this release cannot build on (damaged, or written by an older release)
  starts it over too, saying so in the last run; one a newer release wrote
  is refused, naming that release.
- **Bounds every kind is held to**, by the store and the sync whatever the
  kind (`packages/connectors/src/synced/store.ts`):

  | What | Bound |
  | --- | --- |
  | A batch | 1,000,000 values given (a column a row leaves out is none), 16,000,000 places (rows × the table's columns), and 32 MB of text |
  | A split table | 100 parts |
  | A table | 2,000 columns: a batch that would take it past them is refused before any is added |
  | Where a pull goes on from, and its mark | 64 KB, 32 levels deep, characters PostgreSQL can keep, finite numbers; a place given twice in one pull is refused, so a service cannot lead a sync in circles |
  | Names | A name SQL can use, holding none of the characters a name people type cannot hold (the one rule in core: each such character becomes `_`), distinct in its table ignoring case, never the store's own (`__novi`): the service's name is kept as the label where the two differ (`names.ts`) |
  | A round | A day by the application database's clock, or a pass that wrote nothing and ended no pull: it ends "Sync did not finish", its working copy is discarded, and the next sync begins again |
  | The working copy | The source's largest copy (`copy_limit_gb`, 20 GB unless an administrator sets another) and the disk's free space (stops when less than 2 GB or 5% of the disk is free, whichever is more), checked between batches |
  | A wait the service asks for | At most a day; a wait Novi cannot read is a minute |
  | An error kept, logged, or shown | The form's secrets, and the values the kind holds as secret (`heldSecret`), taken out as an honest echo writes them, with or without the blanks and line ends around them: as sent, URL-encoded once or twice or as a form field, escaped for JSON by any writer, and in base64 whole or inside a longer text; at most 1,000 characters. A secret shorter than 8 characters cannot be found safely: for that source none of the service's words are kept, and errors say what Novi did and the last status it got |

  A kind's own reading is bounded too: Azure DevOps Boards asks for pages
  of at most 1,000 items, counts a page's items before reading it, and
  reads its metadata with a scanner whose work is linear in the
  document's length (`synced/xml.ts`), refusing a document type
  declaration. What the scanner gives, it reads as XML does or refuses:
  one root element, each attribute once and by its name as written (a
  prefixed `x:Name` is not `Name`), no `<` in a value, only references
  to characters XML allows, and names and comments as XML writes them.
  Amazon DynamoDB asks for pages of at most 5,000 items,
  refuses one of more than it asked for or of more than 16 MB, has at
  most one request in flight for each of at most 8 segments of a scan,
  and reads at most 500 tables.
- **Columns change as the service's do.** A column a table newly declares
  (a custom field) or declares with another type makes that table read in
  full again; one it no longer declares is dropped. One whose letters alone
  change case is renamed and keeps its rows. The metadata sync
  then marks the field inactive, as for a database. A table of items of
  several shapes (`openColumns`, DynamoDB's) finds its columns in its
  rows: a batch adds the ones it brings and widens a column to a type
  that holds both, and a full read keeps the columns it found holding a
  value, with the types it found them with.
  - *Widening never changes a value* (`widerType`): whole numbers and
    decimals become a decimal of the larger scale only where the most
    whole digits either holds still fit beside it in 38 digits; whole
    numbers and doubles become a double only where the whole numbers have
    at most 15 digits, which a double holds exactly; anything else is
    text, each value as the service wrote it. What the store holds stands:
    a pull that goes on knowing less, or starts its reckoning over, never
    narrows or re-scales it.
  - *Adding columns costs in proportion to them.* A transaction keeps
    DuckDB's catalog as it was before each `ALTER` (about 600 bytes a
    column of the table, each time), so the store adds a batch's columns
    16 to a transaction, with a checkpoint between, which also writes out
    the empty values the new columns hold on rows already read. In a
    process of its own, a batch bringing a table's 2,000 columns at once
    peaks at about 410 MB of memory in a second, 100 a batch at 540 MB in
    two, and at once onto 50,000 rows at 580 MB in three; Node and DuckDB
    alone hold 170 MB (`synced-bounds.test.ts` holds these below 640 and
    800 MB).
- **A table of several kinds of row** can be kept as several
  (`splitBy`: one read of a DynamoDB table of customers and orders told
  apart by `type`): when its full read ends, each value of the column
  becomes a table, `<table> <value>`, with the rows of that value and only
  the columns they hold, and a part a read no longer makes is dropped. At
  most 100 parts; more fail the sync, naming the column.
  - *A part is known by its value* (`partValue`: the value as text, a
    hash of one longer than 200 characters, or null for rows without
    one), never by its label: it keeps its table's name from one read to
    the next. Labels show the value on one line, at most 60 characters,
    `(blank)` for one empty or only spaces; the rows without a value have
    first claim to `<table> without <column>`, and a label that meets
    another, ignoring case, is numbered (`<table> orders (2)`).
  - *Every row read is in a part.* Once the parts are made, the store
    counts their rows against the rows read and fails the sync, keeping
    the copy before, if they differ.
- **Waiting.** Requests go through `SyncedContext.fetch`, built on the
  outbound module every request over HTTP uses
  (`packages/connectors/src/outbound.ts`): the operator's host rules on
  the address each name resolves to (no private address unless allowed),
  `https` only, no redirects, bounded bodies. A
  `Retry-After` delays the next request; a `429` or `503` is sent again
  after the wait; a wait longer than a minute stops the pass, and the
  next sync is not queued before the wait is over (`synced_copies.wait_until`).
- **State** is in `synced_copies`: the published copy, its generation,
  when its data was taken (`as_of`, the start of the sync that made it),
  its size, the marks, the working copy, the claim, the last run (when,
  how long, rows, requests, how it ended, and a note when it made the
  copy again), and a stop asked for. Its statement limit holds on each
  server, which reads the copy on its own disk. An administrator's
  stop names the sync job it stops, so it cannot stop a later one; the
  pass stops within a batch, keeps what it wrote, and the next sync goes
  on from there.
- **How old an answer is.** A pool's lease carries its copy's `as_of`;
  a result keeps it (`ResultSet.asOf`), the result's footer says "Data as
  of 14:05", a dashboard card says it in its menu and when expanded (one
  function writes all three, `dataAsOf`, in the report's zone, the zone
  of the times beside it, wherever the person is), a download's file name ends with it (`Orders (as of 2026-12-10 14.05).csv`,
  on the report zone's clock), and `run_query` answers agents with it
  (`asOf`). To agents' tools a synced source is a data source like any
  other: they list it, describe its tables, and run queries on its copy;
  nothing of its connection is in their answers.

### Uploaded files

**New → Upload a file** takes UTF-8 delimited text, including a byte order
mark. Save a workbook one sheet at a time as CSV. For the installation's
limits and the files to back up, see [Uploaded files](running.md#uploaded-files).

**Authority.** In Admin → Permissions → Data, **Who can upload files**
gives a group permission to send files. Only administrators start with
it. `upload_grants` holds those groups. The single row of `upload_settings`
holds the revision and source id and serializes reservations on every server.
A person with that permission can replace, add to, rename and remove
tables they uploaded. Administrators can manage them all. An agent token
cannot upload or manage a file, and neither can a public link's visitor,
whoever made the link. A draft is private to its sender.

The first reservation or group grant creates one synced data source,
**Uploaded files**. An administrator may rename it. Its ordinary grants
and row policies decide who sees each table. The preview names the groups
with access and says whether the sender can build questions. **Set who can
see the rows** opens the source's permissions. Sending a file grants no access
to its rows. A sender without
permission to build questions can still reach **Manage my uploaded
tables** from the upload page. Otherwise **Manage** is beside the table
in Browse data and in the administrator's data model.

**Transport.** A reservation in PostgreSQL records a generated id, sender,
declared size, intended operation and revision. The name the sender gave
is only for display. Each numbered part declares its reserved size in
`Content-Length`, up to 4 MiB (4,194,304 bytes). A part not yet stored
must deliver exactly that many bytes. A server writes the stream to a
private file, then holds the reservation while it installs the part once.
If the part is already stored, the server checks the declaration and
returns the receipt without reading the part into the application or
changing the stored bytes. Finishing requires every part and installs
one assembled file. Another server can
do any step. The browser keeps only the id across a reload and checks
the chosen file against the SHA-256 digests of the parts already received.
An unused reservation expires in two minutes by the database clock. Receiving
a part or finishing the file gives the draft an hour. Cancel and navigation
within Novi release an unconfirmed draft, including while the first status
is pending or when the reservation answers late. A reload resumes by id.
A Web Lock keeps a tab with copied session storage from taking or discarding
a live draft. Without locks a matching browser history entry identifies
the window's own draft on reload or Forward. A full document departure
keeps the draft available until expiry. An uncertain owner can continue
or leave the file in its other tab without deleting it. If the tab closes or a discard cannot reach the server, the minute
job reclaims expired files under `NOVI_SYNC_DIR/uploads`.

**Reading.** A disposable copy writer checks the encoding and uses
DuckDB's CSV sniffer for comma, tab, semicolon or pipe and the header.
The reader has external access disabled except for that file, no
extension loading and a locked configuration. File and delimiter are
bound values. Columns in the reader have generated ordinals. The copy
uses the store's quoted identifiers. Every preview runs under
the query timeout (at most five minutes).
Types are found in one pass over every value, 64 columns at a time. A
value is tried only as the types its characters allow: a word is never
tried as a date, nor a number as a time. A second pass counts the values
that do not fit a corrected type, unless the first found that all do.

The first preview keeps what no correction changes in `facts`, beside the
file in its upload's folder: the number of rows and, for each column, which
types all its values fit and the most digits before and after the point. It
holds no value of the file, and at most about 45 KB for 2,000 columns. A
renamed, omitted or retyped column then reads the first rows, and all rows
only to count values that do not fit. The facts are sealed with the file's
size and its times of writing and of change, by which the file is known, its
delimiter and header, the engine's version and the text of the rules they
were found by. If any of these differs, or the facts are
damaged or missing, or are not what a reading of this file could have found,
the whole file is read again. They go when the draft is confirmed or ends,
and what a preview still running then adds goes within a minute. The stored
upload plan does not hold them.

The sample contains at most 12 rows, 2,400 cells and 1 MiB of JSON row
arrays, further limited by the query row and byte limits. Column names,
types, examples of problems and affected uses are outside this byte count.
Long cells end in an ellipsis. The same scan sets the width for preview
and copy and locates malformed records. It counts physical lines, including
blank lines and line breaks in quoted fields. See [record shape and
limits](running.md#uploaded-files).

- Empty fields are missing. Quoted empties are empty text. Text keeps
  its blanks. Names are trimmed, bounded to 63 characters, numbered
  when repeated and filled by position when empty.

A reading must fit every nonmissing value, including those past the sample.
A correction counts failures across the file and shows examples. They
become missing only with explicit agreement. Nothing is trimmed from a
value. Extra leading zeros on a number suggest text.

| Reading | Accepted values |
| --- | --- |
| Text | Any field, including quoted empty text |
| Whole number | Optional sign and digits within signed 64-bit range |
| Decimal | Optional sign, digits and optionally a point and more digits. At most 15 significant digits and 38 places including scale. Automatic selection requires the whole digits and scale together to fit 15. |
| True or false | `true`, `false`, `yes`, `no` in any case, or `1`, `0`. Whole numbers take precedence. |
| Date | `YYYY-MM-DD`, or day first or month first separated by slashes with a one- or two-digit day and month and a four-digit year last. Ambiguous slash dates stay text. All dates exist on the Gregorian calendar, years 0001–9999. |
| Date and time | The hyphenated date, `T` or one space, `HH:MM` with optional `:SS` and then an optional point and 1–9 digits. Hours 00–23, minutes and seconds 00–59. Fractions are cut to milliseconds. Without a zone this reads the source's clock, set from the installation when created. |
| Date and time with zone | The same date and time followed by `Z`, `±HH`, `±HHMM` or `±HH:MM`, through 14:59. See [Time](#time). |

The year limit applies to the local spelling. An offset can move the
instant across either end, including into 1 BC. Results use epoch
milliseconds from −8,640,000,000,000,000 through +8,640,000,000,000,000.
The collector accepts an era after the date or after the time. An
engine's infinity, or a date outside this range, arrives as a missing
value with the column marked (`nonFinite`), and the rest of the answer
stands; the drawing says so beside it.

**Confirmation.** A preview token identifies the immutable input and its
reading. A replacement compares the live schema with the proposed
columns, including additions. Removal compares it with no table. Appending
rows keeps the schema.

- A replacement that changes only the case of a column's letters renames
  that column: the copy compares names without case. The preview names one
  change (`qty → QTY`) and the store renames the column where it stands. Its
  field stays the same (`uploadedFields`), so builder questions, filters,
  row policies, saved settings and links go on under the name they use and
  show the new letters. The field keeps the copy's spelling beside that name
  (`storedAs`), and every statement Novi writes uses it (`storedName`), as do
  the SQL editor's suggestions. People's own SQL sees the new letters, and an
  output it takes its name from may no longer match an approved one. DuckDB
  finds a column under any case of A to Z, but `coût` finds no `COÛT`
  (`nameInCopySql`): the preview counts links whose SQL spells such a name
  among those that mention a removed one.
- Novi resolves the saved question graph against each in a private scope
  of the query pipeline. A use that resolves now and fails on the proposed
  schema is named. This includes collisions with added columns, joined
  fields, earlier calculations, questions built on other questions, and
  a field looked up through a key that fails `keyMatch` on the proposed
  types. Both ends are checked together, including a link within the table. An already broken use is left out and does not block
  publication.
- Each dashboard card's filters are checked separately, with their targets
  in the query and the type rules of the filter bar. The same wiring
  drives cross-filtering by click. For SQL, Novi checks declared field
  filters. Replacements, appends and removal list questions and cards
  that read or name this table, including SQL that names it in a field
  filter or as a complete identifier. The source's lexer recognizes quoted names,
  ignores strings and comments and allows a schema before the name.
  Uploaded files use case-insensitive identifiers. This is a name check,
  not SQL dependency analysis. A column or alias can have the same name.
  Other SQL on the source might construct the name or use a variable.
  Count these possible uses separately and show their names on demand.
  Bind both lists and their revisions even when only rows change.
- The audience includes active public addresses as well as administrators
  and groups. For replacements, appends and removal, read each published
  graph in its own scope, independent of edits to saved questions. Count
  direct and possible readers separately. Batch the publishers, memberships
  and item placements. Check each publisher's access independently.
  Reuse identical readings only within one graph and schema comparison.
  Keep every address, publication id and revision in the confirmation.
- For a schema change use the visitor's saved query, projection and
  compiler with the proposed metadata. Report questions that cannot
  answer, including an empty projection, questions that lose outputs,
  and filters that stop applying. Trace each approved output's expression
  through joins, stages and saved questions to the fields it reads.
  Treat each argument as a possible source of visible values, even
  through arithmetic or text changes, unless the function rules it out.
  Literal conditions and fallbacks can rule out a branch. Keep its
  dependencies when checking whether the question still works.
  Counts, conditions, matches, sorting and filtering use inputs without
  exposing those fields as outputs. Keep those uses distinct even when
  a calculation is the source of a filter's choices.
  Trace a filter's choices through the same target as the visitor's list,
  even when the field does not appear in the answer. A fixed list reads
  no field. Separate missing inputs from lost outputs and the audience
  of linked results from the audience of rows. Link managers see references
  and losses per address, and every way a changed field reaches an output
  of an address: under its own name or another, or by a calculation. The
  server says of each mapping whether it is a calculation, which, and
  whether a value of the field can be read from it. Two of one name are
  told apart by their address and by what they calculate, so the page
  leaves none out by its name. Two outputs calculate the same only where
  their definitions do, through custom columns, earlier steps and saved
  questions (`query/src/calculations.ts`). The rows a total is over are
  part of it: the tables, joins, filters, groups and limits it comes from,
  and the clock its question sets for days and weeks.
  Two of one wording say more, only as far as it takes to differ: what a
  name in them stands for ("Sum of Adjusted (units + 1)"), then the rows
  ("Sum of units from Boxes where city is York"), then how each filter,
  group and join is defined. A long one is cut so that the part where it
  differs still shows, and what no words tell apart is numbered.
  Other senders see counts and the file's own column names.
  Tell them once, with the audience, who can identify the links.
  Put losses before possible SQL readers. Page long lists of names
  separately from the summary. Confirmation covers every page.
  Returning or reusing a name can show its values immediately under
  another name or in a filter. The person replacing the rows confirms
  that choice. If another missing field prevents tracing a question or
  choice list, count returning inputs of that copy as possible exposures.
- Check stored SQL names with the same rule that rejects a repeated
  approved name on a visit. A preview runs no source statement. It
  cannot predict expansion of a star, an alias or a computed table.
  Count possible exposure and loss separately, including fields SQL can
  return under a different name. A matching identifier can be an alias.
  Describe the audience as possible when only SQL text suggests the table.
  On any column change, warn for all SQL readers, including saved questions
  without links and statements computing a name. Adding a column can make
  a join ambiguous or change one side of a union. Count addresses at risk
  separately from proven failures. Flag matches with approved SQL names and
  mentions of removed names. An append or same-schema replacement carries
  no warning about SQL failing.
  File changes and link writes take opposing locks on upload settings
  through commit.
- Row policies are resolved on both schemas. The sender's own effective
  policies are also checked with their attributes for the preview, receipt
  and list of tables. Losing access to ask questions leaves management
  access intact. Field settings and keys are named when they lose the
  fields they refer to, and a key when the column at either end stays
  and holds another kind of value. A sender sees names only for uses
  they may read and a count for the rest. Each summary list shows up to
  six names or a count. Reader lists always start with a count. "Show all"
  includes the names available to the sender, twenty per page. Confirmation
  covers every use the server named.
- Publication changes no saved query or dashboard wiring. Their revision
  histories record edits to those documents and have no entry for a file
  replacement.

Confirmation and publication each check the revision, audience and uses
again. A keyed digest includes hidden identities, SQL revisions and
publication ids, even for a replacement at the same address. A change
requires another look, even if the counts stayed the same. A refused
preview stays disabled until another preview succeeds. A failed recheck
keeps the revised impact and offers Retry. Publication
holds the collection tree lock against concurrent content edits, even
for a replacement that only adds columns. A failed upload keeps its
decision with the revisions of the content, sources, access rules, people
and addresses it depended on. A status request checks current management
access and compares the decision version, those revisions and the UTC day.
It resolves the impact again only on a change, then stores that reading
for other servers.
Appends require matching names and types in any order, including the number
of decimal places. A mismatch prevents adding rows and leaves the schema
alone. A replacement with the same named columns and types keeps the
table's order. The confirmed file retains that order separately from its
input positions. Each file is read into those columns by name.
Renaming keeps the physical identity for saved questions. Reusing
a removed table's display name gives a different table neither its grants
nor its questions.

One pending change at a time goes through the source's sync job. The
ordered files and their readings enter the round's digest. Each table
holds the rows of its files in order, duplicates too.

**What a sync reads.** A table's mark names the files it is made of: how
many, and a digest of its columns and of each file's id and reading. A
table whose files begin with those of its mark has only the files after
them read. Any other table is made again from all of its files. A file
never changes under its id, so this holds whatever happened between.

| What happened | The mark | Read |
| --- | --- | --- |
| Nothing (the daily sync) | Names every file | Nothing |
| A new table | None for it | Its file |
| Rows added | Names the files before | The file added |
| Rows replaced, with the same columns or others | Names a file that is gone | The new file |
| A table removed | Not used | Nothing |
| An upload that failed or was stopped | As before it: marks are published with their copy, in one transaction | As if it had not been |
| A sync cut off, or taken over by another server | The published copy's | What that sync would have read. One that let its working copy go is gone on with, after the last file written |
| A copy with no marks, from a release that kept none | None | Every file |
| A backup restored | The marks are in the row that names the copy's file, which never changes. The file and its description beside it both say that name | What the restored rows say was added; every file, where the file or the description is another copy's |
| A release that reads files into other rows (`LOAD_VERSION`) | Not used: the version is the copy's scope, so the copy starts over, and an unfinished one is let go | Every file |

- Where rows are only added, the next copy is a clone of the published
  file, or a copy of it where the file system makes no clones. Where a
  table is removed or made again, the next copy is written whole: a new
  file, into which the rows of the tables it keeps are copied. So it
  holds nothing of rows that are gone.
- Each addition leaves blocks of the file part empty (about 130 KB for
  4,096 rows of two columns). The file says how large it was when last
  written whole. Once it is more than twice that, and more than 4 MB, the
  next sync writes it whole (`GROWN` in `store.ts`). So the copy stays
  within that and one addition, and the additions that made it grow share
  the cost, as with an array that doubles.
- A table with another number of rows than its files gave, one that
  cannot be copied over, and a copy that cannot be opened are made again
  from their files. So is a copy whose file or description says another
  name than the published one, or whose file holds other tables than its
  description: nothing is kept before that is checked. A table of more
  than 1,000 columns is read from its files instead of copied over:
  copying holds two blocks of each column, and the writer has 500 MB at
  most.
- A copy with kept rows can be larger than one made from nothing. One past
  a limit on its size is made from nothing before it is refused. If it is
  refused then, its marks are gone, and the next sync reads every file.
- Damage inside a table that is only kept shows when a question reads it.
  **Sync now** and starting the copy over read every file again.

Under the publish claim Novi
checks authority, revision, audience and space, records the change and
retires replaced inputs in the transaction that publishes the copy.
Each file in `uploads` keeps its own outcome. A published input waits
for the metadata pass under the copy's claim, which can finish on a
successor. A failed publication keeps its error. A later sync never
changes a final answer. Replaced and removed inputs lose their files,
keeping their receipts for an hour. Each progress request checks current
table access before offering a question. Questions, previews of those questions,
downloads and cached answers use the same pipeline as other sources.

## Running a query

There are three ways to run a query, and they are separate operations with
separate rules:

| Operation | Runs | Needs |
| --- | --- | --- |
| Run a saved question | The stored query, by id, with values for its declared parameters | `view` on the question's collection and on its data |
| Run a dashboard card | The card's question, with the dashboard's parameter values through the card's wiring | The same, and `view` on the dashboard |
| Run an ad-hoc query | A query sent by the client: the builder, the SQL editor, a drill | `query` on its data (and `native` for native queries) |

Whatever the operation, the run goes through one pipeline of fixed phases:

1. **Load** the query and bind parameter values, so a filter a parameter
   adds is authorized with the rest of the query. Whether the person may
   use the data source at all is decided before the source is looked for:
   a source they may not use answers as one that is not there (`not-found`,
   one message), so its existence, its engine, and the languages it takes
   are told to nobody else; a saved question they may see is refused with
   `forbidden`, as it names its source already.
2. **Resolve sources**: load and expand questions used as sources, each
   once per request, refusing cycles, other data sources, a longest chain
   of questions deeper than 8 (whatever order they are followed in), more
   than 32 distinct questions, and statements that
   would repeat question bodies more than 64 times or read tables more
   than 256 times. Anything that does not resolve is refused with the
   paths of its problems.
3. **Authorize** every question and every table the resolved query reads
   (its source, joins, tables reached through foreign keys, and the tables
   of the questions it is built on), and the whole source when a native
   query is read anywhere ([Access](#access)). A path that cannot decide
   refuses. Administrators pass here and go through every other phase.
4. **Prepare**: give each automatic grouping by time the unit it takes
   ([Automatic units and bins](#structured-queries)), resolve relative
   dates against the run's clock, build each table's row policy, cap the
   rows.
5. **Compile** with the source's dialect. The compiler asks for each
   table's policy where the table is read, and refuses a table that was
   not authorized.
6. **Look up the cache**, under a key of the result validation and
   collection rules' version, the source, the copy a synced source reads, its settings
   version, and its metadata generation (raised, in the database, by any
   sync or metadata edit that changes its tables or fields, so a cached
   `SELECT *` is not served after its table changed), the statement and
   its parameters, the report and source time
   zones, the row and byte caps, and the row policies as applied (with the
   person's attribute values in them).
7. **Execute**: join the statement's execution if one is under way, on
   this server or another, or run it on the driver within the limits;
   keep the result if caching is on.
8. **Normalize** to a result set, described by `describe()`.
9. **Record** one `query_executions` row: who, what, how long, how many
   rows, whether the cache answered, the error code, for a download the
   limit that cut its file (`cut`: `rows`, `bytes`, `value`, or `format`; no error,
   so whatever looks for failed runs passes it by), and what the engine
   says the statement read (rows, bytes, bytes billed, and whether those
   are its totals; nothing for a run the cache or another run answered),
   whether the run succeeded, failed, or was cancelled. It holds a hash of the
   statement's text, never parameter values, SQL with values in it, or
   rows.

Extensions add work at named hooks between phases (`afterAuthorize`,
`afterPrepare`, `afterCompile`, `afterExecute`, `afterNormalize`,
`afterRecord`); they cannot reorder the phases or run before
authorization. Each point's hooks get a view made for that point, frozen
all the way down (the tables read and the person's level on each; the rows
kept; the statement's text, never its values; the outcome), so nothing a
hook does reaches what was authorized or compiled. What a hook may change
it returns, and the pipeline checks it: `afterPrepare` may lower the rows
kept, nothing else. A hook that throws stops the run, except at
`afterRecord`, which runs once the answer is decided: what it throws is
logged and fails nothing. Field values for filters, drill-through rows, previews,
profiling, and downloads are runs like any other. A download runs the phases
to **Compile** and its hooks to `afterCompile`, then writes rows as the
driver reads them (nothing is cached or collected), and is recorded with the
rows it wrote and what cut them short, if a limit did.

Connection tests, the catalog listing for a sync, and names offered while
an administrator sets up a source are outside this pipeline. PostgreSQL
lists schemas for the form on its own checked, read-only connection. It
reads the catalog and closes the connection when the request ends.

**Routes.**

| Route | Operation | Answers with |
| --- | --- | --- |
| `POST /api/v1/questions/:id/run` | A saved question, with parameter values | A stream |
| `POST /api/v1/dashboards/:id/run` | The listed cards of a dashboard (`cardIds`), with parameter values | A stream |
| `POST /api/v1/queries/run` | An ad-hoc query, or a draft of a saved question (`draftOf`) | A stream |
| `POST /api/v1/queries/sql` | The SQL an ad-hoc query compiles to; needs `native` | JSON |
| `POST /api/v1/questions/:id/download` | Every row of a saved question, with values for its tags | A file |
| `POST /api/v1/dashboards/:id/cards/:cardId/download` | Every row of a dashboard card, with the dashboard's filters | A file |
| `POST /api/v1/queries/download` | Every row of an ad-hoc query | A file |
| `GET /api/v1/downloads/:id` | How a download of one's own ended: whether its file holds every row, how many it holds, and what cut it | JSON |
| `GET /api/v1/fields/:id/values` | A field's distinct values, with search; needs `query` on its table | JSON |
| `POST /api/v1/dashboards/:id/parameters/:parameterId/values` | A dashboard filter's values: its own list, nothing for a free-form input, or, for one that lists its columns' values, those of the cards wired to it that the person may see, within the other filters' values (`parameters`) | JSON |

**Value lists** (`pipeline/values.ts`) never hold up a filter.

- A list is a statement the engine can stop early: some distinct values
  of one column (`SELECT DISTINCT`, [Some rows](#structured-queries)),
  missing ones left out, narrowed by a search (a substring, ignoring
  case), with a limit (one more than asked, to know whether there are
  more) and no order. A complete list is sorted on the server; an
  incomplete one (`truncated`) is any of the values, in no particular
  order.
- PostgreSQL reads every row before `SELECT DISTINCT` gives its first
  value, unless the column has an index. There (`Dialect.valuesLook`) the
  list of one column of one table, whole or searched, is looked for in the
  first 50,000 rows the engine comes to, in the same statement, and where
  they hold as many values as asked for, those are the answer. Where they
  hold fewer, the look is dropped and the table is read as elsewhere, so a
  complete list is always the whole table's. That is done for a table the
  metadata counts as at least twice as many rows
  (`RelationInfo.rowEstimate`). A smaller one, one the metadata has no
  count of (a view, a foreign table, a table PostgreSQL has not counted
  yet), and a list over a join, a saved question, or a computed column are
  read once, whole. So is a list with any other
  condition, a row policy's or another filter's: asked of rows already
  taken, it could not keep the engine from the partitions and the parts of
  an index it rules out, so a person a policy limits waits for the whole
  read of a large table.
- At most 1,000 values, and 10 seconds for the whole request
  (`NOVI_VALUES_TIMEOUT_SECONDS`), waiting for a place at the source
  included. A list out of time is not an error: it says `timedOut`, and
  the widget becomes a search box.
- A value typed in that box is kept exactly as typed, blanks too; only
  numbers and the search's words are trimmed. Where a value is shown (a
  chip, the sentence, a dashboard's filter), a blank at either end is
  written `␣`, so one typed by accident is seen. In a list written out, a
  text that could be taken for more or less than itself (a comma, a
  quotation mark, "or", a blank at an end, nothing at all) stands in
  quotation marks (`listedText`).
- A field whose profile lists every value of the whole table is answered
  from the profile, searched on the server, with no run, for someone who
  sees every row of the table. Anyone a row policy limits gets a run.
- A list says when it was read (`readAt`, its oldest part's) where a
  profile or a kept result answered any of it. The page says it under the
  values it offers, a checklist's and the matches for what is typed
  ("Listed 4 minutes ago"), with Refresh, which asks the sources past both
  (`fresh`); so it does of a list it read itself before the filter was
  opened. One read just then says nothing. The matches offered are those
  for the text as it stands. A visitor of a public link is not told.
- Bytes, which a result shows by their size (`<2 bytes>`), are not among
  the values listed: no filter finds them by it. Where an engine keeps
  bytes in a column of any type, its dialect tells them apart
  (`Dialect.isBytes`), so the statement leaves them out.
- A dashboard filter lists what it says it lists, and nothing else: its
  own list (`list`), nothing for a free-form input (no `values`), and,
  for `targets`, each wired column on the cards the person may see.
- Each such card is decided first, whole, as running it as saved is: every
  data source, every table at any depth, a question in SQL anywhere in it.
  A card that would be refused lists nothing and is a list that failed.
- A wired column lists the card's question cut at the column's step: that
  step's rows, with its joins and filters, before it summarizes
  (`listingQuery` in `@novi/query`), as a run as saved, with the other
  filters' values applied through that card's wiring (its own value is left
  out; filters on a later step than the column do not narrow it). Where
  the cut reads several data sources it is combined as any run is, under
  the cap, within the list's limits, and reads the very statements the
  card's question reads, with the listed column added to the one input
  that holds it where the card does not read it: after the card has run,
  the cache answers them and only the combining runs, a search included.
  Wired to a SQL question's field filter, it lists that field's values,
  which the other filters do not narrow. Identical lists of several cards
  run once. When some cards' lists fail and others do not, the answer
  says `someFailed`; cards the person may not see add nothing and say
  nothing. When every list fails, the first failure is the answer: a cut
  over the cap is refused as its run is, and the widget takes typed values.

**Transport.** A run answers with a stream of JSON lines: `started` with
the run's id, `heartbeat` every 10 seconds while the data source works (so
proxies keep the connection), then `result` or `error`. Closing the
connection cancels the statement. A dashboard run streams `started` and
then `result` or `error` for each card, keyed by card id, as each
completes, and ends with `done`. A card the person may not see answers
`forbidden` alone, without its title or query.

- A heartbeat says `waiting` from preparation on, including for a
  visitor or a window of a table or pivot. It says `running` while
  the engine has the statement, going back to `waiting` when the
  statement needs room to go on or the engine has finished. Each
  reader follows its execution, including one on another server.
  Waiting for room here to read that server's answer is a wait too.
  A dashboard lists the cards waiting and says `running` if any
  card runs. A question over several sources counts its inputs the
  same way.
- A large result is written in pieces of about 64 KB: its columns' values
  in `result-values` lines, then its `result` without values. No line, and
  no step of the server, holds the whole result; `ResultAssembler` in
  `@novi/core` puts it together. A small result comes whole.
- Writing waits for the client: at most 256 KB wait to be read, and a line
  longer than 64 KB (one large value) is made as it is written, from the
  value itself, and queued 64 KB at a time, each piece once the client
  has read enough, so whatever a value's size, at most 256 KB and a piece
  wait in the server, and no copy of a value is made whole. The response's writer takes
  the next piece only once the socket has taken the last. A client that
  reads nothing for 30 seconds has its runs cancelled; a dashboard whose
  client stopped reading starts no more cards.
- A result is written once its client has taken all of it, and only then
  is its memory given back: its bytes have left the process, but for the
  last piece.

**Shared executions.** A statement whose cache key equals one already
executing joins it, whichever request started it and on whichever server:
twenty identical runs make one execution, and so do two hundred on three
servers. The key (the statement's text, its values and what each stands
for, the policies applied, the time zones, and the limits it is read
with) separates people whose rows differ, and every run is authorized
before it joins. Joining takes no place at the data source
(places count executions), and at most 1,000 runs of one server wait on
one. Each waiter leaves on its own (its client goes, or its own time is
up). The time the execution waits for a place at the source counts
against no run waiting on it: each has its time moved by the part of that
wait it was there for, as the run it runs as has. The statement is cancelled when no run waits on it on any server
([Several servers](#several-servers)). It runs as the run that started it,
within that run's time, and reads only its own signal and time: the run it
runs as leaving (its client goes) ends nothing of the others', at its place
at the source, at an input of a question over several sources, at loading
or combining, or while it waits for a place to combine. A refusal of that run's own (its person's limit,
the server's memory, before its statement starts or as its result grows,
the server not current, its wait for a turn running out) ends that run
alone, and those of its person waiting on it where it was its person's
share: the execution passes to the next run waiting on
it, which starts it as itself, with its whole limit where a run before
it could not have its room once its statement had started, and waits what
is left of its own time for a turn: the time it spent waiting on another run's execution, on this server
or another, is not counted against it. Only what the statement did (it failed, its source refused it)
reaches every run sharing it. A finished execution is not kept: later runs
read the cache, if there is one.

**Results held.** The server holds at most `NOVI_QUERY_HELD_RESULTS_MB` of
results at once, across sources and requests (four results at the result
limit by default, or fewer, and a lower result limit, where the server has
less memory: `resolveRunLimits`, told by `heapForResults`, and
[the figures](running.md#what-a-server-of-each-size-holds)), and a result
holds what it has grown to, not what it might grow to
(`pipeline/memory.ts`). So memory is not what bounds how many statements a
server runs at once: its sources' statement limits and each person's runs
are. The result limit is part of a statement's key, so an answer one server
cut is never another's whole one.

- **A run's room is its driver's budget** (`RunRoom`,
  `packages/connectors/src/room.ts`; `pipeline/room.ts`). What a driver
  takes in from its engine is counted in its run's room as it takes it,
  rows it reads ahead of its reader included, and what the reader keeps
  is counted as it keeps it. Beyond what is counted, a driver holds
  64 kB at most of its own (`READ_SLACK`: a read it has not decided on,
  a header), what its client library buffers beneath it (a socket's
  read; an HTTP response's stream), the first 16 kB of a message that is
  not a row, however long its engine made it (`MESSAGE_BYTES`), and one
  row its engine's library hands over whole before it can be measured,
  until it is measured. Each engine's line is in
  [Statements at once and memory](running.md#statements-at-once-and-memory).
- **A first grant with the run's connection, or neither, then more as
  rows arrive.** A run takes its first grant (room for the first batch
  its driver builds, 4 MB, `BATCH_BYTES`, and a small result beside it,
  256 kB, at most the result limit) at the moment its driver holds what
  its statement runs on, before anything is sent to the engine, and
  never waits for it there. Where the room is not there, the driver
  gives the connection back and the run waits for its turn holding
  nothing, in a line where it keeps the place of its first ask; once the
  line reaches it with its room there, it takes a connection again and
  the room with it. So a run waiting for memory holds no connection,
  which work that needs no memory (a download, a list of tables) uses
  meanwhile, and a run waiting for a connection holds no memory, so no
  run holding memory waits for what only a run waiting for memory can
  give. The line keeps the room it reached a run with from the runs
  behind it until that run takes it or leaves, never from a result that
  grows. A run waiting for a shared engine's turn, host or source
  place leaves that line and returns in its original order. Waiting
  for room counts as a wait for a turn. The time a driver takes to
  bring a connection when all are busy is the run's own time. A run that
  waited long for a connection still has its turn's time to wait for
  room. At 4.25 MB a first grant, the
  default 256 MB holds 60 running statements before the next waits. As
  its rows are taken in, a room keeps a batch beyond them where the
  server has it to spare, never waiting for it and never while a run
  waits to start, so a driver finds its room short, and stops reading,
  only where the server has no room to give. A run that reads a kept
  result or another server's reserves that result's size whole. A
  result keeps what it uses until every run sharing it has written it,
  and gives back the rest as soon as its rows are read.
- **A row past the room waits at the engine, or is dropped.** Where the
  protocol lets a driver see a row's size before taking it in, and leave
  it at the engine meanwhile (PostgreSQL's and Redshift's through their
  gate, MySQL's and MariaDB's through theirs, SQLite's and DuckDB's in
  their engine hosts, ClickHouse's, InfluxDB's, Databricks', Snowflake's, Trino's, and Athena's HTTP streams), the
  driver asks for its room and waits,
  its statement's rows unread at the engine (backpressure), then takes
  that row in: room is granted as far as the result's limit, and what a
  driver takes past it is counted all the same. A row already
  in hand (a value counted exactly once parsed; a row taken in at its
  result's limit) is given room at once where the server has it now,
  or dropped where it was measured, its size kept; never held through a
  wait. No statement runs again because of how a read was sized: a row
  that fits a turn's room is never the cause.
- **A run that cannot have room runs again, once, with its whole limit.**
  Where a standstill chooses a run (below), or a row of it was dropped,
  the run gives back its rows, its hold, and its connection, takes its
  turn for a connection again holding nothing, takes its whole limit
  (`NOVI_QUERY_MAX_RESULT_MB`) with one or neither, as a first grant is
  taken, and runs its statement once more with it, where it cannot want
  for room: no run holds memory while it waits for a connection, which
  only a run waiting for memory might give back.
- **A statement runs at most twice for want of room, whoever runs it.**
  What a run met once its statement had started is its execution's to
  remember: sent back for room, or refused because its wait to grow ran
  out, the run that takes the execution over starts with its whole
  limit, waiting for it holding nothing, its statement not started
  again until it has it. Across servers the same: it is written to the
  statement's claim (below) before the run asks its source again, and
  the server that claims the statement next reads it. The bound is of
  servers that go on. A server lost while its statement runs has asked
  its source what it had asked, and the server that takes the statement
  over asks once more where the claim had learned, and as for a new
  statement where the server was lost before the write was done.
- **Every wait has one budget.** A run at a source has 15 seconds
  (`queueWaitMs`) for its turns and room together. A download spends
  the same allowance from preparation on. Returning a source place,
  growing a result or asking for its whole limit before running again
  cannot renew the allowance. Each input of a combined question is a
  run at its source. The question keeps the time left after its own
  preparation through those input runs, then spends it on the place
  to combine and the answer's room. A wait to grow ends sooner at the run's time limit, and the wait for its
  whole limit is a wait for a turn. When the budget is
  spent the run is refused with `rate-limited` and `retryAfterSeconds`, in
  the words of what it last waited for: no room ("The server is busy
  holding other large results. Try again in a moment, or narrow the
  question so its result is smaller."), or its person's share (below);
  never cut, never marked truncated. A wait to grow that its run's time
  bounded ends as the statement's time (`query-timeout`). Which it is is
  known by what the wait was told and by which bound was its own, decided
  before it began, never by a clock read after. Its statement is stopped
  at its source and what it held is given back.
- **A run's time runs while its result waits to grow.** Unlike a wait for
  a turn, its statement is running: it holds its place at the source, and
  the engine's own time limit was set when it started. So the time of
  every run waiting on the execution runs on, and on several servers the
  claim stays `running`, renewed as usual and ending by its deadline; a
  run on another server waiting on it is answered when the result is, or
  takes the statement over as for any refusal of its runner's own
  (below).
- **Who goes first.** Results asking to grow go before runs asking for a
  first grant or a known size, so a server under load finishes what it
  started before it starts more; among each, the oldest first. A run is
  as old as its first ask for room, and so is all it asks: its result as
  it grows, however late its driver brought the connection it took its
  first grant with, and its whole limit where it runs again, which it
  takes before runs that began after it. The first that does not fit
  stops the line, so a large result is not passed by a stream of small
  ones, and every wait ends by its own limit, so a small one waits
  behind a large one no longer than its own wait. One waiting for its
  person's share is passed over, with the rest of that person's. A row
  in hand is given room at once only where no older result waits to
  grow; room beyond what a result's rows need now, only while no run
  waits to start.
- **No standstill.** When every byte held is held by results waiting to
  grow, nothing would be given back: the youngest, the run that asked
  last, is chosen at once, and the others are admitted, oldest first;
  choices stop as soon as the rest fit. When everything one person holds
  waits to grow past their share, their youngest is chosen. A run chosen
  runs again with its whole limit (above); one chosen with its whole
  limit already held is refused. No run is chosen while anything can
  still move: a run sent back reserves a whole result's room, which a
  server full of small results has no cause to give. So where many
  large results are asked for at once, the oldest finish a few at a time
  on what the youngest gave back, and the load is answered about in the
  order it was asked (the measured case is in
  [Statements at once and memory](running.md#statements-at-once-and-memory)).

Every byte held is its person's, as places are (the system's own work is
one more person): what they keep, and their running questions' results
as they grow. A reservation, or a result growing, is admitted when its
person holds nothing else, or holds at most half of
`NOVI_QUERY_HELD_RESULTS_MB` with it, so a person who holds nothing may
always start. Past that a run of theirs waits and is then refused in words
of their own: "Your open results and downloads already hold as much of
this server's memory as one person may. Let a download finish or cancel
it, or close a dashboard or tab you no longer need, then try again." A
result waiting for its person's share holds nobody else up; a run of
someone else that shares its execution waits on it, as it does on any
wait of the run that started it, and when that run is refused, the
execution passes to the next run waiting on it. Where it is refused at its
person's share, that person's runs waiting on it are refused with it, and
the next run of someone else takes it over.

**Public runs.** `personOf` gives each link its own turn, queue, places
and share of result memory, distinct from the publisher. Executions record
the publisher, link and publication ids. Card answers and database choices
pass the same checks before cache lookup. The public lifetime is part of
the statement key and replaces the source's lifetime for these answers,
without early refresh or randomized expiry. A link grants no background
work under a system identity. Combined questions cache their inputs as
usual. Eviction, invalidation and installation-wide cache limits still
apply.

**Cache.** Outside public runs, a data source's results are kept for its
cache lifetime (`cacheTtlSeconds`): 5 minutes for one added without saying
(`DEFAULT_CACHE_TTL_SECONDS`, in the contract, which the form and every
way of adding one read), what an administrator chose otherwise, and not at
all where it is null, which is Off and a choice like any other. An answer
from a copy Novi holds is kept with its copy instead, whatever the
lifetime, where it cannot move by itself (below). The lifetime is on
because people ask the same again: a dashboard is opened by one person
after another, and every opening would have the company's database compute
every card anew. The price is an answer up to that much older than its
data as it is given. So an answer kept for a lifetime says so and from when
wherever it is shown ([Results](#results)), and whoever asks by hand is
answered by the source. Authorization always comes before a lookup,
so a change of access applies to the next run. A run sent with `fresh`
(Refresh, auto-refresh, Run pressed by hand, a sample for a field's
profile) skips the lookup and replaces the entry for every
server; it is authorized as any run. One over several data sources reads
each input so, and joins no run of the same question that may have read
its inputs from the cache. A saved result, an input kept for a
question over several data sources included, is known by its statement and
by how its values were read: its engine's `readingRevision`
([Drivers](#drivers)), and a version of what the server does with every
engine's values alike. So servers of two releases on one database never
read each other's answers as meaning something else, and an upgrade that
changes a reading leaves the answers saved before it to expire unread.

**Kept with its copy.** The copy of a [synced source](#synced-sources),
[uploaded files](#uploaded-files) among them, changes only when another is
published. So an answer read from one is what the copy answers now for as
long as that copy is the one read, and is kept until then whatever the
source's cache lifetime (`keptWithCopy` in `pipeline/run.ts`).

- *What ends it* is that a run no longer asks for its key, or may not ask:

  | Change | Known by |
  | --- | --- |
  | Another copy: a sync or an upload finished (with the same rows and columns too), a copy started over | The copy's file name, a random one never used again, and the metadata generation |
  | A field, a type, a table's name | The metadata generation |
  | The source's connection or time zone, the report's time zone, the start of the week | The settings version, the zones and the day |
  | A row policy, an attribute of the person | The policies as applied |
  | A grant, a question's collection | Authorization, before the lookup |
  | How values are read, the engine's version, Novi's release | `readingRevision`, `Driver.engineVersion`, the release |
  | The most rows or bytes an answer may hold | The limits |

- *A copy published as the run waited*, or another than the key names for
  any reason: the run answers from the copy it read, and its answer is
  not kept (`PoolLease.copy` against the key's).
- *Never kept so*: an answer that can move by itself. SQL written by hand
  (it may call `random()` or take a sample) and what is built on it; a
  question or a row policy that calls a function that says it is
  `unsteady` (`now()`). "The previous 7 days" is a range of bound times
  and is kept until the day turns. These go by the source's cache
  lifetime, which then says how old their time now may be: no lifetime
  carries an answer past its copy.
- *Nor*: a public link's answers and a report's, which have lifetimes of
  their own; the inputs of a question over several data sources, by their
  sources' lifetimes; a window of a [table's reading](#large-tables) and a profile's
  sample, which are not asked again as they were.
- *What people see.* It is not an older answer, so `fromCache` is false:
  the page offers no Refresh for it and says "Data as of …" (`asOf`), and
  `computedAt` still says when it was computed. A run that finds one is
  recorded with `cache_hit`. Refresh asks the copy again.
- *How long.* It has a lifetime of 30 days (`COPY_ANSWER_SECONDS`), only
  so that what nobody asks for does not lie in the database for good. No
  run is spent on computing it again before that. It shares the bounds
  below with every other result: the least recently used goes first,
  whatever is left of its life.

| | Embedded mode | PostgreSQL mode |
| --- | --- | --- |
| Where results are kept | The server's memory (`NOVI_QUERY_CACHE_MB`) | The application database for every server (`NOVI_QUERY_SHARED_CACHE_MB`, as stored), and the small ones (up to a sixteenth of `NOVI_QUERY_CACHE_MB`) also in each server's memory |
| A copy in memory is served | Until it expires | While the database still holds the same entry (one read of its row), so a refresh on another server is seen at once |
| Encrypted | No (it never leaves the process) | Sealed with the installation's secret key, bound to its entry and its key |
| Its expiry is counted by | The server's clock | The application database's clock, from the lifetime the database holds when the entry is written, so servers whose clocks differ agree |

- In a server's memory an entry counts as what it takes there: its values,
  its columns' names and types, 210 bytes for each column, and 1,100 for
  itself (`cache.ts`). A small answer is mostly those: 128 MB keep some
  65,000 of three columns and five rows, or 9,800 of fifty columns and one.
- An entry expires by its source's cache lifetime less a random part of
  up to 5% of it, so the cards of a dashboard computed together do not
  expire together. Changing a source's cache lifetime removes its
  entries, with any being written under the old lifetime as it changes;
  a source that no longer caches keeps none.
- An entry read in the last tenth of its source's cache lifetime (at least 1 second, at
  most 1 minute) is served, and computed again in the background by the
  server that claims the statement; the new result replaces it for
  everyone. A server that stalls between finding the entry and claiming
  the statement can compute it a second time: one query more, and no wrong
  answer. The refresh is recorded as a run of kind `refresh`, as
  the person whose run found the entry, without taking their place, in the
  class of work of that run.
  It claims the statement before any run can join it: a refresh that does
  not get the claim does nothing, so a run that joins one is never failed
  by it.
- A result that is not kept (it is too large, or the store failed) still
  drops the older entry under its key, so that no later run is answered
  with older rows, while its run holds the statement's claim. An entry the
  database could not drop, and another server's own copy while that server
  cannot reach the database, are served until their lifetime ends.
- In the database, cached entries are bounded in total (least recently
  used go first; one larger than a quarter of the bound is not kept). A
  result handed to runs waiting on another server is kept for them for a
  minute, outside the bound. An entry is kept only if its source's
  connection settings and metadata generation are still those it was
  computed with; entries of older ones are removed (from a server's memory
  as it keeps the source's first result of a newer one), as are those that
  expired, and all of a source's with the source. Finding an entry is its
  use, for a server that has its rows in memory too. Each server tidies in
  the background after it writes, once every 10 seconds, or at once when
  it has written a quarter of the bound since its last tidy (about 60 ms
  for 200,000 entries on PGlite); whether a write succeeded never depends
  on it. The bound is what tidying brings the entries back to: between
  tidies they may hold more, about a quarter of the bound for each server
  writing.
- The key is a keyed digest of the cache key: nothing stored tells a
  statement or its values. Each entry is serialized with V8's serializer
  on the main thread (about 5 to 20 ms for a result of 64 MB), compressed
  with raw deflate at level 1 off it, sealed, and kept in chunks of 1 MB.
  Each server encodes or decodes at most one result at the byte limit
  (64 MB, as sent) at a time, since each holds about twice its size
  beyond the result while it does. An entry's first byte is the version of
  its encoding: 1, or 2 where a column is packed
  ([how a result is held](#what-the-server-and-the-browser-hold)), so a
  server that reads only the first, during an upgrade, asks the source for
  the others and shares the rest. An entry this release cannot read,
  whose seal does not open, or that holds a number that is not finite,
  which no result may, is a miss, and is removed.

**Limits.**

| Limit | Default |
| --- | --- |
| Rows of an unaggregated final stage without its own limit | 2,000 |
| Rows or groups of any result, native results included | 10,000 |
| Bytes of a result, as sent: each value's JSON text in UTF-8, counted in full (held in memory, at most about twice that) | 64 MB (`NOVI_QUERY_MAX_RESULT_MB`) |
| Time of a run, from when it starts: loading, resolving, compiling, executing, and reading rows (its waits for a turn do not count; they have their own limit) | 5 minutes (`NOVI_QUERY_TIMEOUT_SECONDS`) |
| Runs at once | 4 per person on each server, so 4 × N with N servers; a data source's statement limit, all servers together (below) |
| Runs preparing at once | 4 per person on each server: what a run does before it takes a place (below) |
| Waiting for a turn | Up to 15 seconds for all of a run's own waits together (preparation, a place, its result's first grant, a pending stop, its server current), then `rate-limited` with the reason; a result's waits to grow, while its statement runs, spend the same allowance ([Results held](#running-a-query)). Time it waits on another run's execution of its statement does not count, so a run that takes over a statement whose runner stopped has its own time to wait; nor does the time its driver takes to bring a connection, which is the run's own. A run waits only on the limit that is full: for its person's place in that person's queue (20), then for the source's place in the source's queue (50). A run in a source's queue holds its person's place, so one person holds at most 4 places in each server's queue. The source refuses new arrivals at 50. Runs already admitted may rejoin even a full queue. |

**How far past 50.** Each server admits at most the source's limit
plus 100 runs there, two lines of 50 beyond the statements that can
run. This counts each run once from its first request for a personal
or source place until its final release, even while it has given
back its source place. Refreshes and system work count too. A full
source refuses a new arrival with the busy message. A return keeps
its order, and work at another source has its own allowance. Lowering
the limit leaves existing admissions in place. The most that can
have been admitted is 1,100, at the highest setting of 1,000.

Measured at the gate alone, one account per run, each giving its
place back and then all asking again together (medians of seven
runs on Node 22, macOS arm64). Heap includes the leases and abort
controllers, measured after collection, excluding the rest of each
request. In the last row the limit fell before the returns.

| Limit at entry → return | Admitted | Queued on return | Admit all | Take or queue all returns | Heap with the line full |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 → 1 | 101 | 100 | 0.22 ms | 0.89 ms | 0.56 MB |
| 16 → 16 | 116 | 100 | 0.18 ms | 0.51 ms | 0.57 MB |
| 1,000 → 1,000 | 1,100 | 100 | 0.79 ms | 0.64 ms | 1.97 MB |
| 1,000 → 1 | 1,100 | 1,099 | 0.81 ms | 6.10 ms | 6.07 MB |

**Time stops while a run waits for a turn.** No run's time limit runs
while it waits for a turn: its person's turn to prepare, its person's
place or its source's, its result's first grant, a place to combine, or a
turn of one of its inputs. A result waiting to grow is not waiting for a
turn: its statement runs (Results held, above).

- Progress (`pipeline/progress.ts`) and the clock are independent.
  A run can be waiting for a pool turn or for room to grow with its
  time running. An offer of room leaves it waiting. The driver needs
  both a connection and room, and for a hosted statement the request
  must have gone to the host, before readers see it running.
- The time stops when a turn wait begins, for every run waiting
  on that execution (`ExecutionControl.pause` in
  `pipeline/executions.ts`). The runner publishes progress and clock
  changes together on the claim. A stopped clock has no deadline
  until it resumes (`deadline_at` is PostgreSQL's `infinity`).
  The claim still requires heartbeats. Waiting for a pool turn,
  a host apart or more room for rows has a finite deadline.
  A server waiting on the claim follows both changes when signalled
  or at its next poll. A run joining during a pause starts stopped.
  Each run resumes with the time it had left.
- A statement that starts after a wait has the time left from when it
  began to run.
- A question over several data sources stops while any of its inputs, or
  its combining step, waits for a turn. Each input starts with what is
  left of its question's time, and its own waits move its own.
- A wait still ends at once on its own limit (15 seconds, `queueWaitMs`), the
  person leaving (closing the run, or Stop), or the server stopping.

**Preparing in turns.** What a run does before it takes a place at its
data source (loading, judging a draft's card, resolving, authorizing,
compiling, and looking in the cache) is done in its person's turn
(`pipeline/turns.ts`, `PrepareTurns`): at most as many of one person's
runs prepare at once on a server as may hold a place, 4, whatever
requests they come in. The rest wait in that person's line, in order of
arrival, and nobody else waits in it.

- The turn is taken in the pipeline's own entry points (`runHeld`,
  `openDownload`, `compileOnly` in `pipeline/run.ts`) and ends when the
  run reaches its execution or ends, before it waits for a place. A
  route that runs through them takes part with nothing of its own: a
  question, a query, a dashboard's cards, value lists, downloads, and
  the SQL of a query. A route's own preparing for its runs together
  (loading a dashboard and its cards, judging a draft's filters, planning
  a filter's value lists) is done in a turn too, with `inTurn`.
- Where a request prepares one run before entering the pipeline,
  `startingRun` sets the same deadline the run will use for a place.
  This includes revision checks for a download or a window and
  planning the lists for a filter. Loading a dashboard for all its
  cards uses one turn of the dashboard's own. Each card's allowance
  starts with its own preparation, including judging a draft.
- A caller that prepares part of one run itself takes the turn with
  `takeTurn` and passes it on the run's environment
  (`RunEnvironment.turn`), and the run prepares in it and ends it: a
  draft's card is judged in the turn its run then prepares in. The checks
  that judge a card (`authorizeOnly`, `checkOnly`) take no turn, since
  they are called in one.
- A turn begins only once the server has seen to what else is waiting
  (a `setImmediate`). With the application database inside the process
  (PGlite), whose work never waits on anything outside it, one person's
  runs would otherwise prepare one after another without letting another
  request in; so a draft's cards, judged one turn at a time, let others
  in between them.
- A run that waits for its turn leaves the line when its request ends
  (the person stopped waiting) or the server stops. Its wait counts
  toward its 15 seconds of waiting, and the line holds at most 100 of a
  person's runs: past either, it is refused (`rate-limited`) with how many
  they have running and to try again.
- The system's work and refreshes of kept results take no person's turn.

A data source's **statement limit** is how many statements Novi runs on it
at once, all servers together: set by an administrator per source
(`statementLimit`, 1 to 1,000), or its engine's default
(`defaultStatementLimit`: 16, or fewer where the engine declares fewer). Where each
server reads its own copy of the data (a synced source: its engine
declares `statementLimitPerServer`), the limit holds on each server
instead, since dividing it would protect nothing they share. Work has
classes, and each takes places within the limit:

| Class | Runs | May hold, all servers together |
| --- | --- | --- |
| Questions | Everything people see in the app: questions, cards, value lists, refreshes of kept results | The whole limit |
| Downloads | Files of every row | The limit less the places kept for questions: a quarter of it, at least one (none for a limit of one) |
| Maintenance | Profiling, and a sync's reading of values that tell a column's type | One statement, within what downloads may hold; never the last place, so a source limited to one statement is not profiled |

A run whose class has no room waits while runs of other classes behind it
go ahead when theirs has. A source at its limit refuses with "This data
source is busy with other queries", and a person's runs past their own
limit with how many they have running. A person's limit is counted per
server: counting across servers would cost a database round trip per run,
and the source's limit already bounds the warehouse.

A result a limit cut carries `truncated`, and where its rows come in no
particular order, `someRows` ([Results](#results)).

**Downloads** (`pipeline/download.ts`) are authorized and filtered exactly
as running the same question, card, or query is. Most stream directly
from the driver; rows from an engine host arrive already written
([Engine hosts](#engine-hosts)), but for an Excel file, for the JSON lines
of SQL, whose keys are its columns' names, known once it runs, and for a
file whose columns are checked first. The PostgreSQL driver writes a CSV's rows from the
bytes the server sends (`postgres/csv-rows.ts`), once its first read has
told the columns' types: numbers, booleans, dates, and text that needs
no quotes are written as they come, and any other row from its values; a
file most of whose rows are such goes on by values. Lines of JSON, an Excel file, a
file with a column of any other type, and the drivers that only share
PostgreSQL's protocol go by values throughout. When a final SQL column
check is needed, batches wait encrypted in a private temporary file,
unlinked before its first write. If unlinking fails, the download is
refused before writing any values and the server tries to remove the
empty file again after closing it. Each batch is bound to the download
and its place in the file. Only after the check passes are the batches
read back, one at a time. The download holds its place until the file
closes, including on refusal, cancellation or shutdown. The driver byte
budget and a hard limit of 1 GiB on the sealed file both apply.
Exceeding either refuses the checked download before the first byte. See
[temporary storage for downloads](running.md#temporary-storage-for-downloads).
In the web app a
dashboard's card and the question page offer the same menu (Excel, CSV, the
chart's pictures, JSON lines; `useDownloadEntries`). Unless a file holds
the whole answer on screen, every limit that can end the file heads it, "Download up to
1,000,000 rows, 1 GB (64 MB a row), in 30 min", as the instance's
settings say them (`GET /api/v1/settings`, `limits`), and a
table cut short offers all its rows, as Excel. The question
page downloads a saved question by its route, and a draft as the query
it is. A download of a saved question names the revision the page shows,
and a card's names the dashboard's and its question's; the server
refuses it with `conflict` when one has changed, so what is downloaded
is what was on screen.

- `format` is `xlsx` (below), `csv` (RFC 4180, UTF-8 with a byte order
  mark) or `jsonl` (one object per row). Headings, including those of a
  report's attachment, and JSON keys use the labels on screen. Repeated labels take the
  first available suffix starting at `_2`, reserving all the original
  labels first. For example, `x, x, x_2` becomes `x, x_3, x_2`.
  The file is named after the question or the card's title.
- A table that reads on and that a person sorted downloads in the order on
  screen: the route takes its `sort` (and for SQL its answer's
  `sealedColumns`), and the file lists every row as the table's windows
  list them, made total by the result's key, refused where a window in
  that order would be (`compileOrdered`). Groups and totals stay the
  screen's: the file is the rows.
- Values are written as the data source gave them: numbers sent as digits
  stay those digits (never rounded through a double), text and times sent
  as text as written; a time sent as a number is written in ISO 8601.
- A CSV cell that would start a formula (`=`, `+`, `-`, `@`, a tab, or a
  carriage return) gets a leading `'`, unless it is a plain number.
- **An Excel file** (`pipeline/spreadsheet.ts`, ECMA-376) is a workbook of
  one sheet, named after the question or the card as Excel allows. Its
  header is bold and stays in view, and its columns are as wide as its
  first 100 rows need.

  | Value | Cell |
  | --- | --- |
  | A number of at most 15 significant digits, or one the source holds as a double | A number |
  | A longer decimal or whole number, or one with zeros before it | Text, digit for digit: Excel shows and keeps 15 |
  | A day, a time | A date with a format that shows it, a time to the millisecond (cut, not rounded) and on the report zone's clock, as on screen |
  | A time of day of whole milliseconds, without a zone | A fraction of a day with a format that shows it; any other is text |
  | A day or time outside 1900-03-01 to 9999-12-31 | Text, as in a CSV |
  | A boolean | A boolean |
  | Anything else | Text in the cell itself, so never a formula. A character XML refuses is escaped as the format says (`_x0001_`), and so is text that reads like such an escape |
  | Nothing | No cell |

  The sheet is compressed off the event loop as its rows are read, 64 KB at
  a time, and nothing of it is held beyond the text of the rows its widths
  are taken from. Its container is Novi's own (`platform/zip.ts`, over
  Node's zlib): Excel opens a sheet past 4 GB only where the entry's header,
  written before its size is known, says that 64-bit sizes may follow.
  Excel's limits (`EXCEL_LIMITS`) act as the download's own do: the file
  ends at 1,048,575 rows, or before a row with more than 32,767 characters
  or 253 line feeds in a cell, cut by `format`; more than 16,384 columns,
  or a heading no cell holds, are refused before it starts. Each says to
  take CSV. At a limit of the server's, which would end a CSV too, it is cut
  as a CSV is.
- Limits of their own: 1,000,000 rows (`NOVI_DOWNLOAD_MAX_ROWS`), about
  1 GB read, and 30 minutes (`NOVI_DOWNLOAD_TIMEOUT_SECONDS`) from its
  start to its client's reading of its last byte, not counting its waits
  for a turn. The driver is asked for one extra row. A report can attach
  a file ending exactly at the row limit if there are no more rows.
  A direct stream ends at the row or byte limit, and before a row of
  more than 64 MB, which is never taken in: no value is made into text
  longer than the runtime can hold. Only the row and time limits are
  settings. A download holds a
  place of the download class at its data source (and its person's) until
  its last row is read from it; the file is queued 64 KB at a time as its
  client reads, and is closed only once nothing of it waits to be read. A
  combined download's answer is held until then.
- **A file cut short says so beside itself, never in itself.** One that
  ends at a limit is a valid file of the answer's first rows, and holds
  nothing that is not a row. Its headers are sent before the server
  knows, so they name the download instead (`X-Novi-Download`), and how it
  ended is asked for by that id (`GET /api/v1/downloads/:id`): `whole`,
  `cut` with the limit that did it (`rows`; `bytes`, what a download
  reads; `value`, the next row past what one may hold; `format`, the next
  row past what the file's format holds, so another holds it), or `failed` with
  its error code, each with the rows the file holds (for one that failed,
  the rows written before it stopped, of which its reader may have
  fewer). It is recorded with the run before the file ends or breaks (the
  file waits for that row at most 10 seconds, and never for what
  extensions do at `afterRecord`), so
  whoever has read to there gets the answer at once, from any server, for
  as long as runs' records are kept. Until then, and for a download of anyone
  else's, an administrator asking included, the answer is `not-found` in
  one wording (`access/downloads.ts`). An agent and a public link's
  visitor download nothing, and are told of no one's.
- The web app asks as soon as the file has ended or broken, saves a file
  that ended without waiting for the answer, and says a cut one in one
  line under the answer it was downloaded from
  (`features/runs/downloads.tsx`): the file's name, how many rows it
  holds, that there are more, and what to do about the limit it met. A
  file that broke is not saved, so nobody takes a part for the file, and
  its line says that, why by the outcome's code, after how many rows, and
  what to do. While the server cannot answer (it is restarting), the page
  asks again for some 15 seconds. If how a file ended cannot be learned,
  that is said too; of one that broke, that the connection closed. What is
  said belongs to the answer the download was started from, not to a place
  on the page: it leaves with that answer (another run's is another
  answer), and where the answer has gone before the word comes, a toast
  says it and when the download was started, for a later file may have the
  same name.
- A report attaches a whole CSV or none: at any limit the attachment is
  refused, and the message says it could not be attached.
- A refusal before the file starts answers as any route does. After that a
  failure, the time limit, the server stopping, or a client that reads
  nothing for 30 seconds breaks the stream, so the file is not taken for
  whole, and everything the download holds is given back. A script sees
  its connection close before the answer's end (an error in any HTTP
  client: `curl` exits with a code other than 0), keeps or drops what it
  has, and can ask why by the download's id: `query-timeout`,
  `datasource-unavailable`, `query-cancelled` (stopped, by a server
  restarting among others), or another of Novi's codes. A server that was
  killed records nothing, and the answer stays `not-found`. Closing the
  connection cancels the statement.

**Errors.** A failed run returns one of Novi's error codes and a message a
person can act on, with the paths of any resolve problems. The database's
own error text is shown only to people who may write native queries on
that source, and with it, where the engine names one, the place in the
question's text it failed at (`details.position`, an index into the text
as written, found from the engine's place in the statement it ran:
PostgreSQL's and Redshift's character, ClickHouse's byte, BigQuery's line and column; SQLite, DuckDB,
and MySQL name none, and SQL Server a line, which is not shown). A problem Novi finds in a template is placed the
same way (`text[N]`). Why a source could not be reached (its host, port, database,
or file) is shown only to administrators; everyone else reads that Novi
could not reach the data source and to ask an administrator. Diagnostics
are given only after every table that was found is authorized.

### Several servers

In PostgreSQL mode any number of servers share one application database,
and nothing else: no message bus, no cache server. What they share of
query work is rows in that database.

| What | Where | Held while |
| --- | --- | --- |
| Each server that is up | `servers`, a row its heartbeat renews every 2 seconds | Its row is current: it lasts 10 seconds unless renewed, a server that stops deletes it at once, and the next round of any server deletes one that lapsed |
| Its part of each source's limit | `source_shares`, by class of work | Its row in `servers` is |
| The statements it runs for everyone | `shared_executions`, one claim per statement | Its row is, and the claim's lease lasts (renewed after each heartbeat, never past the run's deadline and a lease; the deadline moves with the run's as it waits for a place) |
| Its runs waiting on another server's statement | `execution_waiters` | Its row is |
| Results for every server | `stored_results` and their chunks ([Cache](#running-a-query)) | Until they expire or are evicted |
| Synced sources' copies | Files in `NOVI_SYNC_DIR`, which every server must share ([Synced sources](#synced-sources)) | The source is; a server that cannot find a copy refuses its questions and syncs, saying so |

A server learns that something changed by `LISTEN`, on a connection of its
own, and also looks on its own: every second while it waits, five times a
second while its signals do not arrive (the connection is lost).
A signal says only "look again", so a lost one delays a waiter and never
strands it.

**Heartbeat.** The heartbeat is one statement on a connection of its own,
on a timer of its own: it waits for no request, no rebalance, and no lock.
What follows it (renewing claims' leases, dividing places again, deleting
the rows of servers that died) runs on the pool, on its own.

- A server counts itself **current** from when its last good heartbeat was
  *sent* until 6 seconds later, measured on both its monotonic clock and
  its wall clock: a process that was suspended (a paused virtual machine)
  may find its monotonic clock stood still while time passed. A rebalance
  also reads the database's clock in its transaction, and a server whose
  row has lapsed by it is not current until a heartbeat succeeds. A server
  that is not current starts nothing beyond what it runs.
- A heartbeat that finds its row gone writes it again, and the server
  holds nothing at any source (its rows went with the old one) before it
  counts as current; the rebalance after the heartbeat writes what it
  holds.
- **A server whose pool cannot serve gives up what it holds.** Its
  heartbeat goes on while every connection of its pool is held, so the
  heartbeat alone does not show the server can keep what it holds. When
  the database has answered none of the statements that follow its
  heartbeats for a lease (10 seconds), the heartbeat deletes the server's
  own row instead of renewing it: its places and claims go to the others,
  as a dead server's would, and it is not current. Once its pool is
  answered again it rejoins. A server that did not run for a lease (its
  process or machine paused, asleep, or starved of the processor) gives
  up the same way when it runs again; its log says which of the two
  happened, and what to look for. Meanwhile readiness answers not ready (it
  waits 2 seconds for the database), and a request that cannot have a
  connection is answered `unavailable`, "try again", not as a failure of
  the server.

**Stopping.** On `SIGTERM` or `SIGINT` a server, in this order:

0. Answers not ready at once, and serves as before for
   `NOVI_STOP_NOT_READY_SECONDS` (2 in PostgreSQL mode, 0 in embedded
   mode), so a load balancer sends people to the other servers first.
1. Cancels every run and download, so their streams end: a run with
   `query-cancelled` and a message saying the server is restarting and to
   run it again (an agent's tool says the same words); a download's
   connection closes before its file's end, so
   the file never looks complete. Runs that arrive later are refused
   (`unavailable`).
2. Closes its listener: each connection closes as its stream ends, and any
   still open after 2 seconds is closed.
3. Gives up its claims (a waiter on another server claims the statement and
   runs it), gives back its places once its statements have ended (at most
   3 seconds), and deletes its row. A statement whose stop is not settled
   by then (one the engine cannot confirm stopped, on an engine with no
   time limit of its own) keeps no place once its server is gone: the
   server says so in its log, and the engine may run it beside the
   statements of others until it notices its request closed, as with a
   server that dies.

It ends within 8 seconds of step 1. The server closes the pools and
their engine hosts. A host that loses the server exits on its own.

**Limits.** A server takes places at a source only where the parts the
servers that are up hold together stay within the limit: each server
writes only its own part, inside a transaction (read committed, whatever
the database's default) holding the source's advisory lock, after reading
the others'. Waiting for the lock is limited to 2 seconds; a rebalance
that waits longer is given up and tried again a poll interval later.

- **Changing the limit.** The gate keeps the limit with the data
  source's revision, even between runs. A save pauses new dispatches
  at that source, including unused grants. Statements already sent
  finish. A reader whose grant needs checking takes its original
  position again. A raise wakes the readers that can use it.
  A round that began after the server was told of a saved revision and
  reads an earlier one shows that the database lost it: the server goes
  by what the database says.
- **Saving across servers.** A pending limit has its own key in
  `settings` (`source-limit-change/` and an id). Every live server
  pauses that source before acknowledging, including for a copy
  whose places it divides alone. Servers check at startup, on
  `novi_limits` and after heartbeats. The writer removes the key
  in the transaction that saves the limit. After one lease another
  server can discard an unfinished change, and a writer without
  its key cannot commit. On seeing the key gone a server reads the
  saved revision before resuming. A shared place must come from a
  division at least that recent. A server rejoining checks all
  sources, since a whole change could have passed while it was out.
- **The division.** Each server computes which classes have room
  within their caps, assigning places one at a time to the server
  holding fewest, then by longest wait. Within a class the oldest
  eligible request goes first, even if its server already holds more
  than an equal share. Only the first eligible request on each server
  is published. Where several servers compete for a class, each round
  settles one free place in that class and the next round compares
  the updated heads. There can be an extra database round trip for
  each contested place.
- **Order.** On one server a counter orders arrivals. Across servers
  the comparison uses the arrivals visible under the lock, translated
  from each server's elapsed time to the database clock in whole
  milliseconds. The server id breaks ties. A run waiting for a pool
  turn, a host or a first grant of room gives up its place. Once it
  can use one again it asks with its original arrival time. A grant
  already made before the return was visible stands, subject to
  checking the saved limit before dispatch.
- **Giving back.** A server keeps the places its statements use.
  When another server wants more or a local run waits, a statement
  ending starts a round before that place is reused. A place left
  idle is given back after 100 ms.
- **A row says what its server's runs want.** A server divides one source
  one round at a time. A run that arrives or leaves while a round is under
  way starts another as soon as that one commits, and a server stops
  dividing a source only once a round has removed its rows there. So no
  row is left wanting places its server will not take, which would keep
  them from every other server.
- **The snapshot.** A rebalance takes what its server runs, once it holds
  the lock, as the least its row may say; from then until the commit is
  known, its server starts nothing beyond what ran then. So what a
  server's row says it holds is never less than what it runs when the row
  is committed.
- **The gate** is told whenever what any class may use changes.
- **The guarantee:** the statements Novi runs on a source at once never
  exceed its limit, except (a) statements of a server whose row lapsed
  (it died, was suspended, lost the database, or could not use its pool,
  for 10 seconds), which are
  no longer counted and may run on in the engine until it notices;
  (b) after an administrator lowers the limit, statements already running;
  and (c) after the database loses its last moments (below).
  A server starts nothing once its last good heartbeat was sent 6 seconds
  ago, by either clock. A server frozen inside a rebalance holds the
  source's lock until the database ends its idle transaction (5 seconds,
  [With PostgreSQL](running.md#with-postgresql)); meanwhile the other
  servers keep what they hold, their heartbeats go on, and a run that needs
  a new place at that source waits.
- **How fast places move.** The division serves the longest-waiting
  server first, and a server that wants more than it holds tells the
  others at once, so a server holding a place divides again as each of
  its statements ends. With three servers each asking one 20 ms question
  after another on a source limited to one or two statements, at the
  timings Novi ships with, no run is refused, and while a run waits for a
  place the other servers start at most a few statements (two or three
  with one person asking on each server, six to nine with three, in the
  tests on PGlite and on PostgreSQL) and its server's heartbeat comes at
  most once or twice. A signal that is lost (`NOTIFY` reaches only a server
  listening when it is sent) delays a place by at most a heartbeat, when
  the server holding it divides again.
- **The price of strict order.** At a limit of one, every statement moves
  the place to another server: a round and a signal of the giver's, and a
  round of the taker's, each a few round trips to the application
  database. Against statements of a few tens of milliseconds that is much
  of what the source could run; it is not a fault. The tests print it
  beside the same people on one server, which needs no division.
- Places follow demand: a server holds none at a source it does not use,
  so one busy server may use the whole limit, and a limit smaller than
  the number of servers is shared by the servers that want it.

**One statement, once.** Before executing, a server claims the statement's
key (a keyed digest of the cache key) in `shared_executions`. The first
claim runs it; a server that does not get the claim waits for the outcome
instead, and claims the statement itself if the claim is given up or its
lease lapses (its server died, or stopped renewing it). A server that wins
the claim of a statement whose source caches looks the result up once
more first: another server may have kept it since. Where one has, it gives
its claim up: the servers waiting on it look for themselves, one after
another, and a Refresh, there or here, executes the statement. The runner
stores the result for the waiters (as a cached entry when the source
caches, else kept for 1 minute for them alone) and marks the claim done in
one transaction, only while its token still holds the claim; a runner whose
claim was taken over gives its result to its own runs and stores it
nowhere. Or it marks the claim failed with its error, which every waiter
gets. A claim whose run was refused for a reason of its own is given up,
not failed, and another run claims it. What the claim's runs learned
about the statement's room (`reserved`: a run could not have its room
once the statement had started) is written to the claim when it is
learned, before its run asks its source again, and stays with the key
when the claim is given up (kept as
`abandoned`, which any server may claim) or its lease lapses: the server
that claims the statement next starts with its whole limit. A claim that
ends with an outcome, or whose statement finished with nobody else
waiting for its result, ends it; a claim given up and never claimed
again is removed after an hour.

- **Cancelling.** A run that leaves stops only its own wait. When the last
  run on the runner's server leaves, the runner asks whether any other
  server has a waiter row, and again whenever told one left; it cancels
  the statement once none does. When it cannot tell (the database does
  not answer), it finishes: a finished result is worth more than a
  cancelled one.
- **A runner that dies** holds its claim for at most a lease (10
  seconds); then a waiting server claims the statement and runs it again.
- A run that begins waiting in the moment an execution ends, when the
  source does not cache, may run the statement again.

**A database that lost its last moments.** A standby that took over while
it was behind lacks the last transactions the servers were told are
saved, while the servers live on. What they hold and what the database
says then differ. Restarting the servers one after another ends every
case but the last, which ends by itself:

| Lost | What can happen | Without a restart |
| --- | --- | --- |
| That a server took places | Others take them too: up to twice the limit runs on the source | New statements keep to the limit again within a few rounds of the servers there; those running go on to their end |
| That a server gave places back | They are kept from the others | Until that server uses the source again |
| A new statement limit | Statements started by it are more than the database's limit allows, or fewer | The next round goes by what the database says. What a server refuses before it asks for a place (upkeep at a limit of one, a queue that is full), and a synced copy's places, may go by the lost limit on |
| A new statement limit, and another saved since | Both have the same revision, so a server that knew the first passes over the second there | As the line above |
| A claim | Another server runs the same statement beside the first, whose result goes to its own runs and is not kept | Until the statement ends |
| The claim a run waits for | The run may be given how an earlier one ended, its result or its error, even after a Refresh | The next run asks anew |
| How a claim ended | Runs that ask for the statement wait for one nobody runs | Until a lease (10 seconds) after its run's time is up, or after the server that made it last held any claim: it renews every open claim in its name. One whose run waited there with its clock stopped has only the second end |
| That a run stopped waiting for another server's statement | The statement is not stopped when nobody waits for it any more | Until that server waits for the same statement again |
| A result that was kept | The one before it is served again, with the time it was computed | Until it expires, or somebody presses Refresh |

A server makes a round of each source it uses after a heartbeat (every 2
seconds), once the work after the one before has ended.

What people saved in those moments is lost with them. A standby PostgreSQL
waits for (`synchronous_standby_names`, with `synchronous_commit` on, its
default) lacks none of it, if it is the one that takes over.

**Staleness.** A result is served from where it is kept until its
expiry, never after it; an entry in demand is recomputed in the last
tenth of its lifetime, before it expires ([Cache](#running-a-query)). A
copy in a server's memory is served only while it is the entry the
database holds, so a refresh anywhere replaces it everywhere; when the
database cannot be asked, the copy is served until its own expiry.

Relative periods ("the previous 30 days", "this week") are instants on
their unit's boundaries, computed from the request's one "now", so two
people asking a moment apart get the same statement, and share an
execution and an entry, until the unit turns. A time a person gave, and
`now()`, are kept exact.

### Questions over several data sources

Built: a question whose joins read another data source is built in the
builder and by an agent, runs, is saved, put on a dashboard, listed, and
judged as below.

**What a person can do.** In the builder, join a table or a saved
question of another data source they may query, exactly as they join one
of the same source; then filter, summarize, sort, limit, chart, save, and
put the question on a dashboard. Nothing on the page is new but the data
source's name where it is not the question's ("Orders with Campaigns from
Marketing"), and, when the inputs are too large to combine, one sentence
that says which, how large, and what to do. Grafana joins the results of
several queries on its server under a cap on what goes in; Novi does the
same, in an embedded engine, with every access rule of each source intact.

**In the query model.**

```jsonc
{
  "type": "structured",
  "version": 1,
  "datasourceId": "0193…shop",
  "source": { "type": "table", "schema": "public", "table": "orders" },
  "stages": [{
    "joins": [{
      "alias": "campaigns",
      "source": { "type": "table", "datasourceId": "0193…marketing", "schema": "ads", "table": "campaigns" },
      "strategy": "left",
      "on": { "type": "call", "fn": "=", "args": [
        { "type": "column", "name": "campaign_id" },
        { "type": "column", "name": "id", "join": "campaigns" }] }
    }],
    "breakouts": [{ "name": "name", "expr": { "type": "column", "name": "name", "join": "campaigns" } }],
    "aggregations": [{ "name": "sum_total", "expr": { "type": "call", "fn": "sum", "args": [{ "type": "column", "name": "total" }] } }]
  }]
}
```

- A join's table names its data source (`datasourceId`) when it is not
  the question's, and only then: naming the question's own is refused, so
  a question has one way to be written, and a question of one data source
  is the document it is today (`core`'s `joinSourceSchema`).
- The question's own `source` never names one: a question's data source
  is that of what it reads first. A question whose source is a saved
  question is of that question's data source; one whose `datasourceId`
  says otherwise is refused.
- A saved question that is joined names no data source: it is of its
  own, which the server reads from the question when it runs, so a
  question built on another follows it wherever it reads.
- The version stays 1. A release that does not know `datasourceId` on a
  join's table refuses a query that has it, as one saved by a newer
  version (the schema is strict), as it does `language` on a native
  query; every query saved before is unchanged.
- The library learns of other data sources from its metadata:
  `MetadataProvider.source(id)` gives another data source's name and its
  tables as the person may see them, and `question(id)` says which data
  source a saved question is of. A provider without them knows no other
  data source, and a join of one does not resolve.
- Everything else reads as it does: a joined column is
  `{ "type": "column", "name", "join": alias }`, and foreign keys are
  followed from the first stage's source (`via`), which is of the
  question's data source.
- The field a column comes from (`FieldOrigin`) names its data source
  (`datasourceId`) where it is not the question's: a column of another
  source's table, or of a question of another source, as the question
  reading it sees it. A key leads within its own data source, so the
  builder never follows one, or proposes one as a join's condition,
  from another source's data, though a table of the question's own has
  its name; and two fields are the same only on the same data source.

**How a question is planned.** `plan(graph)` in `@novi/query` takes the
question resolved with the saved questions it is built on, and says how it
runs. The server runs what it says; neither the server nor the web app
plans.

- **One data source.** Where every table the question reads, and every
  question it is built on at any depth, is of one data source, the plan
  is "one source, as it is": the one statement it compiles to today, byte
  for byte. A test holds this for every query of the compiler's corpus.
- **Combined.** Otherwise the plan is a list of *inputs*, each an ordinary
  structured query on its own data source, and *the rest* of the question
  over their answers.

| Input | Its query |
| --- | --- |
| The first | The question's source, with the stages before the first stage that joins another data source, and in that stage the joins before its first join of another data source (all of the question's own) |
| Each other join | Its table or saved question |
| A saved question that is itself combined | None of its own: its inputs are inputs, and its body is part of the rest |

Each input's query holds only the columns the rest reads of it (its
outputs, where a stage lists none, are listed in the rest) and the filters
of the question that may move into it without changing the answer. Two
inputs that are the same query of the same data source are one. The rest
is the question from the first join of another data source on, each input
read as a saved question (`input:1`, `input:2`, …), and each combined
saved question it is built on read whole, its own rest beside it
(`QueryPlan.questions`). An input built on SQL binds the SQL question's
columns at its data source. The rest reads the resulting table by the
aliases assigned when loading that very input (`i1.c0`, `i1.c1`, …).
A filter moves whole, and only as follows:

| A filter that reads | Moves into | Only where |
| --- | --- | --- |
| Columns of the first input alone (its own, its joins before the split, and those reached through its keys) | The first input | Every join of the stage from the split on is `inner` or `left`: a `right` or `full` join adds rows whose first-input columns are missing, which the filter judges after the join |
| Columns of one joined input alone | That input | Its join is `inner` or `right`, and every join after it in the stage is `inner` or `left`: under a `left` join, an input row whose matches the filter drops is kept with missing columns instead of dropped |
| Columns of several inputs, a custom column, a constant alone, or a function the input's engine does not run | Nowhere | It stays in the rest |
| Text where either engine judges it otherwise than the shared rules | Nowhere | It stays in the rest |

The last row keeps the answer from depending on the planner. Each dialect
declares where it departs from the rules every engine shares (R6:
`Dialect.departures`, from core's `TextDeparture`); a filter that orders
text (`<`, `between`) does not move where either engine declares
`text-order`, one that compares text for equality or matches it
(`=`, `in`, `is empty`, `contains`, `length`) where either declares
`text-equality`, and one that maps or folds case (`lower`, `upper`, a
match ignoring case) where either declares `case`:

| Engine | Declares | Why |
| --- | --- | --- |
| PostgreSQL | `text-order`, `case` | Its database's collation and character tables |
| Redshift | `text-order`, `text-equality`, `case` | Its collation: trailing spaces, `CASE_INSENSITIVE` databases |
| SQL Server | `text-order`, `text-equality`, `case` | Trailing blanks are not compared; characters past U+FFFF sort by their UTF-16 halves, and keep their case |
| Databricks | `text-order`, `text-equality` | A hand-written question's column may have a collation its result does not name |
| MySQL, MariaDB | `case` | Unicode 9.0 and 5.2 case tables |
| InfluxDB | `case` | The 56 letters whose case arrived in Unicode 17 |
| SQLite, DuckDB, ClickHouse, BigQuery, Snowflake, Trino, Amazon Athena | None | |

So a filter of equal text, the most common, moves on every engine but
Redshift, Databricks, and SQL Server. The tests of `plan.test.ts` hold every join kind with a filter
on each side over rows on which moving it would change the answer, and
show the filter moved exactly where the rows answer alike.

- **Functions.** What runs at a data source is checked against its
  engine's functions, as today; what runs where data sources are combined
  (from the split on) against the combining engine's
  (`ResolveOptions.combines`), with its own words ("… cannot be computed
  where data sources are combined").
  A question built on a combined one is combined from its start, and one
  that joins it from that join on, however many saved questions are
  between (`QuestionInfo.combined`). The server knows it of a question
  once planned (`isCombined`); the browser, which holds the saved
  questions and not every table under them, is told the same of them as
  they are saved (`combinedQuestions`), so it reads a saved question with
  every one it is built on.
- **Time.** Every input runs in the question's report zone and week
  start, each reading times stored without a zone in its own source's
  zone. The rest reads such times in one zone: where it computes with such
  times of inputs whose sources' zones differ, the question is refused,
  naming both sources and saying to group or filter those times in a
  question of their own first; one only passed through to the answer is
  loaded as the instant its source's zone makes of it, as a result reads
  it, and never refused. How the rest uses each column of each input is
  the plan's (`PlannedInput.uses`: `passed`, `floored`, or `exact`).
- **Order.** A step that neither groups nor sorts keeps the order of a
  sorted step before it (`ResolvedStage.someRows`). Where that step is the
  split, the first input carries each row's position as it arrived, a
  column counted against the cap, and the rest sorts by it; nowhere else
  is a position carried.
- **Names.** The rest keeps every name of the question: a column the
  first input reads through a join or keys is read by its name in the
  input's answer (`alias__name`, `key__name`), which is its name in the
  question's answer, so the rest's outputs are the question's, name for
  name. None of these names is written into the combining statement: the
  compiler reads each input from a table it names `i1`, `i2`, … by
  position (`c0`, `c1`, …), as it reads a question in SQL today, so no
  name a database or a person wrote reaches it, and every value in it is
  bound.
- **An enum's order.** Every engine reads an enum, and every other type
  it offers as text, as its text for every operation but equality
  (`Dialect.storedText`), so a question of one source already sorts and
  compares one by its text, as the rest does: no column is ordered
  otherwise at its source, and none is refused for it.
- **The sentence** names the data source of each join that is not the
  question's. **Drills** are questions: each the library offers of a
  combined question is planned as it is, and the tests hold that each
  plans. The **`join-repeats-rows` warning** reads the joined table's key
  from its own source's metadata.

**Where each part runs.**

| Part | Runs at | As |
| --- | --- | --- |
| Each input | Its data source, through the pipeline | The person: authorized with the question, its row policies in its own statement, a place at its source's limit and at the person's while its statement runs, the cache and shared executions under its own key, within the run's time. Planning the question is its run's preparing, in the run's turn ([Running a query](#running-a-query), "Preparing in turns"); looking each input up in the cache takes a turn of the person's of its own, and waiting for its place, running it, and combining take none. At most `perUser` of one run's inputs run at once (all, for the system's work): more would only wait on each other. One that fails fails the question, naming it. Its values are held among the server's held results (`memory.ts`) from when they arrive until they are loaded, growing as any result's, each counted at the larger of its bytes as sent and what it costs held (below). |
| The rest | The combining engine, in an in-memory database made for the run | Nothing else is in it, and nothing outside is reachable from it: no file, no network, no extension installed or loaded, its settings locked once it is open. Its memory and threads are bounded on their own (`NOVI_COMBINE_MEMORY_MB`, 256 MB, two threads), beside the server's held results rather than among them, so at most `NOVI_COMBINE_AT_ONCE` times that. A step that needs more, loading its inputs or combining them, is refused, never spilled to a file: "Combining these data sources needs more memory than Novi gives one question. Filter or summarize the largest of them in a question of its own first, then combine that." Its answer takes its first grant once its inputs' values are given back, and grows as any result's. It is dropped when the run ends, fails, or is stopped. |

No place is held while another is waited for: every input has given back
its place at its source and at the person's limit before the place to
combine is asked, so a person whose limit is one runs a question of three
inputs to its end, and two such runs at once both end.

The pipeline gains one phase, **plan**, between prepare and compile. Load
decides, for each data source the question reads, whether the person may
use it before it is looked for; resolve reads every saved question by id
from the database, whatever its source; authorize decides the whole graph
at once, before anything runs; compile writes each input in its source's
dialect and the rest in the combining engine's; cache, execute, normalize,
and record follow, as below. What combines is the DuckDB engine's own
declaration (`EngineDefinition.combines`, from its driver's folder, beside
the dialect the rest is written in), registered once: the server reads
"the engine that combines" and names none. A build without one refuses a
combined question: "This server cannot combine data sources."

Each input's values are kept as its driver handed them over, never
through a result's encodings (`keep`, in the connectors), and loaded
column by column through the combining engine's appender, in its types,
each chosen to hold every value of the column exactly:

| An input's column | Loaded as | Refused |
| --- | --- | --- |
| Whole number | `BIGINT` where every value fits, `HUGEINT` (128 bits) otherwise | Past 128 bits |
| Decimal | `DECIMAL(18, s)` where every value fits, `DECIMAL(38, s)` otherwise, `s` the most places its values have | Past 38 digits |
| Double | `DOUBLE`; one that is not finite is missing, as everywhere | |
| Text | `VARCHAR` as given, blanks and case kept | |
| True or false | `BOOLEAN` | |
| Date | `DATE` | |
| Date and time, an instant | `TIMESTAMPTZ`, floored to the microsecond | Where it had digits finer than a microsecond and the rest uses it `exact` |
| Date and time without a zone | `TIMESTAMP`, its wall clock, floored likewise; an instant where only passed on from a source whose zone is not the rest's | As above; where the rest computes with it and its source's zone is not another such column's |
| Time of day | `TIME`, floored likewise | As above |
| Binary | Its placeholder text, as a result shows it (`<12 bytes>`) | |
| Anything else (JSON, an identifier, a list) | Its text, passed through, never compared | |

Across inputs the builder considers whole numbers, text, flags, days and
times, each with its own kind. A source declares whether loading a type
keeps equal and unequal keys apart, loses that distinction, or keeps it
if every present value passes a named check. An estimate allows a
checkable key. The plan traces each comparison back to the input columns
it needs, including through saved questions. Other columns need no check.

Each input runs its checks as it reads the rows. Where decoding could
lose information the same statement supplies evidence before that loss.
DuckDB's text is decoded from its bytes with a decoder that keeps a
leading U+FEFF, wherever it is read: in a result, within a list or a
struct, from the combining database, in the names of a catalog, in the
preview of an uploaded file and the parts of a split table.
SQLite checks text against the original bytes, flags for 0 or 1, days
for a date alone or a fixed midnight suffix and integers for whole numbers. Counts of seconds and
milliseconds must be whole. A DATE column set to read those counts
supplies an instant, even when the counts include a time of day.
Both inputs must use one [time format](extending.md#stored-column-comparisons)
throughout so an equal reading identifies exactly one stored spelling.
An input with no value in the column, readable or not, shows none, so
only this comparison is left out for it: the join then keeps the other
side's rows without a match.
MariaDB checks the number behind a flag.
ClickHouse marks valid UTF-8 before converting its answer to JSON so
malformed bytes cannot pass as a real replacement character. The mark is
Novi's and is not charged to the limit on an input's bytes: the dialect
declares its size (`TransferCheck.marker`), the driver may read as much
more as the rows asked for can be marked with (`transportBytes`), and the
keeper takes each mark off and counts the text alone.

A verdict belongs to one column of one input. The ordered checks are
part of the statement cache key. A failed or absent required check
leaves the column without an exact key type. A value lost during loading
also ends the guarantee, even for a type that needs no check.

The rest is resolved and compiled again using the loaded types and the
combining engine's comparison groups. The same checks apply through
saved inputs, later stages and another join back to the first source.
No extra column is transferred for a key.

A value the column's type cannot hold (a date that is no day: a 13th
month, 30 February, an hour of 25, a 60th second; a time of day may be
24:00:00 exactly) refuses the question when it is kept, before the
combining engine sees it, naming the column and its input and never the
value: "Visits from Shop copy: seen_at holds a value that is no date and
time: a month, a day, or an hour past its last. Correct it at its data
source, or filter it out, to combine it with other data." One the driver
handed over that is not of the column's type is missing, and the column
says so, as a result does. The tables are `i1`, `i2`, … and their columns `c0`, `c1`, …, with
an input's position after its columns where the rest keeps its order:
names the combiner checks and writes itself, never one a database or a
person wrote. The only statements besides the rest are the tables'
definitions, from those names and the types above.

Two columns the rest compares whose types do not compare are refused in
the library's words when the question is checked, never cast.

Times are floored, not kept to the nanosecond, because DuckDB 2.0.1's
`TIMESTAMP_NS` keeps nine digits through equality, order, and interval
arithmetic, but its `date_trunc` and `time_bucket` round to the
microsecond first (00:00:59.9999999 falls in the next minute), and its
cast to `TIMESTAMP` rounds too. Flooring changes no bucket of a
microsecond or coarser, and no comparison with a constant, which Novi
writes as a half-open range of whole milliseconds for a time finer than
milliseconds; its least and greatest value, shown to the millisecond, are
the same. Where a column's values had digits finer than a microsecond and
the rest groups or sorts by it as it is, counts its distinct values,
compares it with another column, or does anything else with it (`exact`),
the question is refused, saying to group or filter it at its source
first; passed through, it is shown as one source shows it.

**The cap.** Grafana bounds the cells that go into a join of query
results, 100,000 by default, and refuses past it. Here:

| Limit | |
| --- | --- |
| What goes in | The values (rows times columns, a carried position counted as a column) all inputs of one run hand to the rest, together, each input once: 100,000 by default (`NOVI_COMBINE_MAX_VALUES`), at most a ceiling the server holds when it starts (5,000,000, set from measured times and memory: at it, two inputs of PostgreSQL or ClickHouse take 1.6 to 2.3 s and 170 to 260 MB a run, two at once about half a gigabyte; a million takes 0.4 s and 50 MB; twenty million took 7 to 9 s and 790 MB with every limit raised, and cannot be reached while one result holds 64 MB), shown with the limits the settings page shows (`limits.combineValues`). |
| Past it | The run is refused, never cut: a join over part of an input is a wrong answer shown as a right one. Each input asks its source for at most ⌊cap ÷ its columns⌋ + 1 rows, so its statement ends at the cap; rows are counted across inputs as they arrive, and when the total passes the cap the run leaves every input's execution, whose statement is stopped at its source once no other run waits on it. Nothing of a refused run is kept: an input stopped or cut is not cached, nor is a combined answer, and every hold is given back. |
| The refusal | `query-too-large`, in core's words (`combinedTooLargeMessage`): "Orders has more than 100,000 values to combine. Filter it, use fewer of its columns, or summarize it in a question of its own first; or ask an administrator to raise the limit." Inputs that pass it only together: "Orders and Campaigns from Marketing have more than 100,000 values to combine together: 62,000 and at least 41,000. Filter one of them, use fewer of its columns, or summarize it in a question of its own first; or ask an administrator to raise the limit." Its `details` hold the limit and, for each input, its name, its data source's where it is not the question's, the values counted, and whether it ended. |
| What comes out | A result like any other: the row limit, the size limit, and "in no particular order" hold as for every question. No second cap. |
| Time | The run's one time limit covers its inputs and the combining. Its waits for a turn (an input's, for a place or room for its values; the combining step's, for a place or room for its answer) stop its time as any run's do: while any of them waits, the run's time is not counted, and each input starts with what is left. No second timer. |
| Inputs | At most 16 for one question (`MAX_INPUTS` in the query library), each a statement at its source and a place of the person's while it runs; identical reads are one input. A question planned with more is refused when it is checked, in the library's words (`tooManyInputs`): "This question combines 17 reads of its data sources, more than the 16 Novi combines in one question. Join the tables of one data source together in a question of that source first, then join that question here." Below it, one run reads at most 32 saved questions and 256 tables, repeats counted, as any run. |
| Combining steps at once | At most `NOVI_COMBINE_AT_ONCE` (2) on each server, each within `NOVI_COMBINE_MEMORY_MB` and two threads, set from the same measures. A place is a person's, as a place at a source is: one person (counted as their runs are; the system's work as one more person) holds at most every place but one, and at least one, so two tabs of one person never hold them all. Each person waits in a line of their own, and a free place goes to the people waiting in turn, not to the oldest request; the lines hold what a source's lines hold (50 runs in all, 20 of one person's, `RunLimits.queueLength` and `userQueueLength`), and a run past either is refused at once. A run waits within its wait for a turn, then is refused with `rate-limited`: "You already have a question combining data sources on this server. Wait for it to finish, or close a dashboard or tab you no longer need, then try again." where the person holds their share or fills their line, and "The server is busy combining data sources for other questions. Try again in a moment." only where others hold the places. |

**Memory counted and memory held.** A kept value is counted at the
larger of its bytes as sent (`valueBytes`, as a result's) and what it
costs held (`heldBytes`: its slot, a string's header, and its characters
at a byte each), so what the server counts holds in real memory within
the factor it states for a result: about the count, at most twice it.
Measured for a million and five million kept values of one column, the
process's heap after keeping against the count:

| Kept | Held ÷ counted | The process's peak while keeping (batches read included) ÷ counted |
| --- | --- | --- |
| Whole numbers (kept as their digits) | 1.08 | 1.6 to 2.0 |
| Doubles | 0.44 | 1.3 to 1.6 |
| Text of 20 characters | 1.09 to 1.12 | 1.4 to 1.6 |
| Text of 20 characters past Latin-1 (two bytes each) | 1.36 | 2.0 |
| Text of 200 characters | 1.02 | 1.2 to 1.3 |

A combined download's answer is held the same way: each value as the
combining step sent it (a whole number as its digits, binary as the text
that stands for it), a column at a time, counted as kept values are.
Measured for a million rows, the heap after holding against the count:

| Held, a row | Held ÷ counted | The process's peak while holding ÷ counted |
| --- | --- | --- |
| One true or false | 1.33 | 4.9 |
| One whole number | 1.08 | 1.9 |
| Six short texts (up to 8 characters) | 1.08 | 1.8 |
| One double | 0.44 | 1.2 |
| Text of 20 characters | 1.10 | 1.5 |
| Text of 20 characters past Latin-1 | 1.34 | 1.8 |
| Text of 200 characters | 1.02 | 1.3 |

The peak for one true or false a row is the batches read while holding,
beside 8 MB held.

- An input is a statement like any: its key holds its source, the
  source's settings version and metadata generation, its text and bound
  values, each row policy as applied, the zones, its row bound, and that
  its values are kept for combining. It is kept only when it ended within
  its bound, for its source's cache lifetime (a synced source's too), and shared by every run whose
  input is the same statement, whichever question it is for, on this
  server or another (claimed as any statement is).
- The combined answer is not kept: a run combines again over its inputs,
  most of them from the cache, each within its own source's lifetime, and
  nothing of it outlives a change of any of its sources. It is as old as
  its oldest input, which may stand beside one read now: `computedAt` is
  that input's, and `fromCache` says that any was kept, so a person and an
  agent are told as of a kept answer. Its run is recorded with
  `cache_hit` where the cache answered every input, or where it joined
  another run's execution, as any run is. Its key holds the rest's
  statement and values, the combining limits, and each input's key in order: identical combined
  runs on one server share one execution, and one person's goes to
  another only where every input's statement and bound values are the
  same for both, row policies included.
- Across servers, inputs are shared, not the combining step: each
  server combines for its own runs. A server stopped while an input runs
  gives that input's claim up (killed, its claim lapses with its lease),
  and a run waiting on another server takes it over; stopped or killed
  while it combines, its own runs end at once, and no other server waits
  on it. `pnpm several-servers --only combined` checks both with real
  processes.

**What is recorded.** One `query_executions` row a run, with what its
inputs' statements read added together, so what counts a person's reads
(an agent's budget) counts every input. Each input that started has a
row of its own in `query_execution_inputs`: its position, data source,
statement hash, time, rows kept, whether the cache answered, its error,
and what its statement read. A count or list of runs by data source
reads those rows for a combined run, one for each source it read, with
that input's own numbers; nothing in the app counts runs by source yet.
They go with their run's row.

**What a failure says.** An input's failure is said as its own source
says it, and the step that combines as itself ("The step that combines
this question's data sources could not compute it …"). The combining
engine's own words may quote a value ("Overflow in addition of INT128
(… + 1)"): they are shown only to people who may write SQL on every
source of the question, and never logged or recorded. A record holds the
error's code; a log, a Novi error's code and message, which hold no value.

**What access asks.** A combined question reads every table of every
input, and every place that asks what a question reads asks it of each:

| Where | Asks |
| --- | --- |
| A run | The whole graph at once, before anything runs: a saved question run as saved needs `view` on every table of every source it reads; a query composed (the builder, a drill, an agent) `query` on each; a question in SQL anywhere in it, that question's whole source. A data source the person may not use answers as one that is not there, whichever input it is. |
| Row policies | Each in its own input's statement, with the person's attributes. |
| Lists | `questions.read_tables` names each table's data source where it is not the question's (and only then), and a list's statement judges each table at its own source; a question built on one of another source is read as one built on its own. `reads_basis` holds the question's own source's metadata generation alone, and the job that works its tables out again is its own source's: a join of another data source names its table, so what it reads there depends on no metadata, and what it reads through a saved question of another source is that question's row, decided as it is. |
| Dependents | Questions of every source built on it (`built_on`). |
| The access a person is shown | Who may see its data: every table of every source, each judged at its own (`access/readers.ts`). |
| Moving, the trash | As for one source: decided on every table the question reads; a question in the trash that one of another source is built on refuses its run, as one of its own does. Saving a copy is saving a query the person composed. |
| "View the SQL" | `native` on every source it reads; it shows each input's statement under its source's name, then the combining statement. Anyone else is answered as for one source whose SQL they may not see. |
| Downloads, drills, previews | Combined, under the cap, as any run: a drill and a step's preview are queries the person composed, so they need `query` on each source; a download's answer is combined whole before its file's first byte, within a run's time (`NOVI_QUERY_TIMEOUT_SECONDS`, within the download's own), and held as an input is kept, a column at a time, counted at what it costs held as it grows: within the bytes one result may hold (`NOVI_QUERY_MAX_RESULT_MB`), among the server's held results as its person's, until its file is read or its time is up. Past that it is refused, never cut: "This combined question's answer is larger than Novi holds of one answer to download it. Filter or summarize the question, or download each data source's part as a question of its own." The combining database is dropped and its place given back before the file starts, so a download read slowly, or not at all, holds no place to combine. |
| Value lists | A field's values are of one table, never combined. A dashboard filter's choices are listed only for a card the person may run as saved, decided whole first, and are the question cut at the wired column's step, as on one source ([Value lists](#running-a-query)): a cut that reads several sources is a combined run as saved, as the person, under the cap and the list's limits, reading the card's own inputs. A filter applied to the card binds before the question is planned, so it moves into an input where the planning rules allow. Wiring one to a joined column is judged as the save judges any wire: the card's query with the condition, composed, on every source. |

A person who may not read one input is answered exactly as for a question
of one source whose table they may not read.

**In the builder.** The join's list of data is the picker every list of
data is (`DataList`): the question's own data source first, then each
other data source the person may build on (`query`, and an engine that
builds questions), each under its name, its tables and saved questions
read in parts and searched on the server as anywhere. The routes it reads
are those of one source (`datasourceRoutes.list`, `metadataRoutes.tableList`
with `buildable`, `metadataRoutes.questions`), each answering for its
own source as it does today; nothing new lists another source.

- A table of another source is joined naming its data source; a saved
  question names none, as in the model. No key leads from one data
  source to another, so its columns are always paired by hand.
- The page's metadata (`questionMetadata`) knows each listed data source
  by name, with the tables of it the question reads, read through the
  same cache by data source. A column's field is found in its own data
  source, for its value list and profile; the person may build on the
  question only where they may query every table of every source it
  reads, as the server judges.
- The sentence names the other source ("with matching Channels from
  Marketing"), and a refusal of the run (over the cap, an input refused)
  is the server's one sentence, shown where any run's failure is.
- What the builder offers is checked against the question's own engine:
  the functions and the rows a join may keep. The combining engine may
  run more after a join of another source; the server checks what runs
  where when it plans.

The `combined` walkthrough adds a second embedded source beside the sample
on a new installation and builds, charts, and saves such a question at a
laptop's width and a phone's.

**Agents.** `check_query`, `run_query`, and `draft_question` take a
combined question as they take any, as the person and within the token's
data sources: a token not given one of its sources is answered as for a
table it may not see, and nothing is drafted. A `run_query` call takes a
statement of the day's budget for each input, counted as a run of one
source is (one for an input the cache answers, as for a run the cache
answers), all taken before any runs or none
([Budgets](#budgets)), and the bytes every input read.
`check_query`'s sentence names the other data source as the builder's
does. The descriptions say how a join names another data source, that a
query is read in parts (at most 16) under the cap and refused over it,
what a call costs, and (`describe_table`) that a table the person may
query may be joined from a question of another source.

**Not in this piece.**

- SQL written by hand over several sources: it needs an engine locked
  down for people's own text, and a review of its own.
- A dashboard's filters reaching inside a saved question used as an
  input, as for a question built on a question today.
- Inputs appended one under another.
- Metrics over several sources, which follow with the semantic layer.
- A table that reads on past the row limit ([Large tables](#large-tables)):
  the answer is combined in the server's memory, and each window would read
  every input again. Its table shows what the row limit gives, and says so.
- Times stored without a zone, from sources whose zones differ, where
  the rest computes with them: refused, naming both sources and saying
  to set both to one zone or use a time with a zone (passed through, they
  are not refused). A limit to lift by reading each as an instant in its
  own source's zone.

## Results

A result set is columnar. Each column has a description and an encoding
chosen per column, never per value:

| Encoding | Values | Used for |
| --- | --- | --- |
| `f64` | Numbers or null | Numeric columns. `lossy` marks a column where a value had more digits than a double holds, or could not be read as a number; `unread` beside it marks the second. |
| `epoch-ms` | Numbers or null | Dates and datetimes, as instants. |
| `bool` | Booleans or null | |
| `string` | Strings or null | Text; and whole numbers too large for a double, as digits. |
| `dict` | Codes into a dictionary | Text with few distinct values. |

A column's description says its stable name, display name, base type,
semantic type, what made it (grouping, aggregation, neither), whether
charts should group by it or measure it, the unit or bins it was put in,
whether its values add up (sums and counts do, averages do not; only such
columns get totals), the field it came from, and how its values are
written.

Every result says when its data source answered (`computedAt`): for one
from the cache, when it was computed; for one that shared another run's
execution, when that execution's source answered. `fromCache` says
whether its rows were kept from an earlier execution and may be older than
their data: an answer [kept with its copy](#running-a-query) is not. Each reader says it
from these two: the question page's footer ("Ran 3 minutes ago", or
"From the cache, computed 10 minutes ago" with Refresh; of a copy's
answer "Data as of …" stands in place of "Ran"), a dashboard
card's Refresh beside an answer from the cache (and its words, where the
card is expanded), the line under a table that reads on, a version in
History as the page it was of, a chart written as a
picture (its last line, "Data as of …", in the result's zone), the
agents' `run_query` (in its note too, for an answer kept), and a field's
profile (when it was sampled), to a person and to an agent. A result
from a [synced source](#synced-sources) also says when its copy was taken
(`asOf`), which a picture says in place of `computedAt`, and a download
in its file's name; a download reads its source anew and says no other
time. "Data as of …" is written in the zone the result's times are in
(the report's), on a synced source's own page too (the source's zone, else
the instance's report zone), so it reads as those times do wherever the
person is.

A result whose rows come in no particular order (a structured question
whose last stage has no order: [Some rows](#structured-queries)) carries
`someRows`, with `of`, the table's estimated rows where the answer is one
table whole (`wholeTable`: one stage, no filter of the question's, a
dashboard's, or a drill's, no join, grouping, or limit) and the person
sees every row of it (`seesAllRows`), and null otherwise, as a reading's
estimate ([Large tables](#large-tables)). It is null for every visitor of
a [public link](#public-requests), whoever published it. Where a limit cut it, the answer's
footer says "2,000 of about 1.2 billion rows, in no particular order"
where the estimate is more than the rows shown, and "The first 2,000 rows
the database returned" where none is known; a drawing's notice says the
same in its own words, from the same rule (`someRowsOf`).

Downloads do not go through this: they stream the database's own text for
exact values.

## Large data

Novi is meant for warehouses and time-series stores with billions of rows.
A table that large is never read by Novi: the database reads it. Novi's
part is to ask well, to ask once, and never to ask behind a person's back.
The server and the browser then handle only answers, and answers are
bounded.

### The rules

| Rule | How | Status |
| --- | --- | --- |
| Nothing scans a table unasked | Sync reads catalogs and the engine's own statistics, never `COUNT(*)`. Profiling reads some rows, a bounded number, within a time budget per statement and per source: in the order the engine reads the table in for nothing, or none, so the engine stops at them (on twenty million rows without a key, MariaDB reads 20,000 rows where a sort read every one, and ClickHouse 20,000 where it read 20 million), in a class of work that cannot take the slots people's questions need; it can be turned off per source and is off by default where the engine bills by data read (`billsByRead`). A sample is stored as a sample: it never stands for the whole table. | Exists |
| Value lists never hold up a filter | A filter on a field Novi knows little about, or knows to have many values, is a typed input. A list is offered when the field's profile holds all of its values (answered from the profile, with no statement, for people without a row policy), or from a statement the engine can stop early: some distinct values (`SELECT DISTINCT`) with a limit and no sorting, under its own short time limit. PostgreSQL reads every row before it gives the first value, so there a large table's first 50,000 rows are looked at first, and the whole table is read, within that time limit, only where they hold too few values ([Running a query](#running-a-query)). An administrator can point a field's list at another table's column or a fixed list. | Exists, with the filter controls; a field's list from another table's column or a fixed list is planned |
| Filters reach the storage | A stored column compared with constants (a period, a day, a range, the bucket or bin behind a clicked bar) is written as a range of the column as it is stored, with nothing wrapped around it, so indexes, partitions, sort keys, and zone maps apply. A bucket a clock change sends readings back across the edge of is compared as computed, with a range of the stored column that surely holds it beside it. This holds where the stored order is time order (instants, local date-times, dates, epoch numbers), not for times kept as text in mixed formats; [Time](#time) says which. A double read with its infinities as missing is compared as stored with the infinity beside it as a second bound ([Stored values read as missing](#structured-queries)). | Exists; asserted per storage kind and dialect, and checked in DuckDB's and ClickHouse's plans |
| The database reduces | Grouping, bucketing, binning, sorting, and limits are always in the statement. No chart is fed raw rows to reduce in the browser beyond the row limit. | Exists |
| A series fits its chart | A time grouping set to "automatic" takes the unit that gives a chart-sized number of points for the period being shown, decided when the run is prepared, so widening a dashboard's date range coarsens the buckets instead of multiplying the rows. It is what a new grouping by time starts with, and nothing is asked of the database to decide it ([Automatic units and bins](#structured-queries)). | Exists |
| Big tables open small | A table whose row estimate reaches a threshold, and that has a main time column (the partition or sort key where the engine reports one; an administrator can set it), opens in the builder with a recent period already in the sentence ([Opening a large table](#opening-a-large-table)). | Exists |
| Answers are bounded | Row, byte, and time limits on every run, with the engine's own limits set too where it has them; batches and single values bounded by bytes before they are held; a limit on what the whole process holds in results at once; results written in pieces with back-pressure; downloads streamed from the driver without being held. | Exists |
| A statement runs once | Identical statements share one execution: within a dashboard, across requests, and across servers, claimed in the application database with a lease. Each person waiting can leave on their own, and the statement is cancelled when nobody is waiting on any server. Results are cached, for sources that allow it, in the application database for every server (sealed, bounded, least recently used evicted), with small ones also in each server's memory; an entry about to expire while in demand is recomputed once. Refresh replaces it for everyone. | Exists ([Several servers](#several-servers)) |
| Limits hold however many servers run | How many statements a source runs at once is a setting of the source (a warehouse with five slots is given five), divided among the servers that are up, by demand, with part of it kept for people's questions ahead of downloads and maintenance. | Exists ([Several servers](#several-servers)) |
| Waiting is visible and stoppable | A run says whether it is queued or running, sends a heartbeat, reports rows and bytes read where the engine does, and carries Novi's id for it into the engine's own log. Cancelling asks the engine to stop the statement; a driver says whether its engine confirms that, only drops the connection, or may run on. | Exists in the server (what a run read and its id in the engine where the engine gives them); showing what a run read and what a driver says of cancelling is planned |
| Fast approximations are offered, never substituted | An approximate distinct count is its own measure, offered where the engine has one. Novi never swaps an exact function for an approximate one. | Exists |
| Cost is visible | Where an engine bills by data read: the bytes each run read and was billed for, and, where the engine can enforce one, a limit on what a statement may read. | Planned |
| Lists are read in parts | Search (of content, and of every source's tables), a collection's items, the collection tree, the trash, people, and a data source's tables come a part at a time (`cursor` and `limit` in, `nextCursor` out), from where the part before ended in a total order (keyset paging, `db/pages.ts`), each order served by an index that the part's read starts at. Names are ordered as people read them, the same on every database: a name's sort key (`core`'s `nameSortKey`, stored beside the name) sets case and accents aside and compares runs of digits by their value ("Report 9" before "Report 10"), as [Names in order](#names-in-order) describes; ties go by the name itself, then the id. Tables are the exception: they keep no sort key. A data source's tables go by schema and name as the database has them, compared as bytes. The search of every source's tables goes by how the words match (a name that is the words, then names that start with them, then the rest), then by the first 200 characters of the display name in lower case, compared as bytes, then by id, so "Report 10" comes before "Report 9" there; no index serves that order, and each part reads the name of every table. What a part holds and where it stops depend only on what the person may see: it holds the next `limit` things they may see, and its `nextCursor` says that another follows. Lists decide access in their statements, from what the access module gives them (`access/statements.ts`): for a person, each collection that carries a grant of their groups with whether they have the level there (a collection's level is that of the nearest such collection on its stored path, `collections.path`), their own tree, and each data source, schema, and table their data grants name; and every table each question reads, so a question on data the person may not see, at any depth of what it is built on, is not read either ([Lists](#lists) under Access says how). What is read is judged again with the access module, read in batches until the part is full and one more visible thing is found, or candidates run out. Search orders by how the words match (a name that is the words, names that start with them, names that hold them, then descriptions), then collections before dashboards before questions, then what is in shared collections before what is in a personal one, then by name. Search with words matches part of a name or description, which no index serves in either database without an extension an administrator would install, so it reads each kind's rows not in the trash for each part: at 70,000 collections and 200,000 questions on PostgreSQL, a part took about 0.04 s for an administrator and 0.13 s for others. A list that comes in more than one order is ordered by the server: a collection's items take `sort` (`name`, collections first; `type`; `updated`) and `direction` (`asc`, `desc`), and the web app starts the list again when the order changes. A cursor is sealed with the installation's key, padded to one length whatever it holds, and bound to its list, its order, and the person it was given to: it holds the key of the last candidate judged, which can be something the person may not see, so nobody can read it, and it goes on in no other list or order and for nobody else. Nothing that comes in parts is sorted in the browser, and a part arriving never moves what the person is looking at or where their focus is: a list scrolls only when the keyboard moves its choice. A listing reads only the columns it shows and judges access on, never a dashboard's documents or a question's drawing. A data source's tables are listed without their fields; one table, or a batch of them, comes with its fields. The collection tree comes a level at a time: its tops (the root, each collection whose parent the person may not see, and their own personal collection), then what a collection holds, in parts, each node saying whether it holds one the person may see; the sidebar and the collection picker open it so. Other people's personal collections, and what is in them, are never a list's candidates: search, the trash, and the tree leave them out in the database's own reading, and an administrator opens one by going to it. A list of ids goes to the database as one array, never one parameter each, whatever its length. | Exists |
| Documents are bounded | A name holds only characters that are shown, in the direction they are written: no control characters (line breaks, tabs), line or paragraph separators, characters that change the direction of text (embeddings, overrides, isolates, marks), or other format characters (a zero-width space, a soft hyphen), except the joiners scripts and emoji need (U+200C, U+200D) and a subdivision flag's tags; one rule in `core` (`names.ts`) for every name, whose refusal names each character to remove. The rule holds names written inside documents too: a filter's label, a tab's name, a card's title, a heading, a column's or a series' name in a chart, a table's and a field's name, and the refusal says which of these it is. Names saved before the rule are kept, run, and shown as text; saving one again asks for it to be changed. A name's sort key is at most 512 bytes, so a cursor always fits. A question's query and drawing may take up to 256 KB as JSON (someone who may change a question but not see its data is held to the chart settings they send alone, so with its query it may take twice that), a dashboard's document 1 MB (its own questions held to the question's limit), and collections nest at most 30 deep; past a limit, a save is refused saying what the limit is. History is bounded too: a hundred snapshots of one thing, none older than a year but its last, and a dashboard's snapshot holds its own questions by id and revision, so a save of its layout writes about a kilobyte. | Exists |
| Tables read on in the database | A table the row limit cut reads on as a person scrolls, a window at a time, each window a run through the pipeline; it sorts and totals in the database, never counts unasked, and bounds how far one window skips ([Large tables](#large-tables)). Groups are read in the database too, chosen with "Group rows by" in the table's settings. | Exists |
| Repeated answers are prepared | [Summary tables](#summary-tables) and scheduled refresh of dashboards, spread out so that refreshes do not arrive together. | Planned, after the first release |

### Names in order

Lists order names by a sort key (`core`'s `nameSortKey`), the same on
every database and in the web app's fakes, compared as bytes. Tables have
none, and are ordered as "Lists are read in parts" says above.

- Case is set aside, and so are accents: the diacritics of Latin, Greek,
  and Cyrillic letters, Hebrew's points, Arabic's short vowels, Thai's
  tone marks, and the voicing marks of kana. Letters with a stroke (ø, ł,
  đ) go with their letter, as accented letters do.
- Marks that are letters of their script are kept in place: the vowel
  signs and viramas of Devanagari, Bengali, Tamil, and the other scripts
  of India and Southeast Asia, Thai's vowels, Arabic's hamza, and the
  marks of й, ў, and ї.
- Katakana is read as the hiragana of the same sound.
- Runs of digits compare by value ("Report 9" before "Report 10").
- Names alike but for case and accents come in the order of their
  characters' code points, then by id.

Within a script, letters come in Unicode's order, which is the
dictionary's for Latin (as English, French, and German order it), Greek,
Russian, Devanagari, Bengali, Arabic, Hebrew, Hangul, and kana. Where
Unicode's order is not the dictionary's, names come in Unicode's order:

| Where | What people get |
| --- | --- |
| Tamil | A consonant with a pulli after its vowel forms, not before; ற, ன, ழ, ள, வ in Unicode's order |
| Thai | Words that begin with a vowel written before its consonant (เ แ โ ใ ไ) after every word that begins with a consonant |
| Han | By radical and stroke count, not by reading (pinyin, or Japanese readings); after kana |
| Ukrainian | є, і, ї, ґ after я |
| Swedish, Finnish, Danish, Norwegian, Spanish, Polish | å, ä, ö, ø, ñ, ł with their base letter, not as letters of their own |
| Latin letters that are not a letter with a mark | æ, œ, ŋ, þ, ð after z |
| Arabic | The letters with hamza (آ أ ؤ إ ئ) in Unicode's order, before ا |

The test `packages/core/test/sort-key.test.ts` holds each of these
against `Intl.Collator`. The rules carry a version (`SORT_KEY_VERSION`);
the database records the version its keys were written with, and a
server whose version is different writes every key again, in batches,
before it answers (`apps/server/src/db/sort-keys.ts`).

### What the server and the browser hold

- The server's work for a run is proportional to the answer, never to the
  table. Drivers hand rows over in bounded batches; the server normalizes
  them into columns, yielding between batches. SQLite and DuckDB run
  in child processes.
- From the server to the chart a result is columnar: numeric columns are
  arrays of numbers, text with few values is a dictionary, and nothing is
  one object per row.
- The server holds a long column of text packed (`HeldData`, in the
  connectors' `held.ts`): as its values' JSON, some hundreds of values in
  one string, and so a dictionary's codes and whole numbers kept as digits.
  A string ends once it has 256 values or 4,096 characters: the value that
  ends it may take it to nearly twice that, and escapes further. A text of
  4,096 characters or more is by itself. A short text by itself takes 32
  bytes and more of Node's heap whatever is in it, so up to five times its
  count (`valueBytes`); packed, text takes about its count, or up to twice
  that in scripts beyond Latin's, which Node holds at two bytes a character.
  Texts that take less apart than in one string (longer Latin ones with one
  such character among them, or many escapes) stay apart. A row is let go as soon as
  its values are taken. A column that fills no string is held as a result
  carries it, and so are numbers: 8 bytes each, or about 22 where blanks are
  among them, up to three times their count.
- Packed is how an answer is held, and shared by the runs that read it at
  once. A browser is sent the strings as they are, cut into lines where the
  values alone would be. What reads values in the server (a window's place,
  a filter's list, a report's picture, an agent's tool) makes them of the
  columns it needs with `plainData`, for as long as it works with them:
  they take what values take apart, and are not counted.
- Herceg reduces lines and areas to the plot's pixels, moves marks to
  canvas and WebGL as they grow, draws only the charts in view, and reads
  one table per result however many charts show it.
- The limits in [Running a query](#running-a-query) cap what any one
  answer may hold. Larger answers are not a larger limit: a table the
  limit cut reads on a window at a time, each window a run
  ([Large tables](#large-tables)). A pivot groups in the database too,
  bounding the number of columns across. Downloads list the answer's
  rows. A long series is bucketed to its chart by an automatic unit of
  time ([Automatic units and bins](#structured-queries)).
  A binary encoding of result columns comes with the first of these that
  needs it.
- More people are served by more servers on one application database;
  the rules above ("a statement runs once", "limits hold however many
  servers run") are what keep more servers from meaning more load on the
  warehouse ([Several servers](#several-servers)).

### Opening a large table

A new question on a table of billions of rows would, with its first
measure, read all of them. Where Novi knows that a table is large and
which of its columns says when, the question opens on a recent period
instead: an ordinary filter, "Created at is in the previous 30 days and
today", in the sentence and in its SQL, which the person changes or
removes like any other. Nothing is added to a statement that the
sentence does not show.

| It takes | From |
| --- | --- |
| A large table | The engine's row estimate as sync read it, never a count, against the instance's setting (`largeTableRows`, 10 million at first; null when no table is large). The server compares them (`isLargeTable`) and tells the page the answer with the table (`TableMetadata.large`). |
| Its main time column | What its driver reports ([Drivers](#drivers)), or what an administrator chose in the data model, none included. It must still be a column of the table that holds dates or times, and not be hidden. |
| The period | The instance's setting (`largeTablePeriod`, the previous 30 days at first), with the day, week, month, quarter or year it is now. It is relative: a question saved with it goes on reading the latest days. Each unit has its own limit, about a hundred years (`LARGE_TABLE_PERIOD_LIMITS`), so that every engine holds the time it starts at. |

Without any one of them the question opens on the whole table.

**What it tells of a table's size.** How many rows a table has counts
rows that someone under a row policy may not see, so they are not told it:
not with the table, not in a list, and not with an answer or a reading.
A table that many tenants share, each seeing their own rows, is also where
a period matters most, so one thing is told: that the table is large.

| Said | To whom |
| --- | --- |
| That a table is large (`large: true`) | Someone who can build a question on it (`canBuildOn` in `packages/query`, which the pages that offer data ask too: they may query it, it is not hidden in the data model, and its data source's engine takes questions built), where it has a main time column a question can use. A question they start on it shows the period anyway. |
| `large: false` | Anyone else, whatever the table's size: someone who may only view it, and of a table without such a column, a hidden one, or one of a data source that takes only queries written by hand. |
| How many rows it has, estimated | Someone who sees every row of it (`seesAllRows`), signed in. Never a visitor of a [public link](#public-requests). |
| From how many rows a table is large (`largeTableRows`) | Administrators (`GET /api/v1/settings/all`). Everyone else reads the settings without it (`GET /api/v1/settings`), the period included. |

One function decides it (`openingOf` in
`apps/server/src/datasources/metadata.ts`), for both routes that read a
table and for both tools of an agent, which says what its person's page
would.

So someone under a row policy who may build learns that the estimate
reaches a number they are not told. It is one bit, and it can be more over
time: whoever knows the setting (a new installation's is 10 million)
learns that the table has at least about that many rows, or fewer, and
someone who sees the word change as an administrator moves the setting,
and is told each value, can narrow the estimate down to between two of
them. A table whose size must not be guessed at all is kept from this by
giving it no main time column.

`isLargeTable`, `openingFilter`, and `newQuery` (`packages/query`) hold
the rule, and nothing else says what large means:

- It applies where a person starts from a table: Browse data, the list of
  data, a recent table, and choosing another table for a question that is
  untouched since it opened (`setSource`). A saved question, a question on
  a question, SQL, and a dashboard's card are never given a period.
- Untouched is kept with the draft and not read off what it asks
  (`QuestionDraft.asOpened`, `EditContext.asOpened`): a draft carries it
  through undo, back and forward, and a reload, and any edit of what the
  question asks ends it. So a period the person removed stays removed on
  the next table, one they changed stays theirs though it is the setting's
  own by then, and a saved question of a whole table stays whole.
- Each attempt at an opening asks the server for the table and the
  settings itself (`readOpening`), whatever the page holds of them, and
  whatever read of them is on its way from before, and runs nothing until
  both have answered. It opens by that pair. When either cannot be read
  the other is let go, and the page says so, with Retry, which asks for
  both again: it does not open the whole table instead, nor by an earlier
  setting. A question already open is left as it is.
- A new question's address names the table alone (`?q=start.`), so
  someone else who opens it gets the period their settings and access come
  to. Two questions started from one table have the same address and are
  two starts, told apart by their entries in the browser's history
  (`usePlace`): each opens by what is so when it is started, and for as
  long as the app stays loaded, back and forward find each as it opened.
- An answer without rows whose only filter is a relative period on the
  main time column (`onlyPeriod`) says "No rows from the previous 30 days
  and today" and offers "Show all dates", which removes the filter.
- Rows of a period come in no order the question asks for, so the table
  shows the first of them and [reads on](#large-tables) once a header
  sorts it, as any filtered table does. Opened whole, a table with a key
  reads on by itself. No sort is added to make up for it.
- An agent is told instead: `list_tables` and `describe_table` say whether
  a table is large, as its person's page is told, and what its main time
  column is. Nothing is added to an agent's query.

### Large tables

Exists, for the first release. A table whose answer the row limit cut
reads on from the database as a person scrolls, and sorts, groups, and
totals there, through Herceg's remote grid (`herceg/grid/remote`). The page holds the rows in
view; the database does the work.

**What a person can do**

- Scroll a table of any size: rows arrive as they come into view, a row
  not yet read says it is loading, and the place and the focus never
  move.
- Sort by a header, and the database sorts every row. Where the page
  edits the question (a structured question, a person who may compose),
  the header writes the question's sort and the question runs again, as
  for any table; elsewhere (a person who may only see the question, a
  dashboard's card, a question in SQL) the header sorts the table alone.
- Turn on the table's totals row, and the database totals every row.
- Group the rows by up to four columns ("Group rows by" in the table's
  settings), and the database groups every row: each group's row says its
  value, how many rows it holds, and their totals (Groups, below).
- Read in one line under the table how many rows it shows ("300,000
  rows" or "About 300 thousand rows" where the number is an estimate,
  Counting below), when the table was opened on a database ("Opened
  5:41 PM"), or when the oldest of its windows, or its totals, was computed
  where the cache answered one from before that ("From the cache, computed
  5:38 PM"), or when a synced source's copy was taken ("Data as of
  5:41 PM"), and Refresh. Where a list cannot be read on past a row, the
  line says why, and the rows read stay.
- Refresh as opening the page does: the page reads what the table shows
  again (the question, or the dashboard and its card, as they are now)
  and runs it past the cache. An answer with the same columns keeps its
  table, which reads its rows again past the cache where it is; another
  (a field hidden) is another table, read from its top. A table's first
  reading skips the cache where its answer did (`ResultSet.fromCache`
  false), so no window is older than the rows above it. The columns stay
  where the person moved, widened, pinned, or hid them; only a column
  whose drawing changed one of those (a saved width, a column hidden in
  the settings), or that came or went, is given anew (`keptColumns`).
- Read what went wrong once, in the grid's notice under its rows, in
  Novi's words: a part that could not be read says "Some rows could not
  be read." and why, with Retry (of a pivot, "Some cells", since a row
  may have others that were read); a reading that ended says "These rows
  are out of date." with Refresh, and the line offers no second Refresh
  meanwhile. A window the engine cannot reach says why and what to do,
  with no button, and is asked again as its rows come back into view.
  Each is announced once, and a row that was not read says one word,
  "Unread".
- What a refused window does is decided by its error code, in one place
  (`REFUSALS` in `packages/viz/src/remote.ts`). A person who may no
  longer read the table (signed out, access or the right to write SQL
  taken away, the question gone or changed) ends its reading as an
  expired one does: its menus close, its rows take no clicks, the line
  under it says why in the server's words, and Refresh reads the question
  again, which then shows the page's own state. A question's own page
  and a dashboard's card show that state at once where the refusal is one
  their run would meet (access or the right to write SQL taken away, a
  table gone): the rows go, and nothing is run again until it is asked
  for. Retry is offered only where asking
  again may mend it: the database, the network, or the
  server failed, timed out, or was busy. Such rows are also asked for
  again without it, once each time they come back into view, and all of
  them when the browser is online again. A request the server cannot
  answer, however often asked, is said with no button.
- Find the table as they left it: its sort, the order of its groups, and
  the groups open are its view, which the page keeps for that table
  (`TableReads.view`, `keptView`). A card's is the card's and the card
  opened large's, and holds back from it and under another value of the
  dashboard's filters; the question page's holds through a run again. A
  view holds where it fits: its sort over the same order of the page's
  and of columns the answer has, its groups under the same grouping.
  The page reads the open groups from the model (`expandedKeys()`),
  however far down the table they are, and reopens each parent before
  its children. A local answer drops keys it lacks. A table that reads
  on opens groups by key as their windows arrive.
- Download every row in the order on screen: a table that reads on and
  that a person sorted sends its sort with its download, which lists the
  rows as the table's windows do (Downloads, in [Running a query](#running-a-query)).
- Do so on the question page, a dashboard's card and the card opened
  large, Browse data, and the SQL editor. A table whose answer holds every
  row is drawn from that answer, with everything the table does.

**Which tables read on**

A run's answer says whether its table may read on (`ResultSet.readsOn`:
`true`, or a code and words for the person), decided from the question as
it ran (`readsOnOf`, from the query library's `readingOrder`).

| A table | Is drawn |
| --- | --- |
| Whose answer holds every row | From the answer. |
| Cut by the row limit, in an order (below) | By the remote grid, reading on. |
| Cut, in no particular order (`no-order`) | From the answer; the notice of the cut says that sorting a column reads on, and a header's sort does. |
| Cut, whose rows cannot be put in one order (`unsortable`), of which a limit keeps some (`limited`), or written in a language other than SQL (`language`) | From the answer; the notice of the cut says why it does not read on. |
| Cut, of a question over several data sources (`several-sources`) | From the answer; the notice of the cut says why. Its answer is combined in the server's memory under a cap, and each window would read every input again, so a window of it is refused in the same words on every window route, once the person is found to be allowed to run it. |
| A dashboard's card being edited, or out of date with its question | From the answer. |
| Of a public link or a future signed embed | From the answer: neither has a window route. |

**Which pivots read on**

A complete answer uses the local pivot without another statement. On
the question page, a dashboard card and the card opened large, the
same decision that opens a table's reading uses the drawing's
`reading.allowed`. The pivot takes the answer's refusal for `limited`,
`language` and `several-sources` in the same words. It can read on for
`no-order` and `unsortable` because its own groups have an order, provided
the chosen axes and measures can be read. Editing a
card, a card out of date, a public link and a mailed report all use the
bounded answer. A window is unavailable through an agent's tools.

A pivot made in the page has a column for each value across, one more
for totals, times its measures, and Herceg's grid takes 1,024 of them
(`PIVOT_LIMITS`). Rows that make more (`pivotTooWide`) are shown as a
plain table of the answer's columns, with a first notice that says why
and what to choose less of. That is so of a whole answer and of the first
rows of one cut short, wherever they are drawn: a card, Expand, the
question page, a public link, a mailed report. A pivot that reads on has
as many columns at most (`pivotKeysKept`), and past them leaves keys
across out and says how many, so it reads on all the same:
`Drawn.drawing` is the table of the rows held, and `Drawn.readingDrawing`
the pivot. Its totals are of every key, listed or not.

It lists every key it keeps from the start, and reads their cells in
blocks of 64 (`VIEW_PIVOT_BLOCK`) as a person scrolls to them: a year by
day is there whole. A cell not read yet shows "…". One that could not be
read says "Unread", and the rest of the pivot stays.

The remote grid (`ReadingPivotModel`, `createRemotePivotGrid`)
shows keys in database order, with missing last, instead of first
appearance: numbers and times by value, no before yes, and text by its
bytes (below). Whole numbers and exact decimals on the axes use their
digits as labels so neighbouring keys stay distinct. The pivot says both
once.

A cell of a measure that does not add up holds the one value of its
records: a number, a time, a text, or yes or no, which are labels of the
grid written as the same column is in the local pivot. It says "Several
values" where they differ. A present cell without a value uses the
measure’s missing text, and a combination no record has is empty. The
grid says how many keys across are shown when it leaves any out and,
with total columns, that totals include them all. The list also ends at a
key it cannot go on from, one too long to mark its place: that key is the
last shown, and those after it are left out as those past the bound are.

A value goes with its exact digits where the database sent digits, and
without where it sent a double: the grid takes them a value at a time and
writes either as the number it is. The totals repeat in every window, and
the grid refuses one that says them otherwise, so a window repeats them as
they were first read, digits or none. A later page or block can be the
first to need digits, and the reading goes on.

The page keeps the pivot's sort with its axes and measures as it keeps
a table's view. A heading sorts the groups in the database. A row label
stands for the key down. A cell in a total column is a number of every
record of that key, and a shared cell of every record of both keys: a
click opens the rows the number counts (Clicks, under [Visualizations](#visualizations)). A cell of one
record stands for its measure with its groupings in a summary. An absent
cell or totals row offers no drill. What a cell shows is read from its
column (`column.pivot`: the key across and the measure), never from the
column's id.
The grid can copy a loaded cell. Novi offers no separate pivot export.
Downloading still gives the question's rows in the question's order.

An engine says what it can do in its own files: it writes an offset
(`Dialect.offset`), it reads a table in its key's order at no cost
(`Dialect.freeOrder`), its order of text is total
(`Dialect.textOrderTotal`). Shared code names no engine.

**The view and the window**

The contract is `core`'s `view.ts` and `reading.ts`.

| Part | Holds |
| --- | --- |
| View (`TableView`, `version` 1) | `sort`: columns of the result, each ascending or descending, missing values last. `groups`: levels (`by`), each a grouping with a kind (`value`, a column's values as shown; a time's `bucket` and a number's `bin` are to come, in the words of `time.ts` and `bins.ts`), aggregates by name, and the groups' order. `totals`: aggregates by name. A `pivot` has its own groupings, aggregates (including `only`), totals, sort and column bound. An aggregate is how many rows, or `count`, `sum`, `avg`, `min`, or `max` of a column; an aggregation of the question's own by its name (an average, a distinct count, recomputed from the rows it was made of) is to come. |
| Window (`ViewWindow`) | `rows` or `groups`, of the whole answer or of an open group (`parent`, its groupings' values), from the top or `after` a place the server gave, skipping `skip`, at most `limit` (10,000, and the run's own limits); or `totals`. A pivot reads `across`, `totals`, `pivot` and `cells`, the last two under a block of its keys across ([A pivot's statements](#large-tables)). |
| Reading (`ViewReading`) | The windows of one answer, read one after another: a token the server seals, when the reading began, when a synced source's copy was taken, the engine's estimate of the rows, and the most rows a window may skip past a place (`maxSkip`, the server's `NOVI_TABLE_MAX_SKIP_ROWS`). |
| Answer | The window's rows as a result set (for groups, the grouping and the aggregates; for totals, one row), then where it leaves its list (`ViewWindowEnd`): whether more follow (`more`), the place the next window starts after (`next`), why the list cannot be read on past it (`stop`), and for groups each group's rows and how many rows or groups opening it lists. |

Each run route has a window route beside it, streamed as a run is:
`started`, heartbeats, the window's rows as a `result`, then a `window`
event with where it leaves its list (or an `error`). Closing the request
stops the statement.

| Route | Takes | Needs |
| --- | --- | --- |
| `POST /api/v1/questions/:id/window` | `revision`, the question's parameters, view, window, reading; for SQL, the answer's sealed columns (`columns`) | What running the question as saved needs; out of date (`conflict`) at another revision |
| `POST /api/v1/dashboards/:id/cards/:cardId/window` | `revision`, `questionRevision`, the filters' values, view, window, reading; for SQL, the answer's sealed columns | What running the card needs; out of date at other revisions |
| `POST /api/v1/queries/window` | The query (structured or SQL), its parameters, view, window, reading; for SQL, the answer's sealed columns | What running the query needs |

**The order**

A window is stable only under a total order, and a reading's order is
always one that was asked for (`readingOrder`):

- The view's sort (a header's), else the question's own sort, each key a
  column of the answer.
- Made total by the answer's key: a summarized question's groupings, or
  the primary key of the one table whose rows the last stage lists, not
  summarized and joined to nothing that may repeat them, when every
  column of the key is in the answer. Only a key the engine enforces
  (`primaryKey`) is trusted to be unique, as for joins.
- Without a key, by every other column of the answer, ascending. Each
  must sort; otherwise the table does not read on (`unsortable`), and
  says so. Rows equal in every column are told apart by how many of them
  a place has passed, so Novi and the database must agree on which rows
  are equal. A collation can call text equal that is not the same (`a`
  and `A` under SQLite's `NOCASE`, PostgreSQL's `citext` or a
  nondeterministic collation; `a` and `a ` where trailing blanks pad;
  `é` and `e` with its accent apart under DuckDB's `NFC`), so text is
  sorted, and a place compares it, by its bytes (`Dialect.textBytes`,
  `PLACE_BYTES`): after the column where the person sorts by it, which
  still sorts as the database sorts it, and alone where it only breaks
  ties. ClickHouse's, InfluxDB's, Trino's, and Athena's text is its bytes already, and
  BigQuery's is cast to them. Redshift's
  dialect and SQL Server's write no comparison by bytes, so there a table without a key
  and with text does not read on. So a join and a question in SQL read on
  everywhere else.
- Where a place stops at the first time (Redshift, Databricks, Snowflake, and InfluxDB, below),
  it counts the rows that share the keys before it, so text among them is
  followed by its bytes too, and on Redshift such an order is refused.
- Doubles a person cannot tell apart are equal to the database too: zero
  and minus zero; not a number, the infinities, and missing, which a
  dialect makes missing where they are compared (`finite`). An exact
  decimal is compared with a place's value as its digits, bound exactly,
  not as a double, which an engine would compare a decimal with as two
  doubles (so `0.10000000000000000001` would be equal to `0.1` there and
  left unread); a window that holds a decimal a double does not stops
  (below).
- No sort is added to a run that asked for none, but for one case: a
  statement with no condition at all (no filter, no row policy) reading
  one table whole, on an engine whose files say it reads that table in
  its key's order at no cost (`Dialect.freeOrder`). Elsewhere a sort by
  the key could cost the first rows their speed: `WHERE created_at > …
  ORDER BY id LIMIT n` walks the key's index past every row the filter
  refuses where the matches lie at one end. So a question that asks for
  no order is `no-order`, at the cost it had, until a header sorts it.

Text sorts as the engine collates it, and missing values come last in
both directions, as every sort in Novi; a double's infinities are
missing.

**Where the view goes in the query**

`packages/query` says what query a question with a view is, and
`packages/sql` compiles it in every dialect.

- The view is a stage over the question's last stage: its order, its
  place, its groups, and its totals read the result's columns. Engines
  flatten such a stage, so indexes and sort keys serve it as they serve
  the question (measured below).
- The question inside keeps a limit of its own and drops the run's row
  limit; the window's limit bounds the statement.
- A question in SQL is the stage's source, as it is for a question built
  on it. Its columns are those the run that answered the page read: an
  answer of SQL the limit cut carries them sealed with the installation's
  key for the person and the statement (its data source, its text, and
  its tags' values; `ResultSet.sealedColumns`), and each window sends
  them back. A window opens them only for the same person and statement,
  so a page cannot name or type a column otherwise than the statement
  returns it, and a saved question with tags reads on under each set of
  values, for anyone who runs it. Without them, a saved question's
  remembered columns serve (its last run without values); without
  either, the window says to run the SQL first. The reading holds a
  digest of those its first window took, and a window with others is
  refused as expired. A window and a download in its order read every
  sealed column by the same rule as a question built on SQL. A column
  moved keeps its heading, and an added column is left out. A missing
  or repeated name, a kind change or a failed check of positions ends
  the reading as out of date.
  Refresh runs the SQL again.
- A place is compiled as the order's keys compared with its values, key by
  key, each in its key's direction with missing values last (`k1 > v1 OR
  (k1 = v1 AND k2 > v2)`, and so on), every value bound. A time is
  compared with the engine's own text of it, read back as the engine
  holds it (`k1 > CAST($1 AS timestamptz)`); the statement reads that
  text of each time it sorts by in a column of its own (`PLACE_TEXT`),
  which the server takes out of the answer before it is sent.
- What a stage over the result cannot compute (an aggregation of the
  question's own over a group) will make the view part of the last stage.
  Nothing today does.

**Depth**

An offset costs its depth on every engine: ten million rows deep by the
key, PostgreSQL took 461 ms and ClickHouse 370 ms, against under 6 ms
after a place. On a sort no index serves, every window sorts the whole
table again, and an offset adds to it (PostgreSQL 6.8 to 8 s, against 1.5
to 2.1 s after a place). So:

- A window after another is read from where the last ended (`after`), not
  by counting from the top. The answer's `next` is that place: the values
  of its last row's keys, and how many rows read so far have those values.
  The next window reads from the first row at or after them, past that
  many. A place is sealed, and bound to its reading and its list (the
  part, the open group and the groupings its path is of, the order): a
  group's values under other groupings are another group.
- A time or a date in a place is held as the engine wrote it, to its own
  precision, not as shown (to the millisecond), a date before the year 1
  included: each dialect's files write it as text and read it back
  (`TimeDialect.exactTime`). One that is there and shows blank (an
  infinity, a year past the calendar) keeps the place the order gives it:
  only where the engine holds none is it missing there (`PLACE_MISSING`),
  or it would be read again after every place. A number is bound as the engine holds it: an
  exact decimal as its digits, and a decimal column the engine holds as
  doubles (SQLite's `DECIMAL`, `Dialect.doubleDecimals`) as the double the
  answer carried, so a value a window showed always binds as a place and
  compares there as stored. So a place goes on past a
  time many rows share (a load that stamped every row with one `now()`, a
  time column holding days) to the keys after it, and counts only rows
  alike in every key: rows of an answer with no key that are equal in
  every column. Redshift's, Databricks', Snowflake's, and InfluxDB's files give no time
  back so (the first two are not run against a server here, the third's is
  not written):
  there a place stops at the first time and counts the rows that share it.
- A place's values take at most 2,900 bytes as JSON. Where a row's are
  longer, or a number the place would hold has more digits than the
  answer carries exactly, the list stops there with `stop`, and the table
  says why and what to do (sort by another column, or filter).
- A reading always moves on or says why it cannot. A window whose last
  row is at the place it was read from, past a row that is not
  (`placeStands`), which no order can give, would read the same rows
  again: the list stops there (`stop`), saying the rows cannot be told
  apart, and to filter the table or download it. The order above keeps
  it from happening; this keeps a database that disagrees from reading
  without end.
- The table's source in the browser keeps each list's places by offset.
  A jump skips from the nearest place before it, at most
  `ViewReading.maxSkip` rows (`NOVI_TABLE_MAX_SKIP_ROWS`, 100,000 unless
  set, at most 10,000,000). Skipping a million costs from three to
  ninety times a first window, as measured below.
- Until a window gives its list's length, it gives the grid an estimate
  (`RowsWindow.estimate`) no further than one jump past the furthest
  place in that list, or the reading's estimate if smaller. This holds
  for rows and for groups, at the top and inside each open group. The
  grid leaves at least the rows read and a block ahead, up to the
  group's own count (`childCounts`). The scrollbar grows as the person
  reads on. A group of 200,123 rows says so on its header, shows about
  101,000 rows after the first two blocks, and takes two jumps to read
  its last row.
- Refresh keeps the rows in view and the lengths of open groups while
  the table reads again. A place belongs to one reading, so where the
  view is past the first jump, the source reads toward it in jumps
  within the bound, keeping each place and only the rows asked for.
- The server refuses a request past the bound. Even within it, the
  engine can run out of memory or disk on a jump (the driver declares
  `resourcesExhausted`). The grid then says "Unread" on those rows
  (`window-refused`), with the reading's words in its notice and no
  Retry. A window that skips nothing keeps the engine's failure.
- A place counts at most as many rows. Where more rows than that are
  alike in everything the list is sorted by, reading on through them
  would cost their depth, so the list stops there (`stop`) and says that
  nothing tells these rows apart, and to add a column that does or
  summarize the table. A window's statement skips at most twice the
  bound, counting the rows its place counts and its jump.
- A window asked from past a list's end, which skipped and found no rows,
  reads on from the last place to where the list ends, so the grid is
  told the list's length, never the offset it asked from.

**Window size**

The table asks 512 rows a window (Herceg's `blockSize`). A window costs
about what its sort costs, and a larger one costs little more until the
rows sent do: on a table of 100 columns and a million rows with no key,
sorted by one column, then (as the order above makes it total) by every
other, the median of five runs on this machine:

| Rows a window | DuckDB, first / after a place deep in | ClickHouse, first / after a place deep in |
| --- | --- | --- |
| 128 | 32 / 37 ms | 85 / 207 ms |
| 512 | 35 / 41 ms | 92 / 211 ms |
| 2,000 | 52 / 56 ms | 126 / 256 ms |
| 10,000 | 157 / 137 ms | 239 / 342 ms |

So 512 costs within a few milliseconds of 128, and a screen scrolled fast
is one statement where 128 would be four. The table reads one window
ahead, and as many more as a fast scroll passes before an answer comes,
but never more than two at a time (`WINDOWS_AT_ONCE`): each takes one of
the places a person has for running queries, which the page's other cards
wait for too. Sorted by the one column alone,
the same windows took 29 / 24 to 129 / 114 ms on DuckDB and 35 / 35 to
209 / 197 ms on ClickHouse: the columns breaking ties add little on
DuckDB, and on ClickHouse cost most deep in, where every column of every
row is read. That place held 82 values, 1,479 bytes as JSON.

**Counting**

- No `COUNT(*)` runs unasked. For an ungrouped table the line and
  the grid's description give the table's stored estimate until the
  last window gives the exact number. The reach of a jump alone says
  nothing about the table's size. A reading carries a stored estimate only
  where its answer is one table whole (`wholeTable` in the query library:
  no filter of the question's, a dashboard's, or a drill's, no join,
  summary, limit, or later step) and the person sees every row of that
  table (`seesAllRows` in the access module, which decides it for the
  table's metadata too: may see it, and no row policy narrows it). It is
  taken when the reading begins and sealed in its token. Every other
  reading has none, so an ungrouped table says no number until the end.

  | Reading | Told an estimate |
  | --- | --- |
  | A question, a card, or a composed query that is one table whole, by someone who sees all its rows | Yes |
  | The same, under a row policy | No |
  | A filtered question, a card under a dashboard's filter, a drill, a join, a summary, a later step | No |
  | A question with a limit | No (its table does not read on) |
- A window reads one row more than it holds, to know whether more
  follow. The last window gives the exact length. A window of groups
  counts each group's rows and children in its own statement.
- When grouped, the line counts the grid's rows, including group headers
  and the lists open under them. While a list is estimated, the line
  says "About" with the model's `estimatedRowCount`, and `aria-rowcount`
  is -1. The grid's description gives the same estimate unless the
  top list of groups is itself estimated, when it gives the estimate of
  groups. Once every length is known the line gives `exactRowCount`.
  The accessible count includes the column headings and totals row too.
- Totals are a statement of their own, a window of the same reading, run
  while totals are on and stopped when they are turned off or the person
  leaves. Their count of rows is never given to the grid as a list's
  length: on a live source it can differ from what the windows find.
  They are kept as any window is, for the source's cache lifetime at most.

**What a snapshot is**

Herceg's contract speaks of a snapshot: rows that do not shift between
windows. A reading is Novi's, and it claims only what Novi holds.

| Source | A reading's rows are | It expires when | The line says |
| --- | --- | --- | --- |
| Synced | The copy it read, exactly | A sync replaces the copy, a day has passed since the reading began, or the source's settings or metadata change | "Data as of 5:41 PM" |
| A database | Each window as the database was when it was read. Where the source has a cache lifetime, a window read again within it is the answer kept (it is the same statement) | A day has passed since the reading began, or the source's settings or metadata change | "Opened 5:41 PM", and Refresh |

A live database is read over the minutes a person scrolls, so the line
says when the table was opened, never one instant for every row. A
reading also expires when the row policies its first window applied
change (a grant's policy, a person's attribute), so no table shows rows
read under two, and when what its question stands on does (`basisDigest`):
what a question it is built on asks, however far down, or a unit of time
or a width or origin of bins chosen in any of them (a new profile fits
others), so no table goes on in other groups or other rows. A name or a
chart changed there ends nothing. A reading fixes the instant
its relative periods are
computed from, so "the previous 30 days" does not move between windows,
and lasts at most a day whatever its source keeps
(`READING_MAX_AGE_MS`), so a page left open does not hold them in the
past for good; one that began more than a minute ahead of the server's
clock, which was moved back since, has ended too, since its age would
not grow (`READING_CLOCK_SKEW_MS`; a moment ahead, as servers' clocks
differ, stands). Read after a place, a row that stays where it is never
comes twice and is never skipped; rows added or removed meanwhile may be
seen or not. A window of an expired reading is refused (`conflict`); the
grid is told its snapshot expired, and its Refresh reads the page's
answer again. So is a window of a question or a dashboard saved again
since the page read it ("This question changed since you opened it."),
which Refresh reads as it is now, and a window without a column the
table shows (the answer changed since: a field hidden), which is never
drawn as missing values. Its rows take no clicks, and a menu a click
opened on them closes. A draft with unsaved changes keeps the revision
it was started from through all of this.

**What a live pivot tells of a change**

A live pivot is read in several statements, and the table can change
between two of them. One rule finds that (`remote-pivot.ts` in
`packages/viz`): an answer is held to everything it can be held to of what
was read before. A contradiction ends the reading and asks for Refresh.

| What | Is held to |
| --- | --- |
| Records, which a record without a value is one of | What an answer leaves of the records counted at the opening is on the rows it does not hold. They hold one each at least, and what it leaves under its headings is among theirs. So an answer of every row leaves none, under any heading; of some rows, what it finds is a part of what was counted. |
| Keys across | In each row, the records under a block's headings are all of those whose key is past the heading before the block and up to its last (`pivotColumns.within`), counted by the same statement. Past the last heading of all nothing is left out, or the block ends there. A page whose statement groups the whole answer counts its rows, its records and those under its headings again: they are the opening's. |
| Rows | They end where counted. Under another block they are the same rows, each with as many records and the same totals. |
| Sums of whole numbers and decimals | The grand total is what the headings' add up to, where every heading is shown, and what the rows' add up to, once every record was read. A heading's is what its cells add up to, once every record counted under it was read. Missing is what no value adds up to, and is not zero: a missing total has no value in any part of it, on whatever page. |

Totals of doubles are held to nothing: added up in another order they end
in another digit. A row's total is not held to its cells, which the same
statement read.

A change is told at the latest:

| The change | By |
| --- | --- |
| A count or an exact total of a row or a heading, in a pivot with both totals whose rows are one block (512 at most) | The first page, where it came before that and changes the count of rows, keys, or records, or the grand total. Otherwise the next block across, where it changed a row, and the heading's own block, where it changed a heading. |
| A key across that came or was replaced | The first page, where it is in the first block. Otherwise the rows that hold its records, read under its block. |
| A key across that went | The first page, where it is in the first block. Otherwise its own block, where the rows are one block, or where the row that held its records has another number of them. |
| Another number of records in a row, or another total of its own, once it was read | The next block across read of that row |

What cannot be told without a snapshot, for which Novi holds no
transaction or grouped copy:

- A double that changed under the same keys, and any amount in a pivot
  without totals. With totals of the rows alone or of the headings alone,
  what leaves those the same.
- What leaves every row and every heading as many records and the same
  total: an amount of one row that moves to another key as the same amount
  of another row moves back.
- Where a block holds a part of the rows, what leaves each of its rows as
  many records and the same total: amounts that change places, or a record
  that comes as another goes, even where that leaves a heading none. And
  what changed in a row before it was first read, where the records counted
  leave room for it.
- A group moved in the sort between two windows.
- What changed under a block already read, or not read yet.

A key the database groups by and does not find again (a `real` of
PostgreSQL's, sent as its shortest digits) has no records under its
heading on any reading. So where the reading that retried a loss of
records loses some in its turn, the page draws the bounded pivot from that
answer’s first rows and says that the others could not be read this time.
It names no cause, since data that changed twice looks the same. A
reading that drew what its view asked for is healthy, and clears an
earlier answer's loss: on a table that keeps changing each loss offers
Refresh. The card and Expand share one session (`pivotSession`), which
tells the page's kept view (`KeptView`) what became of each answer's
reading, once for both.

A pivot's statement holds each value under each heading, and can be
larger than its engine takes, such as ClickHouse's 128 KiB
(`maxStatementBytes` and `maxParams` of the dialect). The compiler
refuses it before it is sent, for a reason of its own (`details.reading`
is `too-large`), since asking again is refused again. On that reason
alone (`ReadingTooLarge`) the page draws the bounded pivot from the
answer's rows, and says their limit and what to choose less of. A block
past the first that is too large is refused alone, in the same words,
and the cells read stay. Headings that hold more text than a window may
carry (`VIEW_PIVOT_KEY_TEXT`, 262,144 characters to a block) are refused
for the same reason as they are listed. The refusal belongs to the
answer it was given for: neither the card nor Expand asks again of that
one, and the next, which can have fewer headings, is asked for once in
its turn. A sort a person chose that was in the refused statement is not
kept, so the next answer is read on without it. A pivot of more values
than a view takes (`VIEW_PIVOT_MEASURES`) is bounded before it asks.
Access refused and a reading that expired never bring back rows the page
holds.

Why a reading ended is decided before anything else about its window,
as soon as the window is authorized (`openWindowReading`): its source's
settings or metadata, the row policies, its age, and the revisions the
page read. A window of a reading that ended is out of date, never refused
for what its question or order would meet now (a policy that began
between two windows of rows in no particular order says the rows are out
of date, not "Sort a column"). Two things a window can only learn at the
source are checked once its connection is leased, before its statement
runs, and end the reading the same way: a synced source's copy published
while the window waited for its turn (`copyStands`), and, for a question
in SQL, columns its text no longer returns (below).

**Groups**

"Group rows by", among the table's column settings, names up to four
columns of the answer, in order (`VIEW_GROUP_LEVELS`), from those a view
may group by (`viewGroups` in `core`): a value shown as it is stored; a
time only where it is a bucket, since a time's own values can be finer
than it is shown. It is a setting of the table, stored with its other
settings; absent, nothing is grouped, so stored settings keep their
version. A question and each card keep their own.

- A table drawn from its answer groups in the page (Herceg's
  `groupRows`); a table that reads on groups in the database, level by
  level (the view's `groups`, with the totals' aggregates).
- A group's row says its value and how many rows it holds, and where the
  totals row is on, its rows' totals in the same columns. Herceg writes a
  group's name in the first column, so while the rows are grouped the
  grouping columns are drawn first, outermost first: the name stands in
  its own column, as wide as its values. The stored order is kept, and
  comes back when the grouping is taken off.
- A group opens and closes by its toggle, or by Enter (or Right and Left
  Arrow) on its row. A large group's rows read on as the table's do.
- What is open stays open as windows arrive, through Refresh, through a
  new answer, and through settings that keep the grouping, where the group
  is still there (`drawing/groups.ts` of the web app; Herceg keeps a
  model's own).
- A click on a group's row stands for its groupings' values
  (`gridGroupClick`, `remoteCellClick`).
- In the database, text groups as the engine compares it. Where a dialect
  says its text compares as more than its bytes (`textOrderTotal: false`:
  MySQL's and MariaDB's usual collations set case and trailing blanks
  aside), or a column's collation says so (SQLite's `NOCASE`,
  PostgreSQL's `citext`), "a" and "A" can be one group, where a table
  drawn from its answer keeps them apart. A group's value is one as the
  database groups it, so no two groups of a level tie.

**Values**

Whole numbers past 2^53 travel as their digits, and the database sorts,
groups, and totals them. A window gives the remote grid each such value
as a number with its digits (`RowsWindow.digits`), and so do a group's
totals and the totals row: the column is a number column, and its
cells, totals, and copies say the digits. A window may carry a column as
digits where the cut answer carried it as doubles (a later window
reached a larger value), and the reverse.

- Herceg's group keys are doubles, and two groups of one parent whose
  digits share a double are refused. A column the cut answer carries as
  digits is held as its digits' text where it groups the rows, so each
  group is keyed exactly; a number column that groups the rows and whose
  values a later window brings as digits a double would change is
  refused, with words to group by another column. Such a column is a
  category to the grid, so it is given only the settings a category
  takes (its title, missing text, link, and mappings of text), and not
  its number format, range, or thresholds: each group is said in its
  own digits (`remoteFieldRules`).
- A click on a row read on stands for the digits its window gave with
  the row (Herceg's `rowDigits`) where its double is not the number, or
  the number is past 2^53; elsewhere for the double.
- Decimals arrive as doubles, marked `lossy` where a value had more
  digits than a double holds (Results, above), in a table that reads on
  as in a bounded one.
- A number column no one gave a width fits, at first, its widest value
  as the table writes it among the rows it opens with (a bounded table's
  rows; the rows a table that reads on was cut to) and its heading, with
  its sort mark and, where the rows are grouped by it, a group row's
  toggle and count: at least 120 pixels and at most 240
  (`numberWidth`), so two neighbours past 2^53 show whole. A wider
  number is cut in its cell, and the cell's title and its copy hold it
  whole. A width a person or a saved setting gave wins.

**Clicks**

A cell of a row read on offers what the same cell offers in a table
drawn from the answer: the query library's drills of its value (in a
summary, with its row's groupings), from the row as its window gave it (a
number carried as digits as its digits), and only where the question
offers a drill for it (`canDrill`). A group's row offers the drill its
groupings' values give, and one of its totals the rows that total counts.
A click is read while it is heard
(`remoteCellClick` of `packages/viz`), so a window or an answer that
arrives before its menu opens changes nothing of what the menu is about.
`apps/server/test/window-clicks.test.ts` follows clicks on a row read far
on, on a summary's row, and on a group's row and its totals through the
drill and the server to the rows they select.

**Load**

- Each window is a run: one of the person's turns to prepare and places at
  sources (`perUser`), the time limit, shared executions, and the cache.
  The grid asks at most two windows at once and waits for scrolling to
  settle; a window no longer needed is aborted, which closes its request
  and stops its statement at the source.
- What a window reads of the application database before its run (the
  question at its revision; the dashboard, the card, and its question)
  is read in a turn of the person's, as a dashboard's run reads its cards,
  and so is a download's: no request reads it outside the person's turns.
- So a person dragging a scrollbar takes at most what one person may have,
  and their other tabs get the turns left; other people are not slowed.
- Every window and totals statement writes its `query_executions` row and
  is counted at its source as any run is. The rows of one reading carry
  its id (`reading_id`), so a record of a person's runs can show a
  reading as one line; no screen shows that record yet, and nothing reads
  by it, so it has no index: one comes with the first thing that does,
  since building it blocks the runs a large installation records
  meanwhile.

**Where each part runs**

| Part | Does |
| --- | --- |
| `core` (`view.ts`, `reading.ts`) | The view, the window, the reading, the answer; `ResultSet.readsOn`; which columns a view sorts and groups by (`viewSorts`, `viewGroups`), which the query library and the table's settings both read. |
| `packages/query` | Which columns aggregate, by type; the reading's order; the query a question with a view is; places. |
| `packages/sql` | A window in every dialect (the place, the offset, the limit), groups with their counts, totals. |
| A dialect | Whether it writes an offset, reads a table in its key's order at no cost, and orders text totally. |
| The server | The window routes; access; the reading's token and places, sealed; the skip bound; the record. |
| `packages/viz` (`remote.ts`) | The table's source of windows for the remote grid, over any function that reads a window; the grid's options from the table's drawing, its groups included; what a click on its rows stands for; a fake server of windows for tests (`windows-fixture.ts`). |
| The web app | The function that asks the window routes; the line under the table; loading, failure with Retry, expiry with Refresh; on the question page, a dashboard's card, Browse data, and the SQL editor. |

**What access asks**

- A window is authorized as running what it reads: the question as saved
  at `revision`, the card under its filters at the dashboard's and the
  question's revisions, the composed query. Authorization comes before the
  cache, so a person who lost access between two windows is refused at the
  next.
- Row policies and hidden fields are inside the question's statement, and
  the view is over its result: a window never returns a row or a column
  the whole run would not.
- A view names only columns of the result as the person gets it; a column
  hidden from them is not there to name, and naming it is refused.
- The reading's token is sealed with the installation's key for the person
  and for what is read (the question at its revision with its values, the
  card at its revisions under its filters, the query with its values), and
  opened only once the window is authorized, before anything else about
  the window is decided. A token that does not open
  is refused as expired, and nothing says why. It holds a digest of the
  row policies its first window applied, with the person's attributes, one
  of what its question stands on, and for SQL one of the columns.
- A place is sealed for its reading and its list. It holds values as the
  answer shows them, which the person read; nobody reads it, and it works
  nowhere else.
- Every value, a place's included, is a bound parameter; every identifier
  is quoted by the dialect.

**A pivot's statements**

A view can describe a pivot in place of the table's groups, sort and
totals. It names one grouping down, one across, up to six aggregates and
the totals to show, the order and bound across (up to 1,024 columns), and
an order by keys down, cells at specific keys across, or totals. Version
1 remains unambiguous. A reader without this option rejects the extra
field in the strict view, and a view without it keeps its meaning.

Each part is a structured query over the question (`windowQuery`). The
question itself can be in SQL. It runs with the same access, policies,
turns, limits, cache, cancellation and logging as a window of rows.
For both tables and pivots, the footer shows a wait or a running
statement when the server reports one. A wait stays visible until
every window waiting either gets its turn or ends. A restarted engine
gives the server's message and Retry, as for other failed queries.

- `across` groups by the across key and takes the first keys in order,
  each with its records and, for a totals row, its measures over every
  row. Missing is a key of its own on either axis and sorts last.
- `totals` counts records and distinct keys on each axis, including
  missing, and with both totals computes the grand total, which includes
  every key, even those past the bound. Neither of the two grows with the
  number of keys.
- `pivot` counts the records of each group down and those under each
  heading of a block, and aggregates the values matching each bound key.
  The row total includes every record in the group. Where the statement
  groups the whole input, it also counts all groups and sums their
  counts, and the counts under the block's headings, with window
  functions before selecting the page. A place on the key down can
  narrow the input, so a continuation in that order omits these whole
  counts.
- `cells` is the same of rows read before, named by their keys down (512
  at most, `VIEW_PIVOT_ROWS`), under another block. It groups those rows
  alone and orders nothing.

So a pivot opens in three statements, however many keys it has, and a
block of its cells is one more. Rows are put in order once: the first block
read of them (`pivot`) settles which they are, their order and their
totals, and every other block (`cells`) is of those. An order by a cell or
a total is the dear part, and doubles a database adds up again can end in
another digit, which would move a row or change a total between two blocks.
Rows are read from their place again, in full, where they cannot be named:
a key down that is a double, which a database need not find by the number
it gave, more text than a request carries, or more values than the engine
binds.

The inputs are the values of the answer. Text groups by its exact bytes,
times by epoch millisecond, exact decimals by value before projecting
their digits. A sum adds the non-missing values. The named aggregate
`only` projects the conditional input once, groups its minimum and
maximum and compares them in their own type: text by its bytes, so texts
a collation finds equal are several, and yes and no as 1 and 0, since not
every engine orders them. A step below the cells writes each column of
yes and no so once, and every heading reads it by name. It returns the
common value where they agree and a separate flag where they differ. No totals are
asked when a measure does not add up. A cell sort puts values in the
chosen order, then several values, then missing, then absent (zero
records). The place holds the rank and value of each such sort and the
key down that settles ties.

Text on either axis, and text a cell is sorted by, is in the order of its
bytes in UTF-8, which is that of its code points, on every engine
(`Dialect.textBytes`, `Dialect.groupedText`). A column's collation can put
two different texts at one place, or change with a server's libraries, and
the headings, the digest that seals them, and the place each page
continues from need one order that tells every two texts apart. It is
neither the collation's order nor UTF-16's, so the source declares text in
the database's order and the grid never sorts it.

A statement past an engine's size or number of parameters is refused in
words of the pivot, whichever part it reads: the compiler is told what the
statement is for (`CompileOptions.reads`).

A window carries the keys of its block, 64 at most, the key before them,
and whether any follows. They are what someone sent, so they are bound
as values, read under the same access and policies as the first window,
and checked before anything is asked of the source: the server seals the
axes, measures, totals options, heading order and bound into the
reading, with a digest of each block it gave out (`PivotKeys`), begun
with the key before it. Keys it did not give out are refused alike,
whether the source holds them, a policy hides them from the person, or
they are nowhere. A row named that is not there, for whichever of these
reasons, is left out of the answer. So is a key a sort names: it orders
the rows as one without records. If a limit cuts the list of keys before
the bound the server also seals the place to continue from. A row sort
keeps this reading and its totals. Each place still binds the full
order, so changing the order discards places and loaded blocks. A block
is read once it comes into view or receives focus, never ahead, two at a
time: a sort by a cell or a total orders the whole input for each block
of rows, and the grid is told once, for every sort, whether it reads
ahead. Refresh starts over with the headings and totals.

The grid holds the values. What it has no place for is whether a cell
stands for one record, which a click opens, and the rows as they were
first read, which the next block across names. The model
(`ReadingPivotModel`) keeps both beside each block of the grid's, a byte
a cell, and lets them go when the grid lets the block go, or the rows.
The grid keeps at most 16 blocks, within 8 MiB, by how near they are to
the cells in view, besides those in view, focused or drawn, so there are
as many of these: 32 KiB for a block of 512 rows by 64 headings. If a
place is too long the grid shows the rows through that place and the
footer gives the reason.
A grid revision has a fixed length. If a later block reaches a stop,
the source keeps that block while the grid takes the shorter length
on the same reading. Totals still cover the whole answer.

**Herceg's conformance**

The table's source declares what the database does otherwise than
Herceg's defaults (`tableSchema` in `packages/viz`): text in the
database's order, whatever its engine (`textOrder: "source"`); text equal
as the dialect declares (`textEquality`: `identical` where its text
orders totally, `textOrderTotal`, else `source`), which the answer the row
limit cut carries (`ResultSet.textEquality`); and no infinities
(`infinities: false`), since the server sends a double's as missing.

`apps/server/test/windows-conformance.test.ts` runs Herceg's fixtures for
a remote source (`herceg/grid/conformance`) against that source, reading
through the query window route of a test server on SQLite. Of their 108
steps, 33 pass, 8 assume UTF-16 order or infinities and do not apply,
and 67 are left out. The 27 pivot requests account for 9 passes (three
sets of cells, one of 130 keys across, and six invalid requests), one
UTF-16 order assumption and 17 omissions (11 bucket requests, five with
several keys down, one with a header filter).

| Left out | Why |
| --- | --- |
| Steps that filter | A table is filtered by the page's filters; the source refuses a filter of the grid's (`unsupported-query`). |
| The check of a source's own text order and equality | It filters by each group's key, which the source refuses: Herceg's fixtures do not check the order and equality the source declares. |
| Steps grouping by a time's bucket or a number's bin, or naming the zone or week start that shape them | The database groups a table by its columns' values only (below); the source refuses buckets and bins. |
| Pivots with several keys down | The view has one grouping down. |
| Steps that insert rows | They expect a snapshot to hide rows added after it; a reading of a live database claims no such thing (What a snapshot is, above). |

**Not in this piece**

- Groups by a time's bucket or a number's bin, including a pivot's axes.
- Several keys down, and a pivot computing a question's own measures
  again from their input rows, such as averages and distinct counts.
- A combined question over several data sources, public links, and signed
  embeds: their tables stay bounded.
- Filtering in a table's headers, beyond the page's filters and drills.
- Agents' tools: `run_query` takes no window.

**Measured**

On a table of 50 million rows made for it (an id that is the key; a time,
a text column of 100 values, a double, a whole number, and a text column),
the same rows on each engine: PostgreSQL 17 (with its key as an index,
default `work_mem`, two parallel workers), DuckDB (stored in key order,
and shuffled), and ClickHouse (`MergeTree` ordered by the id). Windows of
128 rows compiled by Novi's compiler, the median of three warm runs;
ClickHouse's rows read by its own account.

| Window | PostgreSQL 17 | DuckDB, in key order | DuckDB, shuffled | ClickHouse |
| --- | --- | --- | --- | --- |
| Some rows, no order | 0.8 ms | 1.5 ms | 4.0 ms | 4.5 ms (8,192 rows read) |
| First, by the key | 0.5 ms | 2.2 ms | 39 ms | 3.6 ms (8,192) |
| By the key, offset 100,000 / 1 million / 10 million | 4.1 / 42 / 461 ms | 25 / 6.4 / 13 ms | 283 / 793 / 930 ms | 9 / 44 / 370 ms (to 10,010,624) |
| By the key, after a place at those depths | 0.5 ms | 1.3 to 2.6 ms | 98 to 164 ms | 4.9 to 5.3 ms (16,384) |
| First, by a column no index serves | 1.8 s | 134 ms | | 268 ms (51 million) |
| By it, offset 100,000 / 1 million / 10 million | 8.0 / 6.8 / 7.8 s | 256 ms / 1.0 s / 1.4 s | | 485 / 706 / 1,260 ms |
| By it, after a place at those depths | 1.5 to 2.1 s | 183 to 203 ms | | 262 to 311 ms |
| By it, then by every other column | 1.6 s | 189 ms | | 506 ms |
| Groups of the text column with their counts | 1.4 s | 25 ms | 20 ms | 60 ms (50 million) |
| One group's rows (500,000), first / offset 100,000 | 1.7 / 656 ms | 2.8 / 60 ms | 91 / 99 ms | 3.6 / 88 ms |
| Totals: count, sum, average, earliest, latest | 1.2 s | 27 ms | | 193 ms |
| Count alone | 551 ms | 0.5 ms | | 1.6 ms (from its parts' counts) |
| A stage over the question, by the key: first / after a place 1 million deep / offset 1 million | 0.5 / 0.6 / 66 ms | 2.4 / 3.5 / 7.1 ms | | 1.8 / 1.9 / 22 ms |

The pivot measurement uses the same 50 million rows, with one warm-up
and three runs including the result read, without the application cache.
The question sums the double by key and UTC month (12 months). The
pivot sums by key down and month across with both totals. For text
(100 keys) read 32 groups and continue after g70. For numbers (id
modulo 1,000,000) read 128 and continue after 899,999. Also read the
headings, totals and a page sorted by January descending. There are
no timings here for statements with the whole counts and cell ranks.

A place on the grouping key can narrow the input before grouping. A
sort by a cell or a total can cost the whole grouping on every window.
The same time and memory limits apply. A window the data source cannot
reach is refused in the table's words, with the same advice to scroll
from the rows above, sort the other way, or filter.

A window of 2,000 rows by the column no index serves took 1.1 s on
PostgreSQL and 321 ms on ClickHouse, against 1.6 s and 185 ms for 128:
the sort, not the window, is the cost.

A million rows at one instant, read on by it a window at a time from the
place after each (by the key and without one, both ways, windows of 7,777
to 10,000 rows): each window costs about what the one before did. No index
serves the order, so each window sorts what is left. That every row comes
once, and that a window skips only the row its place is at, is held on
few rows by `windows-ties.test.ts` of `packages/sql`.

| Engine | First window | Median | Last |
| --- | --- | --- | --- |
| PostgreSQL 17 | 52 to 57 ms | 101 to 109 ms | 80 to 93 ms |
| PGlite | 239 to 272 ms | 470 to 493 ms | 344 to 445 ms |
| ClickHouse | 9 to 20 ms | 10 to 12 ms | 3 to 11 ms |
| DuckDB | 20 to 30 ms | 17 to 19 ms | 1 to 8 ms |
| SQLite (milliseconds stored as a whole number) | 23 to 25 ms | 37 to 39 ms | 27 to 28 ms |

The skip bound, through the server: on the same 50 million rows, a
table's windows of 512 rows asked of the window route, each of a reading
of its own past the cache, the median of three after one to warm. The
first window of an order, then one 100,000, 1 million, and 10 million
rows past the place after it. Memory by the engine's own account:
ClickHouse's `memory_usage`, and PostgreSQL's temporary files
(`log_temp_files`). The DuckDB host's memory covers all its statements
together.

| Order, engine | First | 100,000 past | 1 million past | 10 million past | Memory, first / past |
| --- | --- | --- | --- | --- | --- |
| By the key, PostgreSQL 17 | 7 ms | 13 ms | 65 ms | 603 ms | within `work_mem` |
| By the key, ClickHouse | 18 ms | 26 ms | 58 ms | 464 ms | 0.3 / 26 to 75 MiB |
| By the key, DuckDB with disk | 15 ms | 1.2 s | 1.3 s | 2.0 s | |
| By a column no index serves, PostgreSQL 17 | 4.0 s | 17.4 s | 17.4 s | 19.0 s | none / 2.5 GB of temporary files |
| By it, ClickHouse | 464 ms | 907 ms | 1.7 s | 2.5 s | 97 MiB / 0.9 to 1.4 GiB |
| By it, DuckDB with disk | 679 ms | 3.0 s | 3.0 s | 4.4 s | |
| By it, then every column (no key), PostgreSQL 17 | 6.1 s | 20.3 s | 21.4 s | 21.0 s | none / 3.2 GB of temporary files |
| By it, then every column, ClickHouse | 324 ms | 622 ms | 1.0 s | 1.7 s | 79 MiB / 1.0 to 1.3 GiB |
| By it, then every column, DuckDB with disk | 525 ms | 2.0 s | 2.0 s | 2.9 s | |

A million rows past a place costs from three to ninety times the first
window of its order on every engine, so the bound stays 100,000. Past
what a top-N sort keeps in memory, PostgreSQL sorts every row on disk
however far the window is. DuckDB as a data source is set up by default
(2,048 MB, no disk) refuses every window 100,000 or more past a place on
50 million rows for memory: its planner takes a place's condition to keep
a fifth of the rows and, where the rows skipped and kept pass 0.7% of
that, sorts them all rather than keeping the first; its first windows
take 15, 574, and 551 ms. With "Use disk when memory runs out", the
windows above. Without it, a person who jumps that far reads the
reading's refusal: the data source cannot reach these rows from the
last ones read, and to scroll to them from the rows above, sort the
other way, or filter.

A pivot, through the server: ClickHouse, ten million rows made for it,
summarized to six sums by store (20,000 of them) and day of a year, read
as a pivot of stores by days with both totals. Six measures and a totals
column leave room for 169 days. Windows of 512 rows, past the cache, the
median of three, on a machine doing other work.

| Step | Statements | Time |
| --- | --- | --- |
| Open: the headings, the first 512 rows, the first 64 days | 3 | 5.1 to 8.6 s, of which the headings and the totals are 0.5 to 0.9 s |
| Days 65 to 128 of those rows | 1 (`cells`) | 1.0 s |
| Days 129 to 169 of those rows | 1 (`cells`) | 0.4 to 0.7 s |
| The same days, the rows put in order again | 1 (`pivot`) | 3.0 to 3.6 s |
| The next 512 rows under the first 64 days, sorted by a day in the third block | 1 (`pivot`) | 4.7 s |

A sort by a day costs the same whichever block the day is in.

### Summary tables

Planned. A summary table holds one table's rows already grouped, so that a
question the summary covers reads thousands of rows instead of billions.
The first version uses summaries the warehouse already keeps (a
materialized view, a rollup table an administrator's pipeline maintains):
the administrator declares what a summary holds, and Novi routes to it.

| Part | Design |
| --- | --- |
| Declaration | A summary table, the table it summarizes, its time column with its unit and the time zone its buckets were cut in, its grouping columns, and for each measure how it was made and how it merges: counts and sums add; smallest and largest take the smallest and largest; an average is kept as its sum and its count of non-missing values. Exact distinct counts do not merge and are not offered. |
| Routing | A phase between prepare and compile. A query is answered from a summary only when equivalence can be shown: one table, no joins; every grouping and filter is on a grouping column of the summary; every period filter starts and ends on the summary's bucket boundaries; the report zone and week start are those the buckets were cut in, or the buckets are fine enough to be regrouped exactly on the report zone's calendar for the whole period asked for; every measure has a merge. Otherwise the table itself is read. The run says which, and how fresh the summary is. |
| Access | The person needs their grants on the summarized table, and its row policies apply to the summary's rows, which is possible only when a policy reads grouping columns alone; otherwise no routing. A summary table is not offered as a table of its own unless an administrator grants it. |
| Freshness | What the summary covers is declared or read from it (a high-water mark column), and a query for a period beyond it reads the table. Cached results carry the summary's generation. |
| Kept by Novi | Later: Novi refreshing a summary in a schema the administrator names, through a separate connection that may write there and nowhere else, with windows published whole, late and corrected rows handled by stated rules, and what is covered recorded per window. A store of Novi's own for sources that cannot be written to is not planned until its ownership, disk use, and backups are designed. |

### Proving it

A release that names a warehouse as supported has passed these, on real
partitioned data in that engine where it can be run, and on generated
data otherwise:

- a dashboard of many cards opened by many people at once, on several
  servers, reads the warehouse once per distinct statement and stays
  within the source's limit (in the server's tests: 200 runs of 30
  statements on three servers reach a slow source as 30 statements, at
  most its limit at once; the limit holds while servers join and leave;
  the waiters of a server that died are answered by a second execution
  after its lease);
- a client that stops reading, a result at the byte limit, and many of
  both, leave the server's memory within its limit;
- cancelling is confirmed in the engine's own log;
- a download of millions of rows is complete, exact, and held nowhere;
- period filters, day filters, and drills read only the partitions and
  blocks that match, by the engine's own account of what it read;
- sync and profiling of a source with thousands of tables stay within
  their budgets;
- opening a table, profiling it, and a value list of one of its fields
  read within a small multiple of the rows they return, by the engine's
  own account of what it read, on a table with a key and one without.

Measured on generated tables, twenty million rows on ClickHouse and
MariaDB and three million on the others, with no sort written before
and with some rows after (the rows read, and the time where the engine
does not report them):

| Engine | Table | Opened (2,000 rows) | Profiled (10,000 rows) | Value list (100 values) |
| --- | --- | --- | --- | --- |
| MariaDB 10.6 | Without a key | 20,000,000 → 2,001 (4.5 s → 1.4 ms) | 20,010,000 → 20,000 (5.6 s → 4 ms) | 20,000,000 → 101 (5 s → 0.1 ms) |
| MariaDB 10.6 | With a key | 2,001, unchanged | 20,000, unchanged | 20,000,000 → 101 (4.6 s → 0.2 ms) |
| ClickHouse 26.11 | Without a sort key | 20,000,000 → 4,002 (47 → 5 ms) | 20,000,000 → 20,000 | 20,000,000 → 261,636 |
| ClickHouse 26.11 | With a sort key | 8,192, unchanged | 24,576, unchanged | 20,000,000 → 261,636 |
| PostgreSQL 17 | Without a key | 3,000,000 → 2,001 (77 → 1.2 ms) | 3,000,000 → 10,000 (99 → 2.9 ms) | 3,000,000, unchanged (80 ms) |
| PostgreSQL 17 | With a key | 2,001, unchanged | 10,000, unchanged | 3,000,000, unchanged |
| PGlite | Without a key | 3,000,000 → 2,001 (426 → 4 ms) | 3,000,000 → 10,000 (452 → 4.2 ms) | 3,000,000, unchanged |
| DuckDB | Either | 122,880 → 4,049 | 152,880 → 50,240 | 3,000,000 → 24,576 |
| SQLite | Without a key | 119 → 0.3 ms | 124 → 4.4 ms | 388 → under 0.1 ms |
| SQLite | With a key | 0.3 ms, unchanged | 4.2 ms, unchanged | 376 → under 0.1 ms |

ClickHouse and DuckDB read in blocks (8,192 rows a granule, 2,048 a
vector), and ClickHouse's distinct reads blocks until it has the values.
PostgreSQL's distinct values are a hash of every row, as above. The
first rows or groups by a stored double are measured in
[Structured queries](#structured-queries).

## Visualizations

A visualization is a definition registered under an id, in two parts: what
the picker needs at once, and an implementation loaded when it is used.
Each built-in one is a folder of `packages/viz/src/visualizations/` with
both parts, listed in `definitions.ts`; one from outside the package is
registered with the same call. The web app knows visualizations from the
registry alone. [Adding a chart type](extending.md#adding-a-chart-type)
says how.

| Member | Does |
| --- | --- |
| `id`, `name`, `icon`, `group`, `skeleton` | Shown in the picker: the icon as its shapes, the group a built-in one or its own; the skeleton while it loads. |
| `example()` | A result it draws and settings a person set, loaded only when asked for: the developer gallery and the web app's tests draw every registered visualization on its own. |
| `suitability(columns, stats)` | How well it fits a result (its columns' roles, row count, distinct counts), with a reason when it does not. |
| `panel` | The settings panel as sections of controls: column pickers, choices, toggles, numbers, colors, formats, and settings repeated per series or per column. Every panel shows its sections in one order, read from what each holds (`orderedSections`): names and colors, then the data mapping (closed while the automatic mapping stands), then the rest. |
| `settingsVersion`, `upgrades` | The version of the shape its settings are stored in (1 where left out), and a step from each older version, with settings stored at it for the tests. |
| `resolve(columns, stats, stored)` | Complete settings: what the person set, filled in from the result, with an issue for each stored setting it could not keep and why (`gone`, `dropped`, `unfit`, `invalid`, `unmet`). |
| `build(input)` | What to draw, and how to read a click on it. A chart names each mark drawn of the result's rows, with its table, and each other mark (a goal, values written on marks, a total) as an annotation, and gives the words of a line that says something of the whole chart (`lines`: its goal) and the amounts Herceg's own sentences are only near (`said`). |
| `variations(columns, stats)` | Settings worth drawing a result with besides the panel's choices and toggles, for the suite every visualization is held to. |

- **Settings are stored sparse.** A question stores only what someone
  changed, and its chart type stays "automatic" until someone picks one, so
  a chart adapts when its query changes instead of breaking. They are
  stored with the version of their shape (`Visualization.version`, left
  out for 1, so settings saved before there were versions read as 1):
  older ones are brought up through the implementation's steps before
  they are drawn or edited (`upgradeSettings`); newer ones are not drawn,
  and the chart says a newer version of Novi made them and offers its
  table, which draws without them. "Automatic"
  is a ranking over the registry: the fitting visualization that asks most
  strongly to draw the result ([The automatic choice](extending.md#the-definition)).
- **`build` returns a drawing**: Herceg chart options, a grid, a pivot, a
  tile (a number, a trend, a progress bar, drawn by Novi), or an element
  the visualization draws itself (mounted with the result, its settings,
  size, colors, and a click callback; updated; destroyed; and written as
  SVG for exports where it can be). Definitions call Herceg's own
  functions (`line`, `bar`, ...), so anything Herceg can draw, a
  definition can, and anything else it can draw itself.
- **A visualization is never drawn as something it was not saved as.**
  Where a column a setting chose is gone from the result, it is not drawn:
  the page says which setting and column ("Y axis: “Revenue” is no
  longer in the results.") and offers to choose again where it can edit.
  The column is named as the person saw it where the saved settings hold
  that name (its title, its series' title, or the title written for it
  on the part that chose it alone), and by its name in the database
  ("sum_total") only where they do not.
  Where two pickers that may not share a column were both saved with one
  (`ColumnControl.apartFrom`), the one read later is not drawn either:
  "Split by and X axis cannot both be Team.". A column in a table's
  lists (its order, hidden columns, bars) is dropped and the rest kept. What is written for a column a picker chose
  (a title, the settings of each series its values name) goes with that
  column and is read only for it (`ColumnControl.owns`,
  [How settings are stored](extending.md#how-settings-are-stored)). Any
  other setting drawn otherwise than set is said, and so is a pivot whose
  rows are shown as a table ([Large tables](#large-tables)).
- **What changes the reading is said wherever the drawing is read**: beside
  it, in its accessible description (a chart's own, which ends with
  them), and in its pictures and exports (as text a reader sees under
  the drawing), in the same words, from one list
  (`Drawn.notices`, `noticesOf`): the rows cut short, rows not drawn, rows
  drawn otherwise (cut off, gathered as "Other"), then the
  settings not used as saved. A notice names a setting by its label in the
  panel and says what is shown instead ("Order could not be used as saved;
  “As in the results” is shown."; "Color of Books could not be used as
  saved; the automatic color is shown."), a column by the name it was
  saved under, a format refused in its own words ("The saved format
  cannot be used for Count; its usual format is shown."), never a stored
  key, a stored value, or a library's message; where the panel has no
  control for a stored key, "A saved setting could not be used.". Several
  settings of the wrong kind are one line with their count ("3 saved
  settings could not be used.") that opens to each. The settings panel
  lists them in the same words (`resolveSettings`). No stored value is set
  aside in silence: a number outside its control's range is brought into
  it and said ("Most slices could not be used as saved; it is 50."), and
  a gauge's bands are put in order of their ends (which changes nothing a
  band covers), those that cover no part of the dial and colors that
  cannot be used said. `test/silence.test.ts` stores every setting of
  every panel as a wrong value of its kind and holds that it is drawn or
  said.
- **A picker offers only what its chart takes there.** What a picker
  needs of a column is its filter (`ColumnFilter`), read against the
  result's values: a column its chart would refuse for this result is not
  offered (bars along single times, a radar of fewer than three spokes, a
  funnel summing steps of a number that does not add up, an axis along
  which rows would be drawn over each other); a column stored before is
  still drawn or refused in place of the drawing, saying what to change.
  Which pickers may not
  share a column is declared once, on either of a pair
  (`ColumnControl.apartFrom`: a chart's X axis and Split by, a pivot's
  Rows and Columns, a Sankey's From and To, a scatter's bubble size and
  coordinates). The panel (`offeredColumns`) and `resolve`
  (`SettingsReader`) read the same declaration: a picker does not offer a
  column a picker apart from it stores, and an automatic choice moves off
  a column a person chose. A picker that must hold a column and was so
  left with none says under itself what to choose: a column there, or,
  where the pickers apart from it hold all it takes (Split by given a
  bar chart's only grouping), another column for those, named
  (`holdersOf`; "Split by holds what fits here: choose another column for
  Split by."). A map takes any number a person chooses for its
  latitude and longitude; only its automatic choice looks for coordinates.
- **The browser never combines rows of a measure that does not add up:
  no sum, share of a whole, stack, "Other", or total.** Comparing two
  values of one measure combines nothing and is allowed for any measure:
  the change between two periods, a value against a goal. Measures that
  add up are sums and counts (`isAdditive`). Stacks, shares (pie, funnel,
  treemap, sunburst, Sankey), a pie's "Other", a histogram's bins, a
  pivot's totals and its cells of several rows, a heatmap's cell and a
  radar's vertex of several rows (`reduce: "sum"`), a table's totals, and
  a sort by total take only those. A measure that does not add up (an
  average, a distinct count) is drawn side by side instead of stacked,
  sorted by its largest value, and a part of a whole does not fit it
  ("Needs a number that adds up"). A funnel compares its steps and adds
  nothing up: it takes any measure, with one row for each step where the
  measure does not add up. Under such a measure a table's totals cell is
  empty; its accessible name says the measure is not totalled ("Average
  is not totalled", Herceg's `noTotalName`). "Total" stands under the first shown column that is
  not a measure, wherever columns are moved or hidden, and under no
  measure; with none shown, the row alone is named "Total".
- **No mark covers another.** A chart along an axis fits where each row
  has a place of its own along it, however many places there are, or one
  place and one more grouping (not a time) that splits its numbers into
  series; otherwise it does not fit, says why, and the automatic choice
  draws a pivot or a table. Whether two rows share a place is known exactly
  up to the row limit (`ColumnStats.unique`), where the count of a column's
  values stops at 1,000: a daily line over ten years fits as one over a
  month does. So do a trend, whose last period has one before it, and a
  waterfall, whose running total is read as a line once its steps are thin.
  A funnel is not drawn along an axis: its steps share the chart's height, so past
  eight it ranks below a table. One a person chose is drawn however long
  where its number adds up, and to 1,000 steps where it does not. Several
  numbers split by a grouping draw a series for each pair of number and
  value ("Revenue, North"); stacked, each number stacks apart. Lines and
  areas are drawn in the axis's order whatever the rows' order. Bars along
  times need times grouped by a unit: Herceg makes bars as wide as the two
  closest times allow, so a combo along single times draws its measures
  as lines unless one is set to bars. A combo's bars on different axes stand
  side by side, along names, times, and numbers alike. Bars and areas start at zero,
  which a logarithmic axis does not have: an axis with either on it stays
  linear, and the settings say so.
- **Names along an axis are Herceg's to lay out**: under a plot flat, then on
  up to three lines, then turned, some left out only where bands are thinner
  than a line of text; beside a plot one above the other, shortened to three
  tenths of the drawing's width. They are shortened at their ends, or in the
  middle where two would read alike. A tooltip and the keyboard read each whole.
  A chart whose axis is one of its own (`guides`) takes that over, so one of
  names has none, but a timeline: its lanes have several lines, thinner than a
  name, and it chooses the ones that carry one.
- **Measures of sizes far apart can have separate axes.** A combo or line
  chart ranks unsplit measures by their largest absolute value. A jump of
  tenfold or more between neighbours starts a group. With two groups the
  smaller goes right. With three, the smallest group of one takes an axis
  of its own, the larger remaining group goes left and the smaller goes
  right. If none stands alone, there are more groups, a peak is zero or
  missing, or the left scale is logarithmic, all share the left.
  Choosing an axis for any measure keeps each choice and puts the rest on
  the left (`withAxes`). Measures split by a grouping share one axis.
- **A measure's own axis** (`seriesSettings[measure].axis` set to `own`)
  stands outside the shared right axis. Each stands alone, in measure
  order. `valueAxes` groups the marks and their labels. An axis is named
  by its measure, and measures of one name are numbered in the chart's
  order ("Sales", "Sales (2)", `measureNames`), as they are wherever a
  goal's measure is chosen or named. Each linear scale runs through zero
  on a chart with several axes. Only the left can be logarithmic or have
  set ends (`yMin`, `yMax`), and only its values count towards rows cut
  off.
  An axis holding one measure takes its title and format. With named axes
  it takes its color too. Small cards leave off titles. Each axis too
  wide to fit is named in the notices. The measure stays in the plot,
  tooltips, keyboard readings and exports. `test/axes.test.ts` checks
  the choices and reads the scales and marks from the drawing.
- **A goal is one measure's** (`goalFor`; the first where none is
  stored) and reads on that measure's axis, whichever it is. Where
  measures always share one axis (bars, areas, a chart split by a
  grouping) there is no measure to choose, and the goal is that axis'.
  One set for a measure the chart does not draw stays stored: it is
  drawn for the first, a notice names both (one the chart draws by the
  name the chart gives it), and it is drawn for its own again once the
  chart draws that. Every chart with a goal draws it with
  `goalOf` (`charts/goal.ts`), which decides the rest and gives all that
  is said of it with the line, so nothing speaks of one that is not drawn:
  - *Whether it is drawn.* The axis must be able to show it: a
    logarithmic one has no zero or below, the ends a person set hold
    still, and a stack to 100% shows shares of its places. An end left
    open grows to hold the goal. One the axis cannot show is not drawn or
    described as drawn, and one notice says so with its value: "Goal
    (1,500,000) is outside what the chart shows."
  - *What is said of it*, once, in the drawing's `lines`: its name, whose
    it is where the chart draws several measures, and its value in that
    measure's format, a share on a stack to 100% ("Goal for Conversion:
    15.0%"). The line's label says it all where there is room, and the
    goal's name alone where there is not. Where values are written on the
    marks it leaves out the value ("Goal for Conversion"). The chart's
    description, the keyboard's reading
    of a place (`i`), a picture's description, and a report's text say it
    whole, once.
- **A pair of a number and a value** is a series of its own: its key is
  `pairKey(measure, value)` (`["sum_cost","North"]`), and it takes a name
  and a color of its own. Herceg's scale and names take it by its parts
  (`seriesPair`: `{ field, value }`), never by its written name, which two
  pairs may share. Unnamed, it is its number's name and its value's,
  number first ("Revenue, North", `pairName`): pairs are listed, colored,
  and stacked number by number, so a legend reads in runs of one number.
  Up to the palette's eight
  pairs each has its own color, the first number's pairs those of their
  values; past it, each value's color, the numbers told apart by the
  legend and their stacks (a color saved for a pair or a number, which
  is not shown then, is said). A color saved for a value or for a number
  still applies to its pairs, a pair's own first.
  Past twenty series the picker ranks such a chart low.
- **Every series is named where there is room to name it.** On a phone
  and in a small card the legend goes above or below the plot, its names
  wrapped or shortened (`isSmall`); axis titles, a pie's names in place,
  and a scatter's or a map's key of sizes give way first (the legend
  leaves that key out alone and keeps the colors' names). Sizes with no
  colors are named by their key alone, where there is room. The budget
  includes the size title, its formatted numbers and up to three circles.
  A notice names the size field when its key does not fit. A legend above or below
  the plot takes at most a third of the room the plot would have without
  it (less where the title of the axis below has several lines) in a card, and half in a drawing as tall as an expanded card or a
  page, or where a finger is the page's primary pointer, whose entries are
  taller (`legendOption`); one that would take more is left out, so the
  plot keeps its room at every size, and the drawing says so: "200 series
  are drawn with no legend, for want of room to name them; point at one
  to see its name." (a notice of series drawn otherwise; their names stay
  in tooltips and in a larger drawing). Whether a legend fits is Novi's
  estimate, made before drawing so it can be said: Herceg's own layout
  of entries in rows, with Herceg's text estimate, which the suite holds
  equal to Herceg's static layout; Herceg's `maxShare`, half as large
  again, keeps the plot in its drawing should a page's fonts lay it out
  deeper. For a finger the estimate is of the taller entries
  (`VizContext.touch`), but for a key of colors that only explains (bars
  colored by a grouping, a waterfall's), whose entries nobody presses. A
  legend beside the plot wider than a third of the drawing, or
  taller than it, goes below. Every series is drawn however many there
  are: their rows are the answer, and the notice says what is not named.
  Charts that name their parts where they draw them (funnel, treemap,
  sunburst, Sankey) need no legend. `test/small.test.ts` holds it for
  every visualization at seven sizes, with the fixtures and with 2, 20,
  and 200 series: each series is named or the notice says it is not, and
  the plot stands inside the drawing, at least a quarter of its height and
  half its width.
- **An axis may shorten; nothing that names one value does.** A value
  axis of large numbers writes its ticks short ("20K", "1.5M"); a
  tooltip, the keyboard, a value label a person turned on, a table, and a
  download write each value as its column does, in full: Herceg's axis
  `format` writes its ticks alone (`valueAxisFormat`), and Novi gives no
  `tooltipFormat`.
- **An axis of whole numbers ticks at whole numbers** (`wholeTicks`):
  where every measure on a value axis is whole by its base type (a
  count, a distinct count, a sum, least, or greatest of whole numbers, a
  whole-number column), Herceg ticks it no finer than 1 (`ticks: {
  finest: 1 }`), stepping by 2, 5, 10, ... where labels would meet. Bar,
  row, line, area, combination, waterfall, a histogram's heights, box
  plot, scatter, and candlestick axes take it; an average, a log axis,
  and shares do not. `test/whole.ts` holds every chart to it.
- **A time axis says its year once, and each bucket reads with it**
  (`timeAxisFormat`). Minutes, hours, days, weeks (by their first
  day), months, quarters, and years take Herceg's calendar labels: the
  first written whole, the others to the unit, a boundary as the larger
  unit ("Feb 2024 · Mar · Apr", "Q1 2024 · Q2 · Q3", "Mar 10, 2024,
  09:00 · 10:00"), and a lone bucket as it reads ("Jan 2026", "2026").
  The year is said again wherever it changes between two ticks, weeks
  stepping past a new year included ("Oct 28 · Mar 17, 2025"). A format
  a person chose is written as the column writes it, whole at each
  tick. Every tick stands at a bucket's start, going no finer than the
  unit (`ticks: { finest }`, a person's format too), weeks too: the
  chart's weeks start on the weekday its first bucket starts on, in
  the result's zone (Herceg's `weekStart`, `weekStartOf`).
  `test/time-axis.test.ts` holds weeks from three days, at two widths,
  across a clock change, and quarters.
- **A value written on a mark reads as its tooltip writes it.** Values
  on bars, lines, areas, stages, and dials are written as their column
  writes them; on a stack to 100% Herceg writes each bar's share on the
  bar and in its tooltip by one rule, so no share above zero reads 0%
  and none below the whole reads 100%. Herceg's waterfall labels write numbers
  in a format of their own, so a waterfall's values are Novi's text over
  each step, in the column's format. The suite reads every number written
  on a mark, inside a stack's segments too, and holds it to the tooltip
  that writes the same value (`labelTooltipFaults`).
- **Values written on marks keep off one another.** A combined chart's
  "Show values" writes each bar's value where it stands and moves a
  line's or an area's off them (one group of labels, Herceg's
  `overlapGroup`), leaving out one with no free place. A goal's name
  moves off the values beside it, or gives way where there is no room
  (a small card's bars).
- **Lines and a combo's lines and areas** draw a dot at each value ("Dots
  at each value") by default where a series has at most 24 values; an area
  only where it has one series, or series of one value each (an area of one
  value is its dot). The edges of several areas show their values.
- **Tables and field displays are made once per result**, outside the
  definitions: `toHercegTable(result)` and `fieldRules(columns, settings)`.
  Formats are Herceg's field displays, stored as they are, so one setting
  writes a value the same way on an axis, in a tooltip, in a legend, and in
  a table cell. A date or timestamp column with a value before year 1 in
  the report zone shows the era by default. A time grouping keeps its
  unit's format, and an explicit field format takes precedence. A column of
  whole numbers is written with no places after the point by default; where
  the result holds a fraction in it, as a decimal column is. A key's default
  stays.
- **Novi shortens only large numbers, and never so a number says
  something else** (`single.ts`). A tile writes a value of a thousand or
  more short where the card is narrow ("12.3M"); a smaller one in full, to
  its significant digits, so no value that is not zero reads 0 and none
  changes its sign. A size changes how much of a number fits, never what
  it says. Two values a trend compares are written in full, and with more
  significant digits, finer duration units, or more decimals in a pattern
  where their format writes them alike. If they still agree, both values
  appear in full, so two
  different values never read the same beside a change; the change is
  written in whole percents from a tenth up, and to two significant digits
  below. A progress tile writes its share as Herceg writes the shares it
  reckons on a pie, a funnel, a treemap (`shareText`): to a tenth of a
  percent, up to three decimals where fewer would read a share as none
  or the whole ("0.03%", "99.996%"), then as a bound ("<0.001%",
  ">99.999%"); a hair past the goal reads 100%. A stack to 100% leaves
  its bars' shares, labels and tooltips alike, to Herceg, which writes
  them by that rule, and a goal on one is written by it too, one past
  the whole always as past it (">100%"). The suite's reading of a
  written number allows a format's rounding, never to zero or across it
  (`says`), and reads a bound as the share it bounds (`shareBound`).
- **A number is a number however it travels** (`exact.ts`). What a column
  is comes from its base type: whole numbers past 2^53, which a run sends
  as their digits, are measures or groupings as their role says. A
  drawing places each at the nearest double, moved by the least that keeps
  distinct values apart in their exact order, so every sort over them (a
  table's, a pivot's headers, a chart's categories by value) is exact; each
  such double is written as its digits, in the column's format, through a
  value mapping of its display (`exactRules`), in labels, tooltips, the
  text alternative, cells, and tiles. A click gives the digits. Number
  patterns keep their precision, grouping, sign, prefix and suffix,
  including percent. For unit conversions (`si`, `binary`, `duration`),
  an exact value is written as its digits, as on a remote grid.
  Sums and differences use integers at the finest decimal place present.
  A ratio is rounded to 17 significant digits before placement or formatting.
  A trend compares the amounts, and a goal or a dial end is compared to
  the amount even where the two coincide on screen. A result marked
  lossy carries a notice naming the approximate column, one whose
  column is marked `unread` a notice that some of its values could not be
  read and appear as missing, and one marked `nonFinite` a notice that
  some are infinite or cannot be shown and appear as missing, on every
  visualization. For a bounded
  table or pivot, each group, cell and total of a measure carried as
  digits has its own sum and display mapping (`grid-sums.ts`).
  A sum of doubles is held the same way where it needs it: one whose
  nearest double reads as another number (2^53 − 1 and 2, or 0.1 and 0.2
  in a format of many decimals) is written from its digits
  (`charts/amounts.ts`, `grid-sums.ts`).
  Two numbers on one axis, a before and an after, are placed together, so
  equal ones stand at one place and a larger one further on. An arrow
  whose number changed is drawn past its end where its head would not be
  seen (`seenEnds`), so every change shows its direction at any size; its
  tooltip reads the numbers, and only one that stayed is a dot.
  A waterfall carries exact balances. Category order, stacked extents and
  the choice of slices to gather use the amounts. A normalized stack
  shows the raw value and flags its native share as approximate when
  the value travels as digits. A slice, single-level
  treemap or sunburst, stage, spoke or heatmap cell can carry its exact sum as a field
  of one row, with the positions of the rows it stands for.
  Every amount a chart says is written by one function (`amountWriter`):
  titles, labels, the description, the keyboard's words, notices and
  pictures say one sum one way. Where Herceg writes an amount itself it
  has only the double: a layout's native labels and description, tooltips
  for treemaps and sunbursts of several levels and for flows, whose nodes
  can span several rows, a histogram's bins (its description gives the exact total alone),
  a waterfall's opening and closing and the ends
  of arrows in its description, and the place the keyboard says an arrow
  starts at. There the amount bears “≈” in the default format, and the original
  values stand beside it, up to six, those that read otherwise
  first, the whole among them where the chart says one: in a notice, or in
  the description alone (`ChartDrawing.said`) where nothing drawn is
  approximate. The reading tests reckon sums from the input rows in
  whole units of their finest decimal place (`test/numbers.ts`).
- **Clicks** are read from Herceg's events by one resolver, which gives the
  column values an item stands for (a value, a range for a time bucket
  or a bin, or null for the empty group); `drills` in `@novi/query` turns
  them into actions. A mark's click names every grouping that makes its
  row its own, including groupings absent from the drawing. A filtered
  table remembers each row's original position. An item combining rows
  names their shared groupings and, with its number, the groups that
  number counts (`of`), up to 2,000 of them, and whether they are every
  one the result holds of those shared (`whole`): a day of hours a limit
  chose is of those hours, an arrow between two years of those two. A
  number whose rows a drawing does not say names no group, and opens
  nothing. The server's
  suite follows each item through `clickedValues`, the
  library's drills, the compiler, and SQLite, to the rows it selects, and
  holds them to the rows the item stands for (`chart-clicks.test.ts`),
  edge cases included: a pie's "Other" and a waterfall's added total
  name nothing, a stacked segment of none is no item, two series meeting
  at a place select their own rows, a pivot's total selects its row's
  group, a histogram's first and last bins their rows, on a summary and
  on a question of rows, and on rows a limit chose. It follows every zoom
  and split a click offers the same way and holds their groups' counts to
  the clicked group's, on questions with a later filter on the summary, a
  sort and a limit, a later stage that adds a column, and two groupings;
  `builder-drills.test.ts` holds the same on SQLite and PGlite, on a stage
  with a join, a column of its own, and a filter, and holds a ratio a later
  stage works out, zoomed and split, to the ratio of each group's rows.
- **Series colors are assigned by value**: each value hashes to a color of
  Herceg's palette, and values that land on the same color take the next
  free one, so the series present always differ (up to the palette's
  eight). A series keeps its color when a filter changes which series are
  present, unless it had stepped aside for a series the filter removed. A
  color chosen in a chart's settings never moves. A Sankey's nodes take
  colors so too, and a funnel's steps one color; each node and step takes
  a color and a name of its own, as a series does.
- Charts take Herceg's own theme with tokens bound to Novi's CSS
  variables, so they follow light and dark mode.
- **Words a drawing writes itself** ("(empty)", "Other", what it says of
  rows left out and settings not used) go through `VizContext.translate`,
  keyed by their English text; the web app gives its own `t`. Every
  notice is in one table with a state that says it
  (`packages/viz/test/notices.ts`). Definitions' names, groups, panel
  labels, and fit reasons are English too, and the app translates them
  where it shows them.

### Missing values

**Every row of a result is drawn, or the drawing says how many were not
and why.** A chart that leaves part of an answer out without saying so is
worse than no chart.

| Case | Rule |
| --- | --- |
| A grouping's row with no value | A group of its own, drawn like any other: "(empty)" (the filter words are "is empty"; the column's missing text where its display gives one), in a neutral color of the chrome that is not a palette color, after the named groups unless the chart sorts by value (and on a tie with a named group when it does). A real "(empty)" stays a group of its own, and so does any text, whatever it holds: a chart's table holds a text as its key (`chartKey`), which no key of Novi's own (the empty group's, a pie's "Other", a flow's empty end) can be, and writes and clicks it as the text. No value, the empty group's key's own characters, a text beginning with them, "(empty)", and "null" are five groups of one chart, each drawn, named, colored, and clicked as itself. A click on it reports a missing value, so a drill filters by "is empty". This holds on category axes, series splits, slices, funnel steps, tree levels, heatmap axes, flows (a flow's empty start and empty end are two nodes), and a pivot's rows and columns. A network alone draws no empty group: a link to nothing is no link, and one "(empty)" node would tie together things that have nothing in common. |
| A row with no place: no time on a time axis, no number on a number axis, no coordinates, no size | Not drawn. The drawing's `issues` count it ("3 rows have no Created at and are not shown"), the page shows them under the drawing, and the drawing's text alternative says them in the same words: a chart's description, and for every other drawing the notice itself. |
| A missing measure | Never zero (below). |
| A number that cannot be drawn: infinite; too large for a double, or for an axis to reach; negative where only zero or more can be (a slice, a rectangle, a size); a flow of zero or less | Counted as missing places are. |
| Rows sharing one place where a mark keeps one (a radar's spoke, a heatmap's cell, a calendar's day, a map's country); a flow closing a cycle | Summed where the measure adds up (the cell's color and the key read the sum, a click stands for the cell's groupings). Otherwise counted, saying which is shown ("2 rows have the same Month and Team as a later row; the later one is shown"). |
| Rows sharing a pivot's cell, of a measure that does not add up | The cell says "Several values". A local pivot also counts them ("2 rows share a cell, and values of Average cannot be combined"). |
| A latitude or a longitude that no place has (beyond 90° or 180°) | Not drawn, and counted ("1 row has a Latitude that no place has and is not shown"). |
| A row of one of the two values an arrow goes between, with no row of the other for its name | Not drawn, and counted ("2 rows have no other Year to compare with and are not shown"). |
| A country the map does not know | Not drawn, and counted ("2 rows have a Country that is not on the map and are not shown"). |
| A place near a pole | Drawn. Beyond 80° from the equator the map uses Equal Earth with country outlines. A regional view without tiles also needs room for its whole margin inside that band to use Mercator. The view fits the points drawn and never collapses. |
| A row from a start to an end with no end | Drawn as still open: on to the axis' end, with an arrowhead, and counted ("3 rows have no Closed at and are drawn as still open"). |
| A row that ends before it starts | Not drawn, and counted ("1 row ends before it starts and is not shown"). |
| Rows a drawing has no room for at its size (a calendar's earliest weeks or months, a timeline's lines past those that fit, the names of a before and after past those that can be written, the dots of small countries crowded out by others) | Not drawn, and counted ("26 earlier days are not shown, for want of room", "34 rows are not shown, for want of room"). Another size of the same drawing counts its own: a picture, an expanded card. |
| Rows past an end a person set for a value axis (a chart's, a scatter's), or for a dial | Drawn to the edge and cut off, or not drawn where a mark has no length (a point), and counted in the same words everywhere ("go past the ends set for the axis"; a dial's ends are its own: "set for the dial"). An end left open comes from what is drawn: the stacks' extents for a stack, the values above zero on a logarithmic axis. An end the scale cannot have (zero or below on a logarithmic axis, ends that do not rise) is not used, and the chart says so beside it. |

How each visualization draws a missing measure:

| Visualization | A missing measure |
| --- | --- |
| Line, area, combo's lines | A gap; along time, "Missing periods" says what periods with no row are |
| Bar, row, combo's bars | No bar; its band stays |
| Stacks, stacked to 100% | No segment, adding nothing to the stack or its shares. A stack holds only measures that add up, so a series with no row at a position where another series has one contributes nothing there: no interpolation of one series inside a stack, and no break. "Missing periods" (a gap, zero, or across) applies to periods with no rows at all; a period alone between two gaps is drawn as a mark at each layer's top. The bounds, the accounting, and the drawing read one table of positions and series; what it fills in is not a row: it is not counted as shown, and a click on it stands for its groupings. "Stacked to 100%" needs values of zero or more: with negative ones the bars stack signed, and the settings say so. Bars and areas stack signed, values above zero up from it and below zero down |
| Pie, funnel, treemap, sunburst, tree | No part, left out of the total (a donut's middle), counted; negative amounts too |
| Sankey | No flow, counted |
| Network | No link, counted. A row that names one thing and nothing at the other end draws the thing alone, and is said |
| Scatter, map | No point (a missing size too), counted |
| Heatmap, calendar | An empty cell |
| Map of countries | The country in the color of those with no row; its tooltip says "–" |
| Radar | No vertex: the outline breaks |
| Histogram | A row with no number is in no bin, counted; a bin of the query with no height has no bar, counted; a row's height, where a measure is chosen for rows binned here, of none or below zero is counted. Bins start at the smallest bin's edge, aligned to the binning's origin |
| Box plot, violin | Not in its group's spread, counted |
| Density | A row with neither number, or without the measure cells add up, is in no cell, counted; an amount below zero too |
| Candlestick | No candle without all four prices, or with an open or close outside its low and high, counted |
| Timeline | It draws no measure; a row with no start is counted, one with no end is still open |
| Waterfall | No step, counted; the total is carried past it. A step with no time or number is counted too; one with no name is the empty group's step. The last step as the closing balance needs no amount: it draws the total so far |
| Number, progress, gauge | "–"; rows after the first, which is the one shown, are counted |
| Trend | A gap in its line; a row with no period is counted. With its line off, the periods before the two it compares are counted |
| Table | The column's missing text ("–") |
| Pivot | An empty cell, where totals are shown (cells are sums) as where they are not; a total of no values is empty too. A measure that does not add up, a text, or a time is written as its one value (Herceg's `only`): a cell of several values says "Several values", one of none the empty text |

`chartTable(result)` is the result's table for charts, where a text or
boolean column's missing value is the empty group's key (`EMPTY`); grids
and pivots read `toHercegTable(result)`, which keeps it missing.
What a chart leaves out it leaves out itself, before Herceg sees its
rows: Herceg's own report of what a mark left out (`report: true`) is
empty for every drawing, but for what Novi draws on purpose, a missing
measure as a gap or an empty place and an infinite one beside the row's
other measures (`test/report.test.ts`). A measure's missing value is
an empty place by Novi's rules (a line's gap, a bar's or a heatmap
cell's empty place, a radar's spoke at its center): every measure's field
expects its missing values (`fieldRules`, Herceg's `expectMissing`), so
Herceg counts none of them, and its description, an export, and a
picture say of rows left out only what the notices say.

Only the finished layout knows which axes fit. The web app reads
`getOmissions()` after each render and a picture reads the report from
its own SVG. `omissionNotices` adds omitted axes, layers and any other
omissions by mark to the usual notices below the drawing. Counts belong
to one mark and unit at a time. Herceg names the omitted axes in the
chart's accessible description too.

`packages/viz/test/accounting.ts` reads what each mark hands Herceg by
Herceg's own rules, `prepared.ts` that it holds the result's values
exactly, and `read.ts` and `placed.ts` the SVG Herceg draws of it against
the result's values, row by row, each where its place and series say;
every visualization in the registry is checked to account for every row
and draw what the numbers are, over the fixtures and a cross of what goes
wrong, under every setting a person can set ([Tests](extending.md#tests)).

| Group | Visualizations |
| --- | --- |
| Tables | Table (Herceg grid), pivot table (one grouping down by one across, with totals when every measure adds up) |
| Numbers | Number, trend, gauge, progress |
| Time and comparison | Line, area, bar, row, combo (bars, lines and areas), waterfall, calendar, timeline, before and after |
| Part of a whole | Pie and donut, funnel, treemap, sunburst |
| Distribution and relation | Scatter and bubble, histogram, box plot, heatmap, violin, density |
| Flow and other | Sankey, network, tree, radar, candlestick, map of points, map of countries |

**A waterfall** carries a running total along the steps of one grouping
in the result's order (a time or a number named as its column writes
it), for a number that adds up, one row a step. It is offered for one
grouping and one number and never chosen of itself. Settings: the first
step as a starting balance (the total is set to it); the total at the end
added by Novi ("Total", which a click names nothing of), the result's
last step as the closing balance, or none. A starting or closing balance
stands at its own amount, as bar, label, tooltip, description, and click
(Herceg's "absolute" step); where the steps before a closing balance do
not add up to it, a notice gives both numbers (with no step before it,
there is nothing to add up). A closing step with no
amount draws the total so far. Further settings: values at each step, the running total, or both; lines between
steps; and colors for increase, decrease, and total, the theme's unless
chosen. A step's tooltip reads it in Novi's words, as its column writes
them: its amount and the total
after it ("+480 · total 480"), a balance or a total the total alone. A
click on a step stands for its row.

**A calendar** draws a number for each day as a cell of its color
(Herceg's calendar heatmap):

| Part | Is |
| --- | --- |
| The day | A date, a time grouped by the day, the hour, or the minute, or a single time: each row stands on its day in the result's zone, and the tooltip names the day. A month or a week is no day and is not offered. Rows of one day are summed where the measure adds up; otherwise the last is shown and the others counted. |
| Layout | A column for each week, its days downwards, with a line between months; or a row for each month with a column for each date. A year or less is laid out in weeks, more in months, unless a person chooses. |
| Weeks | Start on the day the result says its run cut weeks from (`weekStart`): the query's own, else the installation's. A result kept from before runs said so has weeks from Monday. |
| Room | A week's column is at least 3 pixels wide, a month's row 5 high, and at most 4,096 places are drawn. The weeks or months past that are the earliest ones, left out and counted as days. |
| A click | Stands for the whole day, from midnight to midnight in the report's zone, whether the result holds dates, days, or hours, so it sets a dashboard's date range. |

It is offered for a number and such a time, best for two weeks of days
or more, and is never chosen of itself: a line draws the same days as a
trend.

**A timeline** draws a bar from a start to an end for each row, in the
lane of its group: projects of a team, incidents of a service, shifts of
a person. It draws the bars itself (Herceg's `custom`) and hands Herceg
the times the result holds, so the text alternative says those, never how
far a bar is drawn to be seen or to point on.

| Part | Is |
| --- | --- |
| Starts, ends | Two times of the result. Unless chosen, the two whose names say so ("Opened at", "Closed at"), else the earlier and the later by their values. An end that is a date or a period holds until that is over: a bar that ends on the 9th covers the 9th. |
| Lanes | A grouping other than a time, its groups in the result's order. A lane takes as many lines as its overlapping bars need (each bar on the first line free when it starts), with a line between lanes where one takes several. Its name is written beside it where it is clear of the last one written, shortened past three tenths of the drawing's width. |
| Color by, names on bars | Further groupings, both optional. A name is written on a bar it fits, in the ink that reads on its color; the tooltip names every bar, with its times as the result holds them. |
| Room | A line is at least 7 pixels high, a bar 3 wide, so a moment is seen. Every lane has one line before any has a second; the bars past the lines that fit are left out and counted. |
| A click | Stands for its row, by its groupings and its times; for the first and last time of a group, by the group and its start. |

It is offered where a result has two times and a grouping, best where
their names say start and end, and is never chosen of itself: two times
of a row need not be the ends of anything.

**Before and after** draws an arrow from one number to another for each
name (Herceg's `segment`): last year to this, plan to actual. Bars side by
side show the two numbers; an arrow shows which way each went, and how
far.

| Part | Is |
| --- | --- |
| Names | A grouping, a line for each value, in the result's order or by the change, the largest rise or fall first. A name longer than three tenths of the drawing's width is shortened. |
| Before, after: two numbers | In a result of one grouping. Unless chosen, the two whose names say so ("Last year", "This year"; "Plan", "Actual"), else the first two of one kind, else the first two: of those that some row holds both of, where any do. |
| Before, after: one number | In a result of two groupings, one of just two values ("revenue by category and year"): the number at each. The earlier time or the lesser value is before, unless the values' words say otherwise; a person may swap them. With one value the chart says which is left, with more than two that it needs two. The axis' title and the swap a person sets belong to the columns compared and are stored with them, so a filter that takes a side away never turns them to another comparison. |
| Left out | A row with no number, or with no value of the two, and a name's row with no other to compare with: each counted. |
| Colors | A rise and a fall take the colors of a waterfall's, which a person may set. A number that stayed is a gray dot, and no other is: a change too small to see is drawn as long as its arrowhead. An arrow points the way its color says, so there is no legend. |
| The change | Is worked out from the digits of both numbers, orders the names, and is written in the tooltip as the number after is, a rise with a plus sign. |
| The axis | Runs over the numbers, its ends rounded to ticks. It need not start at zero: an arrow's length is a difference, not an amount. Its title names both ends, in the arrows' direction ("Revenue: 2025 to 2026"), on a phone too, in words an emailed picture's fonts can write. |
| Room | A line is at least 14 pixels high, so every arrow is named. The names past those that fit are left out and counted, the last of the order chosen. |
| A click | Stands for its name and the number after; of an arrow between two rows, for both, by their name. |

It is offered where a result has a grouping with a row for each value and
two numbers that some row holds both of (`ResultStats.together`), or a
number and a second grouping of two values that some name has a number at
both of (`ResultStats.pairs`); best where the numbers' names say before
and after, or the two values are periods.
It is never chosen of itself: two numbers of a row need not measure the
same thing, and two values need not be a before and an after.

**A violin** shows the shape of a number's values for each value of a
grouping, from rows: wide where many rows lie, over a smooth estimate of
their density (Herceg's, by R's `nrd0` rule). It ends at the group's
least and greatest value, so it never shows amounts no row has. It is
offered wherever a box plot is, ranked under it, and lower still where no
grouping gives its values twenty rows each on average; it is never chosen
of itself. Settings: the median and quartiles drawn inside, and whether
each is as wide as the others or by its number of rows. The 20 groups
with the most rows are drawn, at every size, in the result's order, and a
notice counts the rows of the others. Its quartiles and median, and a box
plot's, are worked out from the rows' digits, and written half way
between two whole numbers as that ("4.5"). A click stands for the group.

**A density** shows how many rows lie where two numbers meet, or what a
measure of them adds up to, as cells colored by their amount.

| It is given | It draws |
| --- | --- |
| Two numbers the question grouped into bins, and a measure that adds up | The question's own bins. Drawn automatically where they are the only groupings: the database has counted the rows, so this is the way to draw a table of any size. Bins that reach over more than 200 across or 120 up are too small to see: the table is drawn automatically, and a density chosen by hand gathers them several to a cell. |
| Rows with two numbers | Cells cut here, 1, 2, or 5 times a power of ten wide, on multiples of their width: from 8 across to 40, by twice the cube root of the rows, or about as many as a person asks, and three fifths as many up. Whole numbers get no cell narrower than one. Offered above a scatter for more than 2,000 rows, where points hide one another, and never drawn automatically. |

- An axis takes a number of each row or one in bins: never a key, which
  names rows, nor a number a summary has for each of its groups.
- Which cell a row is in, what a cell adds up to, and what a click on it
  says are worked out from the numbers' digits; doubles place the cells
  and nothing else. A number too large to place is left out and counted.
- The cells are the same at every size drawn, so a card, a page, and a
  picture agree, and a click's filter holds exactly the cell's rows: both
  its ranges, the last closed where the greatest value lies on its end,
  and the range of the measure where rows without an amount lie between
  the same edges. A cell of a summary's rows says their groups, whether
  other groupings lie in one bin or several bins in one cell, so it opens
  what its number counts; of several bins with no measure, nothing.
- "Hexagons" are drawn of rows alone (Herceg's `hexbin`), each handed its
  exact amount. No condition on two numbers says which rows one holds, so
  a click on one names nothing, and the panel says so.
- Where the result was cut short, the panel says to count rows by bins of
  both numbers in the question.
- "Contours" are of the cells' amounts, each spread by a normal curve a
  cell wide and folded back at the first and last cells, at round levels.
  The cells stay under them in the faintest color, so a row too far from
  the others for a contour is still seen, and it is the cells the pointer
  reads and clicks. One bar keys the levels.
- Colors run from nothing to the largest amount, or by logarithms from the
  least, as a heatmap's do. The key stands above the cells, or beside them
  in a low card; the smallest cards have none, and the tooltip says each
  amount.

**A network** draws the names of two groupings as things and each pair in
a row as a link between them (Herceg's `graph`), as wide as a measure
adds up to, or as the pair has rows. A name in both groupings is one
thing.

- With arrows, a link each way between two things is two, bowed apart.
  Without, it is one, of the rows both ways.
- A link from a thing to itself is drawn as a loop, and counts once in what
  the thing adds up to. A row that names one thing alone draws it and adds
  no link. A link that adds up past every double is not drawn, and its rows
  are counted.
- The 100 widest links are drawn, or as many of the widest as join 80
  things, at every size; things with no link take what room is left.
  Notices count the rows of the others. For a larger network, filter the
  question, or group its things into fewer.
- A thing's tooltip says what its links add up to, by their digits, and of
  links both ways with arrows what goes in and what goes out: "Podgorica:
  3,320 (570 in, 2,750 out)".
- A click on a link stands for its rows. A thing's size is what its links
  drawn add up to, whichever end it is at, and a click on it opens those
  rows and no others: it says their groups. Where links count rows, no
  number of the result's says any, so a click names the end the thing is at
  in all of them, or both ends where they are one link's; and where neither
  is exactly them (links from it and to it), nothing.
- Every thing is named where there is room, the largest first where they are
  sized: a name that would cover a thing or another name is left out. The
  tooltip names every one.
- Things stand by their links, around a circle, or in layers from start to
  end. It zooms where it is drawn at 360 by 220 pixels or more: a mouse
  drags it, one finger drawn over it scrolls the page, and two fingers or
  the buttons in its corner move and zoom it.
- It is offered under a Sankey, which reads better where nothing flows
  back, and never drawn automatically.

**A tree** draws two to four groupings of names as branches, outermost at
the left, with Herceg's `tree`: a point for each group of each level, as
large as a measure of its rows adds up to or as it has rows, joined to the
group around it, and one of all rows ("Total") where the outermost level
has several.

- Groups are in the result's order, the empty one last, or the largest
  first by their exact amounts, at every level, and take the colors of the
  outermost grouping, as a treemap's do.
- It draws the largest groups, of whichever level, that take 40 rows, at
  every size: outermost ones first for half the rows, since one left out is
  found in no other group (`tree/branches.ts`). The path of the others' rows
  ends at the group around them, which still adds them up, and a notice says
  how many rows are drawn there alone.
- Each group's exact amount is a column of its level, which its tooltip
  writes (a part's `level`): Herceg adds doubles.
- A group of nothing is drawn and named as the others are, and says 0.
- Names are cut short where they are too wide, and left out where two would
  meet; the tooltip writes each whole, with the names that lead to it. In a
  small card the group of all goes without, which leaves its room to the
  others.
- Its description, for someone who cannot see it, says the ten largest
  outermost groups with their amounts.
- A click on a group stands for the values that lead to it and for the
  rows its amount adds up to; on the one of all, for every one of those.
- It is offered under a treemap for groupings one inside the other, and
  never drawn automatically.

**The colors of a heatmap, a calendar, and a map of countries** run
evenly from the lowest value to the highest, or, where a person chooses
"Color scale: Logarithmic", by the values' logarithms (Herceg's `colorType: "log"`),
for counts or amounts spanning several orders. That is never chosen
automatically, and it is refused and said where any value is zero or
below. A map of points is colored by a grouping only, so it has no ramp
to make logarithmic. On a card or a phone too narrow for the key in one
line, Herceg writes the measure's name over it, then its two ends under
the ramp. A card too narrow for both ends, or too low to leave 30 pixels
under the key, has none (`rampKey`), and says so ("Color shows Revenue. There is no room for its key.").

**A map of countries** colors each country by a number (Herceg's
`geoshape` over the outlines the map of points stands on):

| Part | Is |
| --- | --- |
| Country | A grouping of texts, by default a column of countries: one whose semantic type is `country`, or, with none, whose name says so. Each text names a country by its ISO 3166-1 code of two or three letters or an English name, whatever its case, accents, or order of words ("KOR", "Korea, Rep.", "South Korea"): `maps/countries.ts`, one line a country, written for Novi from ISO 3166-1 and the names statistics offices use. A text that names several ("Korea") names none. Seven codes of places without residents, or nearly, are not known: AQ, BV, GS, HM, IO, PN, UM. |
| Borders | Those in fact, as Natural Earth draws them at 1:110m (public domain): who holds a place, not who claims it. Northern Cyprus and Somaliland have outlines of their own there. |
| Rows of one country | However each writes it, summed where the number adds up; otherwise the last is shown and the others counted. A click on a country its rows write two ways gives both, so it opens the rows of either. |
| View | The continent or part of one the countries' main land lies in, on a conic equal-area projection; the world, on Equal Earth, where they lie farther apart. Areas are true in both. |
| Small countries | One with no outline (Singapore, Malta), or whose outline would take less than 3 pixels at the drawing's size, is a dot where it stands, over its neighbors. A dot that would hide another, or an outline hardly larger than itself, stands beside it, a dot's width off at most; one with no such place is counted. |

It is offered where a result has such a column and a number, and is never
chosen of itself: bars compare the same numbers more exactly. It draws
no parts of a country (states, provinces): their outlines are not in the
package.

**Street maps under points.** The page supplies its
[configured service](#content-security-policy) through `VizContext`.
A drawing can give its panel a line of help for a setting that cannot
apply, including when a resource is missing. A question or card stores
only the choice to show the street map, on by default when available.
It never carries a service address or credit.

- An interactive map can use tiles when every point drawn lies within
  80° of the equator. Omitted rows do not decide the projection.
  A tiled map uses Mercator even for the world and leaves the country
  layer out. A regional view centers and pads the points in the
  projection's plane, so the toolbar zooms around their middle. It
  opens no closer than tile level 12, or seven levels short of the
  service's last level where that is deeper, and never past the last
  level: the map names that level to Herceg (`basemap.fitMaxZoom`),
  so one place and a few streets open the same in a card of any size.
  Herceg fits the box or the whole world above a strip for the credit.
  It draws the world once and limits panning and zooming out to its
  edges. Without tiles, a world view uses Equal Earth.
- One finger drawn over a map scrolls the page, and two fingers or the
  toolbar's buttons move and zoom the map (`MOVABLE_VIEW`); a mouse drags
  it. A chart that
  zooms, pans, or moves its nodes takes the same interaction. A test draws
  every built-in chart with each setting its panel offers, and fails where
  the interaction in force in the chart, or in one of its panels, takes a
  finger drawn up or down.
- The page hands Herceg only the active theme's address, after checking
  it against the [viewer's origin](running.md#street-map-services).
  A tiled chart waits for its first frame until it is in the viewport,
  the document is visible and no dialog or drawer covers it. Preparing
  a nearby dashboard card fetches its results without preloading tiles.
  Once mounted, the chart follows the viewport and document itself.
  The page reports covering layers through `chart.setCovered`. New tile
  requests wait while the chart is hidden. Requests in flight finish
  and the chart keeps its view and cached tiles.
  Canvas avoids a second SVG image request with the page's referrer
  policy in Safari. Where the row of buttons is wider than the card,
  Herceg offers the same buttons in a menu behind one.
- On a tile load failure or too little room for the credit, the chart
  redraws with country outlines and says why beside the drawing. A
  failed address stays off through refreshes until the view reopens.
  A different address is tried independently. A layout failure lasts
  until the chart's outer box changes size.
- Pictures in the browser and in Node build the untiled drawing from
  the result and saved settings. Direct SVG export of an interactive
  drawing also restores the outlines and untiled projection. The
  download menu says so on a tiled map. Neither path requests tiles.

**A chart as a picture.** "Download" on a question's answer, on a
dashboard card, and on a card's expanded view offers the drawing on
screen as PNG and SVG beside its rows, made in the browser from the same implementation, result, and
settings, by the registry alone (`drawPicture`, `Visualization`'s
`onPicture`):

| Part | Is |
| --- | --- |
| Size | 960 by 540 CSS pixels, a 16:9 slide's size in points, so on a whole slide its text reads at the size it has on screen; taller where its words need room. PNG at twice that (1920 by 1080). |
| Theme | The mode on screen, in literal colors on Novi's card surface. |
| Title | The settings' title, else the question's or card's name; the settings' description under it. Novi's text over the drawing, as a card's or a question page's title is the page's own on screen, not Herceg's title in the chart. Wrapped to the width, three lines at most, measured as Herceg measures: in a page, the page's fonts (`measurer(document)`), and Herceg's estimate without one; the chart in it lays out its words with the same measure. |
| Drawing | Drawn again at the room left, with no title of its own: a chart's Herceg static SVG (its legend among it), a tile written by Novi, or a self-drawn visualization's `toSVG`. Each item of a chart carries its tooltip as a title (Herceg's `tooltip: "title"`), which a viewer shows under the pointer; a chart Herceg titles none of (more than 5,000 items, or more candles than the plot is wide) is drawn without them. |
| Notices | The drawing's notices (`Drawn.notices`) and omissions at the picture's size, wrapped under it in quieter ink with 4.5:1 contrast in both modes. Novi draws one list including what Herceg reports. |
| File | `<name>.svg` or `<name>.png`, the question's name without what file systems refuse. |

The document says how it looks in presentation attributes alone: no
style elements or attributes, no scripts, nothing that loads from
elsewhere. Text is escaped and the assembled document drops characters
XML forbids. The writer accepts only the unprefixed elements used by
the static renderer. Only the SVG default namespace and the xlink
prefix may be declared, each with its exact address. Attribute checks
exclude active content and external resources while leaving the words
in labels alone. The rasterizer applies the same check. The PNG is the SVG drawn
as an image from a `blob:` address on a canvas, which the content
security policy's `img-src` allows for this alone
([Content security policy](#content-security-policy)); it is drawn in the fonts of the
system it is made on, since an image cannot use the page's.

Tables and pivot tables offer no picture: a picture holds the rows that
fit in it, which for most results is a part of the answer that looks
like the whole; their rows are downloaded as files instead. A
self-drawn visualization without `toSVG` offers none either.

In Node, Herceg writes charts as SVG and PDF; `drawPicture` runs there
too, for scheduled reports, and titles a chart's items the same way.

## Dashboards

- **Layout.** A 24-column grid of cards with drag, resize, and tabs,
  stored in Novi's own layout schema. A card is a question, text
  (Markdown), a heading, or a link. A card may override its question's
  title and visualization settings.
- **The first save from an agent's draft.** Opening the editor, choosing
  a name and collection, and leaving write nothing to the collection.
  The start dialog checks the name, description and collection with
  the create contract, so the person can correct each field in place. It
  opens again from **Add**, **Name and collection**, until the first save,
  and from a refusal of either. What it is given is one change of the
  draft, the collection with the name, so Undo takes back all of it; the
  previews, what the tab keeps and the save read the draft. While the
  first save is on its way, no step leads to another collection.
  Escape restores the name the editor showed when the field took focus.
  Save sends the whole document and its draft id to `POST /api/v1/dashboards`.
  The route checks the fields of a blank dashboard or a whole document
  according to the keys sent. The server and the web app's test server
  use `checkDashboardDocument` in core to check each save and preview
  as a whole. The save locks and decides the draft before writing anything,
  then makes revision one, its cards, tabs and own questions, and finishes
  the draft in one transaction. A second create gets the
  [saved-draft refusal](#drafts-and-publishing), even if it uses the same
  card ids. No empty dashboard is left behind.
- **The dashboard's own questions.** A question made on a dashboard
  belongs to it, travels in its document (`questions`), and is made,
  changed, and put in the trash only by the dashboard's save, in the save's
  own transaction: one listed is made or changed (each authorized as a
  query the saver composed, a change sent with the revision read), one
  left out is kept as it is, and one that a card showed at the revision
  read and no card shows now goes to the trash (recorded in the audit log
  as any trashing is); one listed again with a card comes back. Nothing
  else changes it: creating a question on a dashboard, or renaming,
  moving, trashing, or restoring one that belongs to a dashboard, is
  refused and says to do it on the dashboard, and its `actions` offer
  none of these. One the saver may not see stays exactly as it is
  through their saves, as cards they cannot see do; a document that lists
  it, or lists with a revision a question that does not exist, is refused
  as a question that does not exist. Whose a card, a tab, or an own
  question is, is part of its write: a save that meets an id another
  dashboard holds writes nothing and answers `conflict`.
  **Only questions of the same dashboard are built on it.** A save of any
  other query that names it is refused (a question in a collection, another
  dashboard's own, an agent's draft, an earlier version restored;
  `requireOwnSources` in `content/questions.ts`), and says to build on a
  question in a collection: nobody on the dashboard could see what depends
  on it. To someone who may not see the dashboard it is not there, as in
  any query. A stored query that names one all the same is read and run as
  it is, and so is one nobody saves.
  It exists through its dashboard alone: search, recent
  items, a collection's items, and the trash never list it; it is opened,
  run, and downloaded by id by whoever may see the dashboard, with their
  own data access. The document read lists those the person may see.
  A question belongs to the draft from the moment the person confirms it:
  one built for the dashboard, saved questions chosen in **Add**, and one
  chosen in place of a card's (`features/dashboards/placing.ts`). Each is
  read with its fields first, so Save waits until it is on its card or the
  person takes it back; one that cannot be read is kept with **Retry** and
  **Leave it out**. Discard and leaving let go of it. What is placed is
  checked against the tabs, cards, and filters as they are after the last
  wait. A question built for the dashboard is the draft's own: it goes to
  the tab the person started from, waits in the tab's store until its card
  is drawn, and the address only marks the way back (`~built`), so it is
  never read as a saved question.
  Discarding the dashboard's draft discards its changes to them. A
  dashboard in the trash says of each card that it cannot be edited.
- **A copy** is made by the server in one transaction, of the dashboard as
  saved at the revision the person saw (`POST /api/v1/dashboards/:id/copy`,
  `content/copies.ts`): its layout, tabs, filters and wiring, and copies of
  the questions that belong to it, one built on another naming that one's
  copy. A card of a saved question shows that same question. The person
  gives it a name, a description and a collection, and is its maker. It
  starts at revision one with a history of its own; no public link,
  subscription or draft comes along. **It holds what its copier may see**:
  a card comes along only if they may see its question, decided in the
  copy's transaction as a run of the card is. One that does not is left out
  whole, with its title there, its settings and its wires, whether the
  question belongs to the dashboard or is saved in a collection. Without
  that, someone who may open the dashboard and not the data could hand a
  question, or what the dashboard says of one, to someone who may read the
  data and not open the dashboard. **And no question in a copy names a
  question of another dashboard**: one built, at any depth, on a question of
  a dashboard that is not in the copy (one its copier may not see, or one in
  the trash) does not come along either, nor do its cards. So a copy is
  built on nothing of the dashboard it was made from, and keeps no question
  there from being deleted. Row policies keep nothing out: each person's own
  apply when the copy's cards run. Filters and tabs come along whole. A card
  of a saved question that comes along shows that same question, in the
  trash or not, decided for each person where it is, and a question built
  on one stays built on it. The answer says how many cards were left out
  (`leftOut`), and the dashboard as each person reads it says how many a
  copy of theirs would leave out (`copyLeavesOut`), by the same rule
  (`cardsInCopy` in `content/dashboards.ts`), so the page says it
  before and after; the activity record has the number and names none of
  them. A copy that would take more than a dashboard may be saved at
  (`checkCopySize` in core, over what a save of it would send) is refused
  before anything is written, in words that ask for a shorter description:
  whoever had it could not save it. Every column of the rows a copy is made
  of is decided in `content/copies.ts`, so one added later is not carried
  until it is.
- **Filters.** Dashboard parameters appear as a filter bar. One is made on
  a column of the cards' questions, chosen from a list of them all: its
  kind is the one the column's type gives (`parameterTypeOf`), and it is
  wired at once to every card that has that field or reaches it one
  foreign key away. A field is of one data source: a card joining a table of
  another data source has that data source's field, and a table of the
  same name in another data source is another field (`columnAcross`
  in the query library). A card that reaches the field by two keys
  equally near (a shipping and a billing address) is left for the person
  to wire; where every card does, each way is listed as a column of its
  own. A SQL field filter is its field, and any other variable is listed
  by its name. The column a filter is on is not stored: it is the one most
  of its cards are wired to, so a filter made through the API or wired by
  hand reads the same way, and putting it on another column is one change
  of the filter and its wires. A card whose question is still being read
  as the column is chosen waits in the draft (`DashboardDraft.awaited`),
  and is wired in every draft of the history that waits for it: Undo of the
  choice takes the wire, Undo of a later edit does not. Nothing is saved
  while a card waits. A value from a report's link is sent as it is, and
  one its filter does not take is refused by the server, never left
  out. A save keeps the wires of a card the person
  may not see, so the page does not offer that for a stored filter while
  the dashboard has such a card. A
  question added later, or replacing a card's, is fetched with its
  metadata and wired to each filter the same way before its card is
  placed, in the one step Undo takes back. A click
  on a value sets the filters wired to that column reached the same way,
  never one wired through another key to the same table; the query
  library decides what is the same field (`sameField`). A filter's
  values are its own list (taken by the API and from an agent's draft;
  the filter's settings do not offer one yet), or come from the wired
  columns, through the
  query pipeline, with search, when it lists them (`targets`, as a
  category or a number is added); a free-form filter lists none (see
  "Value lists").
- **Wiring is part of a query.** When a dashboard is saved, each wire that
  is new or changed must be one the builder offers for the card's question as it is now (a column
  of that step, of its joins, one foreign key away, or a custom column; or
  a tag of its SQL) and fit the filter's type. It is authorized as the
  card's question composed with that filter, so it needs `query` on what it
  reads (`native` for a tag). A card may wire a filter to several places,
  each once. A refusal names the filter
  (`details.parameterId`). A wire is new or changed when it is on
  another question or card, to another filter or target, on a question of
  the dashboard's own whose query the save makes or changes, or when its
  filter asks something else of a column: its type, its operator, whether
  it takes several values, or whether it lists the column's values
  (`targets`; a list of its own and a free-form input ask nothing of the
  column) (`parameterAsks` in core; its name, its place in the address,
  whether it needs a value, and its default ask nothing). Wires kept as
  they were are not judged again; the document stored is checked whole.
- **What someone who may not see every card may change.** A card whose
  question the saver may not see keeps its question, overrides, and
  wiring whole through their save, moved at most. Its wires to a filter
  would be made anew if the filter asked something else, which nobody who
  may not see the question may do, so for a saver who may not see every
  question card the dashboard stores, a save that changes what a stored
  filter asks (`parameterAsks`), or leaves a stored filter out, is refused
  whole, before anything is judged, whether or not a card they may not
  see is wired to it: "This dashboard has cards you do not have access
  to, and this filter may apply to them. Ask someone who can see every
  card to change or remove it; you can add a filter of your own."
  (`details.parameterId`). Its name, its place in the address, whether it
  needs a value, and its default stay theirs to change, and a filter they
  add is theirs. A question in the trash that they may see counts as
  seen. The run of a draft refuses the same way, by the same function,
  and so does an agent's draft and its publish.
- **Wiring that stops fitting.** When a card's question changes so that a
  wire no longer fits, the card fails, naming the filter; it never runs
  unfiltered. A step or tag the question no longer has fails it always, the
  filter set, cleared, or never set, until the card is wired again or the
  wire is removed. A column it no longer has fails it while the filter has
  a value: without one the filter compares nothing, and the card runs.
- **Required filters.** A filter marked required, with no value and no
  default, fails the cards wired to it with `details.parameterId`; the
  others run. A SQL question's required tag without a value or default
  fails the run with `details.tag` (and the filter wired to it, if any).
- **Not done now.** Paging through a stored result: a card shows up to the
  row limit, and a download gives the rest. Filters that reach inside a
  question a card's question is built on: a filter applies to the card's
  own question only.
- **Time range and refresh.** A date-range parameter has quick ranges
  (today, the previous 7 or 30 days, this month, quarter, or year) and a
  calendar. A dashboard can refresh every 1, 5, 15, or 60 minutes; the
  refresh waits while the page is hidden or a run is under way, so
  refreshes never stack. Parameter values live in the URL, so a filtered
  view is a link and the back button undoes a filter.
- **Cross-filtering** sets parameters: clicking a bar sets the filter wired
  to its column, and brushing a time axis sets the date range. A bucket or
  a brush that no one range of times says (an hour that comes again after
  another, R3) sets none: the test is the one the drill to its rows makes
  (`rangeIsBuckets`). Cards then run again on the server. **Drill-through** opens a new question from a
  click and needs `query` on the data.
- **Editing** works on the same page, on one draft of the dashboard, with
  undo, saved or discarded as a whole. Cards are moved and resized by
  dragging or from the keyboard; the others move down to make room. On a
  phone the editor shows the phone's layout, cards in reading order, and a
  card moves a step in that order from its menu (`step-card`): it trades
  places with its neighbour, each keeping its size, or, where the sizes do
  not allow that without reordering others, their whole boxes; a card
  added there goes below every card. The grid library is not loaded there. A
  layout packed to the top stays packed, and one laid out with gaps keeps
  them. A save someone else got ahead of offers to keep the person's
  changes on top of theirs or to discard them. Keeping merges property by
  property: a card's place, its size, its content, each thing it
  overrides, and each wire; each setting of a filter; a tab's name; and
  the order of the tabs and of the filters, as whoever reordered them
  left it. A property only one of them changed is that one's; one both
  changed is the person's own, and the page says once which of theirs it
  replaced. A card and the dashboard's own question it shows are one
  thing: one of them changing either while the other removed the card is
  one conflict, kept as the person left it (the card with their question,
  or neither when they removed it) and said once by the card's name.
  Every step of undo and redo is carried over the same way, so
  undo takes back only the person's own steps. Changes made while a save
  is on its way are carried onto what was saved and stay unsaved; "Saved"
  is said when nothing is left to save. A refused save is said at the
  part it names: a filter's setting, the name, a card or a question of the
  dashboard's own by its name with the way to it, or where a first save
  puts it (`features/dashboards/refusals.ts` reads the answer's
  `details`). What is on screen can always be saved again once it is
  mended: an unfinished field is kept as it was typed and checked when it
  is sent. Building a new question from the
  editor keeps the draft in the app's memory and in the browser's session
  storage (so a reload finds it), and the page is left only once it is
  kept; held in memory alone, the question page says so, and asks before
  the tab unloads. What is kept is read under the contract a dashboard is
  read under, not the one a save is held to, so a dashboard that a save
  would refuse as it is stored can be taken along and mended. "Add to
  dashboard" on the question page saves nothing: the
  question goes into the draft on a new card, as the dashboard's own, and
  "Edit question" on such a card brings it back the same way with "Apply
  to dashboard", its cards keeping the wires that still fit it: one built
  in the builder, and one written in SQL in the SQL editor, for whoever may
  write SQL on its data source. The page's address says which dashboard,
  and which of its questions, a question is for (`dashboard`, `owned`) for
  as long as the person builds it: starting over, choosing other data, a
  drill and "Edit as SQL" keep both. Coming back after someone else saved
  puts the draft on their save by the same merge, which says the same of
  what it replaced. What is kept belongs to the session, and is forgotten
  when it ends.

  | Kept in the tab | Until |
  | --- | --- |
  | The draft, while a question is built for it | An hour after the question page was left |
  | A question built for it | Its card is on the dashboard, or the person leaves it out, discards, or leaves |
  | The draft as a save sent it | Its page has the answer: made, or refused for certain. An end that does not say which (a lost connection) keeps it |
  | The draft of a save someone else got ahead of | The person chooses |
  | The draft of a session that ended unasked | The person signs in again |

  After a reload, a save can be tried again with what the browser kept,
  and for as long as it kept it: with session storage full or refused, the
  draft is in memory alone and a reload loses it.
- **What is not saved yet.** While editing, every card runs as the draft
  holds it: the dashboard's run route takes the draft (its filters, and
  each card's question, or the draft's query of a question of the
  dashboard's own that it made or changed, with the card's wiring), so a
  filter added or rewired, or a card added or changed, filters before the
  save. Such a run needs what the save needs, `edit` on the dashboard
  or, before its first save, a collection the person may write to.
  The latter runs at `POST /api/v1/collections/:id/dashboard-run` and
  has no stored cards, filters or wires to rely on. In either case the
  draft is held whole to the bounds the save holds a document to
  before anything of it is judged: its size (`MAX_DASHBOARD_BYTES` for
  its cards and filters, each query of it held to a question's bound),
  its cards' ids, its filters, its wires to filters it has, and no
  filter wired twice to one place on a card; one over
  a bound is refused whole, in the save's words. A stored filter changed
  in what it asks, or left out, by someone who may not see every card is
  refused whole too, before any card is judged (see "What someone who may
  not see every card may change"). A wire is judged once in
  a request, a run's or a save's, for each query judged (a saved
  question's as read, so two cards that read it at two revisions are
  judged apart), filter, and target, however many cards repeat it.
  Each card is judged as what it is: a saved question as a run of it as
  saved, a query of the draft as one the person composed. Each wire that
  is not the stored card's own is judged as the save judges it, by the
  same function (`authorizeWire`): one refused fails its card alone, in
  the save's words and naming the filter, before anything of the card
  runs. A query of the draft is judged whole, every wire of it with it;
  a stored card's wiring is compared with only for someone who may see
  its question, so no answer tells how a card someone may not see is
  wired. A card the draft holds as saved keeps its saved answer when
  editing begins.
- **What a filter can ask.** One table says which comparisons each kind of
  filter makes, how many values each takes, and which can list the wired
  columns' values to choose from (`PARAMETER_COMPARISONS` in
  `packages/core/src/parameter-input.ts`, below the query library because
  a save's contract reads it). The query library answers from it for
  everything above (`parameterValuesFor`, `filterOptions`): the settings
  offer those comparisons, the control and a public page take that many
  values, the words on the filter and in a subscription's message say the
  comparison ("Not Yes", "At least 10"), and the condition asks for it. A
  save refuses anything else at the setting to change, a run at the
  filter. The table is of what a filter asks; a SQL question's field
  filter makes the comparison its author gave it, so one wired to a filter
  must make the same one ([Parameters](#parameters)).
  A setting the comparison has no use for (choices read from the data,
  several values) is set aside in the editor's draft (`changeFilter` in
  `features/dashboards/editor.ts`): neither shown nor saved, and the
  filter's again when its comparison is changed back.
  A value is read one way too (`readParameterValue`), from a control, the
  address, a default, or a run's request, for the builder's condition and
  a SQL variable alike. A default that is not edited stays as it was
  given.
- **How a number is read** (`numberValue` in core, and `numberLiteral` in
  the query library for the value a statement is given). A number may
  travel as a double, and does where that changes nothing:

  | Given as | Is |
  | --- | --- |
  | A JSON number | The double it already is. An id past 2^53 must be given as text |
  | Text without an exponent (`1.50`, `9007199254740993`) | Its digits, up to 38. The statement is given a double where the double is written back the same (`0.1`), and otherwise the digits, bound exactly; whole numbers past 2^53 always as digits |
  | A whole number with an exponent (`9.007199254740993e15`) | Its digits (`9007199254740993`), as above |
  | Any other with an exponent (`1.5e-7`, `1e300`, 2⁻¹⁵⁰ in its 105 digits) | The double, where the text is how the double is written back or every digit of what it holds (at most 767); else its digits, up to 38 |
  | Anything else, one a double only comes near included | Refused: by a save where it is a default, and by a run |

  The address carries a number as a JSON number under the same rule, and
  as text otherwise.
- **Choosing filter values.** The filter bar, the default picker, and
  subscription settings use the same choices. A fixed list offers only
  its options, with their labels, without a request, and keeps the
  filter's kind. Each end of a between filter is chosen separately. A
  date range names a whole period, a yes or no choice is a boolean, and
  numbers compare by the digits they are read as, so `1.00` and `1` are
  the same choice; two options that are the same choice are refused on
  save, as is one the filter cannot read, and as is a list with nothing
  in it where the filter must have a value (`parameterIssue` in core).
  The list restricts what the page offers and what a click or a brush on
  a chart sets: a value it does not hold opens the click's other choices,
  with no filter among them. It does not restrict the address or a
  signed-in request, which take any value of the filter's kind: a list is
  a convenience, never a rule on who may see what (that is a row policy).
  Only a [public page](#public-links) is held to it by the server. A
  default outside the list stays visible for the editor to clear or
  replace before saving. A choice without a label is offered in the words
  the filter says its value in ("Previous 7 days", "Yes"), text with the
  blanks at its ends marked.
  The query library decides where a filter's choices may come from, for
  its kind and comparison (`parameterValuesFor(…).sources`): the values of
  the wired columns (`targets`) for text and numbers compared whole ("Is",
  "Not equal to"), a list of its own and a free-form input always; its
  settings offer those. A choice typed there is kept exactly (`asTyped`):
  as a number where the number gives back every character typed, and
  otherwise as its text, blanks and digits as they are. When everything
  the columns hold is known, the settings say that they do not hold the
  default (`outsideColumns`), for a filter that compares whole values; it
  can be saved, since columns change.
  A free-form filter requests no list, and neither does one whose
  comparison is typed. A filter with `targets` uses the dashboard's values
  route with the other filters' values. For a filter added or changed in
  the editor, including changes to its wiring or a wired question's query,
  the editor asks the first wired field it can identify, with the person's
  own access.
- **Loading.** Cards in view run first, in one stream of the dashboard's
  run route; cards within a window's height of it follow in batches of
  four, one stream at a time, so a dashboard of many cards never starts
  many statements from one browser. An answer is current for everything
  that decided it: the card as saved, its question at its revision, and
  each wire's target with its filter's condition and value. A card's
  question carries its revision, and a saved question's answer (on its
  page or as a card) says which revision ran; an answer for another
  revision than the page shows is out of date, taking no clicks, and the
  page reads the question (and the dashboard) again and runs it for that.
  What a card says of its question (its name, its chart, its columns) and
  the request that answers it come from one reading, and move together:
  an answer asked for anything else than what the page plans now is out
  of date from that moment. A dashboard read again reaches a viewing page
  whole; while editing, a question read anew reaches every card that
  shows it, but for one of the dashboard's own questions the person
  changed, and the person's changes stay theirs. Only the cards of the tab
  shown run, and none while a required filter is empty or while its SQL
  lacks a value: with a card's question comes what its SQL cannot run
  without (`needs`), so the page knows before it asks; other tabs'
  answers are kept, and shown again without a run when their tab comes
  back. Scrolling never runs a card again; a filter change runs again
  only the cards wired to it, and a save the cards it changed, cancelling
  the stream under way if it holds one of them. Each card shows its own
  progress (after 200 ms, in the shape of what it will draw), error with
  Retry, or "no access", and can be refreshed alone; identical queries
  running at once run once.

## Sign-in

- **Setup.** A new installation prints a one-time setup link. Creating the
  first administrator needs its token, which is checked before any
  password is hashed (attempts are limited per address), and closes setup
  in the same transaction.
- **Passwords.** scrypt hashes with their parameters stored beside them,
  rehashed at sign-in when parameters change. Administrators invite people
  with a one-time link; no email server is needed. A command on the server
  makes a recovery link for a locked-out administrator.
  - Inviting says what the person will be able to do in the shared root
    collection in Everyone and the groups chosen for them: asked of the
    access checker for a person in those groups and nothing else
    (`GET /api/v1/invitations/access?groupIds=…`, `access/invitations.ts`;
    administrators only; a group that does not exist is refused). The
    dialog says "They will be able to open and change what is in Our
    analytics." for edit, "…open what is in…" for view, nothing for none,
    with a link to the permissions on collections. It asks again when the
    chosen groups change, and says nothing until the answer for the groups
    chosen now has come.
  - A password a person types leaves its field as it is sent, on every page
    that takes one (signing in, setup, an invitation, a reset, a change,
    making a token, a provider's trial), and no cache of the app holds it.
    Refused, it is typed again; the rest of the form stays.
  - A sign-in starts its session, and writes a rehash, only if the password
    it checked is still the person's and they are still active, read under
    a lock on their row; a password change is written only over the one it
    checked. A reset in the middle of either wins.
  - Setting a password (accepting an invitation, a reset, a change) ends
    every other invitation and reset link the person has, and revokes the
    person's tokens for agents unless they uncheck it (`revokeTokens`; the
    API's default is to revoke). A reset by link, an administrator's or
    the recovery command's, is the strongest sign an account was lost: its
    page offers the choice, checked, as a change does, saying how many
    tokens (`liveTokens` of the link's description: whoever holds the link
    may set the password, so may know). The audit event of each of these,
    and of signing out everywhere, records how many live tokens were
    revoked and how many were left live (`tokensRevoked`, `tokensLeft`);
    Activity names the number left only when it is not zero.
- **Sessions.** 32 random bytes in an `HttpOnly`, `SameSite=Lax`, host-only
  cookie (`__Host-` and `Secure` when the site URL is HTTPS); only a hash
  is stored. A new token at each sign-in; an idle and an absolute lifetime
  (7 and 30 days by default); all of a user's sessions end when their
  password changes, they are deactivated, or they choose "sign out
  everywhere". Signing out of Novi ends Novi's session only, not the
  person's session at their provider. A session records how it began:
  `password` (a password or a one-time link), or the id of the provider it
  came through.
  - Sessions, one-time links, sign-in attempts through a provider, the
    sign-in limits' windows, and a person's last sign-in and the end of
    their sessions are timed on the database's clock (`db/now.ts`):
    written and compared with its `now()`, which every server shares, so a
    server whose own clock is wrong neither lengthens nor shortens them.
    The session cookie lasts the session's lifetime counted from when it
    is set, so the browser's clock decides when it goes, and `/me`'s
    `sessionExpiresAt` is the database's.
  - A person holds at most 100 sessions (`MAX_SESSIONS_PER_PERSON`); a
    sign-in past them ends their oldest, and says so nowhere. Signing in
    four times a day on three devices, never signing out, holds at most 84
    within the idle lifetime. The count is taken under the lock on the
    person's row that every sign-in holds, so sign-ins at once on several
    servers cannot pass it together.
  - A session begun through a provider also ends at the provider's own
    lifetime ("Sign in again after", a week by default), when the provider
    is turned off or deleted, and when the person is disconnected from it.
    Lowering the lifetime shortens sessions already open. So a person the
    provider removes, or gives less, keeps what Novi gave them at most
    that long: their next sign-in asks the provider again.
  - A session begun through a provider that reads each request ends too at
    the first request that does not name its person
    ([below](#a-proxy-that-has-signed-people-in)).
- **Providers** come in three shapes behind one registry
  (`identity/providers.ts`), beside Novi's own passwords:

  | Shape | Signs in by | Kinds | Shared code |
  | --- | --- | --- | --- |
  | `redirect` | Sending the browser to the provider and back | [OpenID Connect](#signing-in-through-a-provider), [SAML](#saml) | `redirect.ts` |
  | `credentials` | A name and a password typed on Novi's page, checked elsewhere | [LDAP](#signing-in-with-a-directory) | `credentials.ts` |
  | `per-request` | Reading each request, which says by itself who it is from | [Proxy header](#a-proxy-that-has-signed-people-in) | `arrival.ts` |

  Every kind declares its settings form, which the admin screen draws as
  it draws a database engine's, what an administrator registers at the
  provider (`registration`), whether it verifies the addresses it gives
  (`verifiesAddresses`), what a trial can find wrong and its words
  (`problems`), `normalize` (check settings, keep secrets apart), and
  `check` (ask the provider about itself); and then what its shape needs:
  `begin` and `complete` (where to send the browser, and who came back)
  with how its answers come (`answers`: in the callback's query, or as a
  form a page posts), `authenticate` (whose a name and a password are), or
  `read` (who a request is from). What follows once a provider said who someone
  is, [who gets in](#who-gets-in), the account, the session, and the words
  of a refusal, is one piece of code for all (`through.ts`). No kind is
  named outside its own folder (`identity/oidc/`, `identity/saml/`,
  `identity/ldap/`, `identity/proxy/`) and its one entry in
  `identity/builtin.ts`.

### Signing in through a provider

An administrator adds a provider (`/admin/sign-in`): a kind, a name, the
kind's settings (for OpenID Connect: the issuer, the client ID, the client
secret, and the scopes, `openid email profile` by default; for SAML,
[below](#saml)), and, for one that is told of Novi, what to register
there, which is shown first: the callback address,
`<site>/auth/<slug>/callback`, and what else the kind says. Secrets are
sealed with the installation's key, never sent back, and kept when a change
leaves them out; a change to a setting that decides where a secret goes
(the kind's `resetOn`: OpenID Connect's issuer, a directory's server and
how it is reached) asks for the stored secret again, saving and checking
alike, so no one can have it sent somewhere it was not entered for. A
provider starts turned off; turning it on and off is apart from saving its
settings, and refused with what to do where this server cannot use it
(`cannotUse`). Settings this server cannot use, saved over ones people sign
in with, end a way in as turning it off does: they are refused where that
is (the only provider while single sign-on is required, no administrator
left), and elsewhere until the request says they are meant
(`evenIfUnusable`), which the form asks once the server has said why.

**A provider is a way in** while it is on and this server can use it.
`identity/ways-in.ts` alone decides that, for every sign-in and for every
count of who can sign in: the administrators a change would leave, the
people requiring single sign-on would lock out, the last provider while it
is required, whether someone's tokens still act for them, and the
providers their account offers to sign in again with (what a session began
through is told apart from those, and stays what it was). One that is
on where the operator has since taken away what it depends on signs no one
in, so no one is counted as coming in by it: a proxy's header with no
proxy listed; a SAML provider on this machine over plain http once
`NOVI_SIGN_IN_LOOPBACK_HTTP` is off; or a kind whose answers a page posts
(SAML) where Novi's address is plain http, since browsers then keep the
cookie that binds the answer to the browser that asked, unless the page is
at Novi's own host on this machine (`cannotPostBack` in
`identity/cookies.ts`).

An OpenID Connect sign-in is the authorization code flow with PKCE
(`S256`), state, and nonce; the client is confidential
(`client_secret_basic`, or `client_secret_post` when that is all the
provider takes) or public.

1. **Start.** The sign-in page posts to
   `/api/v1/auth/providers/:id/start` with the path the person was going
   to. The server makes a transaction: the hash of the state, the nonce,
   the PKCE verifier (sealed), the return path (only a path of this site,
   never a sign-in page: `core`'s `safeReturnPath`), the provider's
   revision, and the hash of a value in a cookie that binds it to this
   browser (`HttpOnly`, `SameSite=Lax`, ten minutes; over HTTPS a
   `__Host-` cookie, so `Secure`, path `/`, and no `Domain`, which no
   other host under the same parent domain can set). For a kind whose
   answers are posted by a page of the provider's it is `SameSite=None`,
   without which a browser does not send it with such a form; browsers
   take that only over HTTPS. So where Novi's own address is plain
   `http`, a provider of such a kind can be saved but not turned on or
   tried, **Check** says why, and one already on is no way in: starting it
   is answered as starting one that is off. One at Novi's own host on this
   machine (both at `localhost`, or both at `127.0.0.1`) is the same site
   and is let through. The start answers with the provider's address.
2. **Callback.** `/auth/<slug>/callback`, a `GET` or a `POST` as the kind
   says, finds the transaction by its state, requires the cookie, and
   marks it used in the same statement, before the provider is contacted,
   so a callback replayed or raced finds it used. A transaction older than ten minutes, from another
   browser, or made before the provider's settings changed is refused.
   Until the cookie has matched, a callback costs a lookup and is counted
   nowhere (see [Limits](#limits)).
3. **Checks**, the kind's own ([SAML's](#saml)). OpenID Connect's: the
   response's `iss` (RFC 9207) where the provider publishes it, the code
   exchanged with the verifier, and the ID token's signature (asymmetric
   keys from the issuer's `jwks_uri`; none and shared-secret algorithms
   refused), issuer, audience, expiry, and nonce.
   User information, when fetched, must be about the same subject.
4. **Who gets in** (below), in one transaction with the session it
   starts. Where the provider names an instant its own session ends by,
   Novi's ends then at the latest, on the database's clock, and so does
   its cookie; past it, or with less than the whole second a cookie lasts
   at least, no session starts, and the person is told it expired. The browser goes to
   the return path, signed in; or to
   `/auth/sign-in?failed=<kind>&provider=<id>`, where the page says in
   Novi's words what happened and what to do (`SIGN_IN_FAILURES`). Every
   refusal by the provider's rules is told as `not-admitted`, so the words
   never say whether an account has the person's address; the log and a
   trial say which it was. A first sign-in made twice at once (two
   servers, two tabs) meets the other's account and signs in to it.

The return path is resolved as a browser resolves it (`.` and `..`
segments, encoded unreserved characters) and refused when what results
could name another host: a leading `//` afterwards, a backslash, an
encoded slash or backslash, or an encoded control character in the path.
It is its own answer when checked again.

What a provider or a callback sends is never shown, logged, stored, or
put in an error: not its `error_description`, a code, a token, an
assertion, or a claim's value. Failures are logged by Novi's own kind and
problem names. The one exception is a posted answer to a
[trial](#trying-a-provider), kept sealed until the trial is completed.

Every request to a provider goes through the operator's host rules
(`NOVI_ALLOWED_HOSTS`, as data sources do; cloud metadata addresses are
never reached), to the address the rules checked, with a time limit (ten
seconds, from looking the host up to the last byte of the answer) and a
size limit (1 MiB), and follows no redirect. An address of
a provider's is `https`, except a loopback address over plain `http`
where the operator allows it (`NOVI_SIGN_IN_LOOPBACK_HTTP`). Starts and callbacks are limited
per address in the application database ([Limits](#limits)).

The settings that say whose subjects a provider's identities are (a
kind's `identifies`: for OpenID Connect the issuer, where a subject is
unique, and the client ID, which pairwise subjects such as Entra ID's
depend on; for SAML the issuer and which attribute names a person) do not
change while anyone has an identity there: the same
subject at another issuer is another person. Another issuer is another
provider.

### SAML

Novi is a SAML 2.0 service provider for the web browser sign-on profile:
a request by the redirect binding, an answer by the POST binding. Its
entity ID is `<site>/auth/<slug>/metadata`, where its metadata is served
to anyone; its assertion consumer service is the callback.

**Setting it up.** An administrator gives the provider's metadata, by
address or pasted, or its sign-on address, issuer, and signing
certificates (up to ten, for moving from one to the next, and nothing
beside them: a text that holds a certificate cut short, or anything else,
is refused whole, also where it stands inside one block, whose decoded
bytes must be exactly the certificate read from them). An address is read
once, when the form is checked or
saved, through the outbound module (1 MiB, ten seconds, no redirect).
What the metadata says is what is saved, as if entered, and what the form
then shows: Novi reads it again only when an administrator asks. A
certificate is RSA of 2048 bits or more, and is trusted because it is
there, whatever its dates; a private key is refused.

**The request** is not signed: Novi keeps no key. All it asks is an answer
at an address the provider has registered already, and an answer is
believed for its own signature and the browser that brings it. **Check**
says when the provider's metadata asks for signed ones
(`WantAuthnRequestsSigned`); it can be saved all the same, since a
provider may publish that and still take unsigned ones from an
application it is told to. The request's `ID` is the transaction's nonce
and its `RelayState` the state, both random and apart.

**Who a person is, is read only from the bytes the assertion's signature
covers**, as the verifier hands them back, by the same parser with the
same options: never from the document as it arrived. That document can
only be a reason to refuse. So nothing moved, copied, or put around a
signed assertion is ever read as part of it, and the assertion is parsed a
second time for that. In code, the reader of an assertion takes a type
only the verifier makes (`VerifiedText`).

**The answer** is believed only when all of this holds:

| Rule | How |
| --- | --- |
| It is read one way | One parser (`@xmldom/xmldom`, `xml-crypto`'s own) reads all XML. A document type or a processing instruction is refused before it reads any, so there are no entities but XML's five and nothing is fetched. Every tag must end the element that is open. At most 250,000 characters, 20,000 tags, 40 levels, 100 attributes on one element, and 200 different names, counted before the parser reads it: anyone may post one, and the work of reading grows with the square of some of these. |
| It holds one assertion | One `Response`, one `Assertion` directly in it, none anywhere else, no `ID` twice in any spelling. |
| The assertion is signed itself | Its signature stands directly in it, over exactly that element by its `ID`, with the two transforms SAML names (enveloped signature, exclusive canonical form), and verifies. A response signed around an assertion that is not signs nobody in. |
| Every other signature in it verifies too | The response may have one of its own, held to the same rules; nothing is read from what it covers. One anywhere else is a refusal. |
| By an algorithm on the list | RSA with SHA-256 or SHA-512, or RSA-PSS with SHA-256; digests SHA-256 or SHA-512. |
| With a certificate the administrator gave | One the answer carries is never a key: it only tells a trial that the provider has a new one. |
| What is read is what was signed | The rule above: the canonical text whose digest was verified. It has no comments, so none can cut a name short. |
| It is from this provider, for this Novi | Issuer (the assertion's, and the response's where given), audience (every restriction), recipient, and destination, compared exactly. A condition Novi does not know is a refusal. |
| It is in time | `NotBefore` and `NotOnOrAfter` of the conditions and of the bearer confirmation, which must have an end, on the database's clock with 60 seconds' allowance either way. |
| It answers this browser's request | `InResponseTo` names the request of the transaction its `RelayState` and the browser's cookie find, which is used up first. |
| It is used once | The assertion's `ID` is kept as a hash (`sign_in_answers`), in the transaction that starts the session. The statement that records it does so only while the assertion's time still runs, on the database's clock at that moment, and it is refused as expired past that: however long a sign-in waited, no answer is taken whose record may be gone. A record is kept an hour past the time it guards. Two servers meet at that row. |

`xml-crypto` does the cryptography and the canonical form; Novi decides
what a signature may look like before the library sees it, and gives it no
other algorithm and no other key. The library first says which certificate
made the signature's value, which costs little, and only then verifies the
whole document with that one. It neither fetches nor reads files. An
encrypted assertion, name ID, or attribute is refused, each in words that
say what to turn off: it comes over TLS through the browser of
the person it is about, and reading one would take a private key to keep
and block ciphers whose padding can be guessed at.

**Who it is about** is the name ID, exactly as written, or an attribute
the administrator names; a transient name ID identifies no one and is
refused. Email and name come from the attributes providers commonly use,
or those named in the settings. Of several addresses the first is taken,
and a trial warns of it. Attributes are the claims of
[who gets in](#who-gets-in), beside the name ID (as `NameID`). SAML has no
word for a verified address, so one counts only where the provider's rules
vouch for it. The instant the provider's own session ends by is
`SessionNotOnOrAfter`, with no allowance; the earliest, where it says
several.

**Started at the provider.** An answer nobody asked for is refused, with
words that say to start at Novi, unless the provider's settings allow it:
anyone who can sign in there can post their own answer from another
person's browser, who then works in the wrong account without knowing.
Allowed, it is held to every other rule, must name no request, is counted
by address by itself, and leads to the home page whatever its `RelayState`
says.

Signing out ends Novi's session only: there is no single logout.

### Signing in with a directory

LDAP (`identity/ldap/`) signs people in on Novi's own page with the name
and password they have in a directory, through `ldapts`. The sign-in page
posts them to `/api/v1/auth/providers/:id/sign-in`. One connection serves
one sign-in, in this order:

1. **A password that is empty, or could be taken for empty, is refused**
   before anything is counted or asked. A directory answers a bind with a
   name and no password as success, for anyone (RFC 4513, 5.1.2). That is
   a password of no characters; one of blanks is an ordinary password by
   the document, but no one's, and one made only of characters that show
   nothing may be prepared into an empty one (RFC 4013), so both are
   refused too, as is one holding a NUL, where a directory might stop
   reading. Novi's own account is held to the same, as it is saved and
   before anything is connected to: finding people as no one is a choice
   on the form, never what an empty password comes to.
2. **The attempt is counted** ([Limits](#limits)).
3. **Novi finds the person** as an account of its own, or as no one where
   the administrator chose so: a search under the search base for the
   entries whose sign-in attributes equal the name, of which there must be
   one. The name is the value of an equality filter and is never written
   into a filter's text, and no distinguished name is ever made of it, so
   no character typed means anything there. A name that is not text a name
   can be (a NUL, a line's end, half a character) is searched for as a
   name nobody has.
4. **Novi binds as that entry** with the password. The directory says
   whether it is right; Novi keeps it for the request alone, in no log,
   error, or row. The bind asks for the directory's password policy too,
   where it has one that answers (draft-behera-ldap-password-policy, as
   OpenLDAP and 389 Directory Server have): a password it says must be
   changed, or has expired, signs no one in, though the directory took it,
   and the person is told to change it there. Active Directory has no such
   answer: it refuses such a bind as it does a wrong password. One result
   alone says that a password is wrong (49, `invalidCredentials`), and not
   where the directory marks the account as locked beside it: any other
   refusal is of something else, and is [no guess](#limits).
5. **Groups** are read as Novi's own account again: from an attribute of
   the person's entry (`memberOf`), or by searching for the groups that
   list the person, and, where asked for, the groups those are in, each
   once. More than 1,000 refuses the sign-in, since leaving some out would
   change what someone may see without a word.

No such person, more than one, someone whose guesses are used up, someone
the directory refuses whatever their password, and a wrong password have
one answer. Each asks the directory the same, one
search and one bind (to a random name nobody has, where there is no one to
try the password on), and is answered after a whole number of seconds, so
neither the words, nor what the directory is asked, nor, as nearly as can
be arranged, the time says which it was. A directory that takes more than
a second to refuse one of them and not another can still be told apart by
someone who asks often enough; the limits bound how often. An
administrator's trial says which it was.

- **Who a person is** is an id the directory gives once and never to
  another entry (`entryUUID`, `objectGUID`, and two others on offer), not
  a user name, which may be changed or given to someone else later. It is
  the kind's `identifies`; the directory's address is not, since a copy of
  a directory, or one that moved, holds the same ids.
- **The connection** goes through the outbound module
  (`outboundSocket`), to the address the operator's host rules checked;
  the library is handed that open socket and can open none. It is
  encrypted before anything is sent on it, from the start or by StartTLS,
  its certificate checked for the host as entered against the system's
  authorities or the one the administrator gave. An unencrypted one is the
  administrator's choice, whose line on the form says that it lets the
  network read everyone's password. No referral is followed. All of a
  sign-in has ten seconds, and the directory may send 4 MiB in it. One
  that is down, slow, or broken fails for itself alone.
- **Claims** are `dn`, `groups` (each a distinguished name), the
  attributes Novi reads, and any attribute a rule or a mapping names. A
  directory does not say whether an address is verified, so it counts as
  verified only where the rules vouch for its domain.

### A proxy that has signed people in

**Proxy header** (`identity/proxy/`) signs in whoever a proxy in front of
Novi names in a header the administrator chose. A header is text anyone
can send, so it is believed on one condition: the connection itself came
from an address the operator listed for this, in `NOVI_SIGN_IN_PROXIES`.
From anywhere else, the request is read as naming no one.

- **A list of its own.** `NOVI_TRUSTED_PROXIES` counts for nothing here.
  It says whose `X-Forwarded-For` is believed, so it holds load balancers,
  or the network they are in, and a load balancer passes on every header a
  visitor sends. An administrator who adds this provider is often not who
  wrote that list; whose word signs people in is for the operator to say,
  by itself.
- **A narrow one.** A network wider than a /24 (a /64 of IPv6) stops the
  server at start: that is one network of machines at most, and any larger
  one holds others than the proxies.
- **Without it**, the provider cannot be turned on, and one already on
  signs no one in and is no one's way in, wherever those are counted. An
  operator who empties the list can so leave no administrator who can sign
  in, which no rule in Novi can refuse: the recovery command is the way
  back.

Whether the proxy removes the same headers from what it is sent, Novi
cannot see; the form says that it must, and there is no header by default,
not even one proxies commonly send. A header is read by its exact name, in
any letter case: one spelled with an underscore for a dash is another.
[Running Novi](running.md#behind-a-proxy-that-signs-people-in) says what
must be true of the network.

- **One name.** The header must be sent once and hold one name or address,
  in UTF-8, without blanks, commas, or characters that show nothing. Two
  headers, or a list, is what a proxy that adds its own beside a visitor's
  makes; they are read from the request as it arrived (Node's
  `rawHeaders`), since Node drops or joins them. Anything else signs no
  one in. An empty header names no one.
- **The session is Novi's own.** It begins in one place, a `POST` to
  `/api/v1/auth/providers/:id/continue`. A page first asks who is signed
  in (`GET /api/v1/auth/status`); the answer marks the provider that names
  the request's person (`arriving`) and makes nothing: no account, no
  session, no entry in Activity. The app then sends the `POST` at once,
  with nothing to press.
- **Requests that change things**, that `POST` among them, keep their own
  protections (the site's `Origin` and the custom header): the proxy adds
  its header to requests a page elsewhere has the browser send, too, so
  such a page signs no one in.
- **Every request of the session** is held to the header still naming the
  same person: one that names someone else, or no one, or did not come
  through the proxy, ends the session and is answered as without one. So a
  session's cookie taken from a browser opens nothing by itself.
- **Signing out** lasts in that browser until the person goes on by a
  button on the sign-in page: a cookie remembers it, since the next
  request names them again. A page that goes on by itself says so
  (`asked: false`), and is refused where that cookie is.
- **Tokens** are asked for as ever: the header stands in for none, and
  `/mcp` does not read it.

### Who gets in

An identity is (provider, subject). Someone with an identity signs in to
its account, if the account is active. Without one, their address counts
only if it is **verified**: the provider says so (`email_verified` true,
or the text "true"), or the provider's rules vouch for its addresses at
the named domains ("addresses at these domains are the provider's own")
and it does not say otherwise. Addresses are held to the schema an
invitation's address is, and compared by `core`'s `normalizeEmail`, which
folds ASCII letters only: a look-alike (the Kelvin sign for `K`, a dotless
`i`, fullwidth letters) is another address.

| Case | Rule |
| --- | --- |
| A verified address an account has | Refused by default: an address alone never opens an account. A provider's "people who have an account here sign in to it" joins them when the address's domain is one of the provider's named domains (the setting needs at least one) and the account has no identity at that provider yet. Each joining is an audit event. |
| No account has it, or it is not verified | A new account (no password, in Everyone) only as the provider's rules allow: anyone it signs in, people with a verified address at its named domains, or no one. Otherwise refused. |
| A required claim | When set, must hold its value (equal it, or list it) at every sign-in through the provider. |

**An address nobody verified is proof of nothing**, and never keeps its
real owner out. It is never matched to an account: it joins none, and
blocks no one. A new account made with it keeps it as *unverified*
(`users.email_verified`), shown so wherever the person is listed. Unique
addresses are the verified ones: an invitation for the address, or a
verified sign-in with it, makes the real owner's account beside it, and
the unverified account keeps the text as a label it does not own. Novi
makes no invitation or reset link for it; password sign-in and the
recovery command find the verified account. Its address becomes verified
when an administrator sets it, or when its provider later vouches for it
and no other account has it.

People can be added before they first sign in (name, address, groups);
with the joining setting, their first sign-in through the provider is
that account.

- **Groups.** A mapping is a claim, a value, and a group: the claim equals
  the value or lists it. The memberships a provider gave are replaced at
  each sign-in through it; those an administrator gave are kept. A
  sign-in never takes Administrators from the last active administrator
  who can sign in (it is kept, and a warning logged).
- **Attributes.** A mapping is a claim and an attribute. Each sign-in sets
  every mapped attribute from its claim, and removes one the claims no
  longer hold. Attributes a provider gives are shown on the person's page
  and cannot be changed there; they are security data (row policies read
  them). A whole number a double cannot hold exactly (above 2^53) is kept
  as its digits, as text, from the ID token and from user information.
- **Names.** Control characters and the marks that change the direction
  text is drawn in are taken out of a provider's name for a person.
- A sign-in that changes groups or attributes raises the person's revision.

### Trying a provider

**Try it** on a saved provider, on or off, runs a sign-in that starts no
session and changes nothing: with the name and password typed on the
provider's page, or on the administrator's own request
(`/api/v1/sign-in-providers/:id/trial/here`, counted against the limits a
sign-in is), or by going to the provider and back. That callback sends the administrator back to
the provider's page with the provider's answer in the address's fragment
(`#trial=`; for a posted answer its state alone, with the answer kept
sealed in the transaction, which completing it deletes), which the page
takes out of the address and posts to
`/api/v1/sign-in-providers/:id/trial/complete`; the server completes it
once, for the administrator who began it, and answers with who the
provider said signed in, every claim, what to mend at the provider though
the answer is good (its kind's warnings), and what Novi would do with it.
It is shown once and stored nowhere. Where a kind can say what was wrong
in words of its own (`SignInError`'s `said`), the trial shows them, and
the sign-in page never does. From the claims shown, a value can be mapped
to a group or a claim to an attribute, as a change to save.

A trial carries the revision the page shows, and is refused with a
conflict, before anything is sent anywhere, once that is not the saved
one: a password goes only where the administrator saw it would. When the
page reads a newer revision, it drops what a trial found and one still on
its way. **Check** of a saved provider's form is held to the same: its
answer is shown beside the revision it was over, and beside no other.

### Requiring single sign-on

A setting, saved by revision, that turns off password sign-in, invitation
links, and reset links for everyone; the server's recovery command still
makes a link that works ([Running Novi](running.md#locked-out)). Sessions
already open, a password's included, go on until they end.

- Only an administrator whose session began through a provider that is a
  way in may turn it on, so they know it works.
- Before it is turned on, the screen says who could not sign in: active
  people without an identity at a provider that is a way in, whose account
  no such provider would open by its address. That is judged by the rule a
  sign-in is judged by, one function (`identity/admission.ts`): the
  account's address is verified, and a way in joins its domain and either
  is of a kind that can say an address is verified (OpenID Connect is;
  SAML, a directory, and a proxy's header are not) or vouches for that
  domain.
- While it is on, the last provider that is a way in can be neither turned
  off nor deleted.

### Taking a way in away

| Change | What goes with it |
| --- | --- |
| Turning a provider off | The sessions begun through it; their people's tokens until they sign in again, and while they have no other way in. |
| Deleting a provider | Its identities, attempts, and sessions, the memberships it gave (each audited as one removed by hand is), and the attributes it gave; the tokens of the people it signs out until they sign in again, and of anyone left with no way in. |
| Disconnecting a person from a provider (their page) | Their identity there, with the memberships, attributes, and sessions it gave them; their tokens are revoked for good, since whoever the identity was may have made them and Novi cannot tell which (audited with how many); their next sign-in through it is treated as their first, and the provider's rules of who gets in decide again. Audited. |
| Mapping nothing to Administrators from a provider | Nothing at once; the Administrators it gave go at each person's next sign-in. |

Each asks first, saying what it does now
(`GET /api/v1/sign-in-providers/:id/impact`: who is signed out, the
administrator asking included when their session began through it, who
has no other way in, which memberships and attributes go, and in which
groups). Each is **refused when it would leave no active administrator
who can sign in**, under the lock every change that can remove an
administrator takes. An administrator counts when they are active, in
Administrators, and have a way in that the change leaves: a password
while single sign-on is not required, or an identity at another enabled
provider. The refusal says what to do first. If Novi ends up without one
anyway (a database restored without a provider), the recovery command
makes its person an administrator ([Running Novi](running.md#locked-out)).

The same rule, one function (`identity/administrators.ts`), judges every
change that can take away an administrator, a way in, or a membership of
Administrators, each describing what it takes away:

| Change | What the rule counts without |
| --- | --- |
| Deactivating someone | Them |
| Taking someone out of Administrators (their page, or the group's) | The membership an administrator gave; another origin keeps them in |
| Requiring single sign-on | Every password |
| A provider turned off, deleted, mapping nothing to Administrators, or someone disconnected from it | What it ends there (the table above) |
| A sign-in whose claims no longer give the last one Administrators | That membership: they keep it instead |

It is asked under the administrators' lock, after the rows the change
holds, so of two changes at once that would each be allowed alone (each
taking the other out, say), the one judged second sees the first and is
refused (409). Someone no longer an administrator when they ask is
refused by the access check (403). Where no administrator can sign in
already, nothing more is refused, and the recovery command is the way
back. Administrators itself cannot be deleted, and no route removes a
password. The people pages offer neither deactivating nor taking out of
Administrators where the rule would refuse it (`canDeactivate`,
`canRemove`).

### Limits

Every limit is kept in the application database (one statement counts
and reads, so attempts at once cannot pass together), counts a refused
attempt nowhere, and is shaped so that only the person it limits can fill
it. Its windows begin and end on the database's clock, which every server
shares: a server whose own clock runs fast cannot end one early. An address is counted by itself (IPv4) or by its /64 (IPv6), the
block one subscriber is given.

| Limit | At most, in 15 minutes | Counted |
| --- | --- | --- |
| Password sign-in, one account from one address | 10 failures | Before the password is hashed; a success gives its attempt back. |
| Password sign-in, one account from anywhere | 100 failures | As above. Its tripping is audited (`user.sign-in-limited`, with the address) once per window. |
| Password sign-in, one address | 50 failures | As above. |
| A name and password a provider checks | As the three above | By the name as typed (letter case, blanks, and characters that show nothing make no other name) at that provider; the count for an address is the same one, so a provider adds no guesses. Not counted when the provider did not answer. |
| Wrong passwords for one person at a provider that checks them | As many in a row as its settings say (4 by default), then none for 30 minutes after the last | Before each is sent on, by the provider's own id for the person, so the ways of typing one name share it, and settled as soon as the provider answers it, as below. Audited as above. |
| Checking a person's own password, one account (changing it; making a token) | 10 wrong passwords | Before the check; a right one gives it back. |
| Sign-ins through a provider begun, one address | 200 that did not end in a sign-in | At the start; given back when the callback signs someone in. |
| Callbacks from a provider, one address | 50 that did not sign anyone in | Only once the binding cookie matched a live attempt: a page elsewhere can make its visitors' browsers send callbacks, and none of them is counted. |
| Answers nobody here asked for, one address | 50 that did not sign anyone in | Only at a provider whose settings take them; a page elsewhere that sends them fills nothing else. |
| Setup, one address | 20 | Before the link is checked. |

A directory counts wrong passwords itself, and locks the account past its
own limit, everywhere the account is used. Kept below that limit, the
count for one person means that nobody can have Novi's sign-in page lock
someone out of the directory, as long as the directory forgets wrong
passwords within the 30 minutes too: at most, someone who keeps guessing
keeps them out of Novi's page. While it is used up, the right password is
answered as a wrong one is, and not sent on.

Each guess at a provider that checks passwords is counted by itself
(`identity/guesses.ts`), since what counts depends on how it was answered:

| The guess | Counts |
| --- | --- |
| On its way, or never answered (the connection broke, the server died) | Yes: the directory may have counted it |
| Answered as wrong | Yes, from when it was answered |
| Answered as right | No, whatever fails after it (the groups cannot be read, the rules let no one in); nor do the wrong ones answered before it was sent, which the directory forgets with it. Those still on their way, and those answered since, go on counting. |
| Answered without judging the password (the account is locked, a rule or a failure refuses it, the directory is busy, takes none on this connection, or names another server) | No, and the wrong ones answered before it still do. Someone unlocked in the directory signs in at once. |

A directory that answers for a locked account exactly as for a wrong
password (Active Directory does) leaves nothing to tell them apart by, so
that counts as wrong. The limits by name and address count every refusal
alike, judged or not: were a locked person's not counted there, asking on
without ever being told to wait would say who is locked.

Ten guesses from another address never keep an account's owner out. The
account's own ceiling bounds guessing spread over many addresses: 100 in
15 minutes is 9,600 a day and 3.5 million a year. Novi asks for 8
characters at least; 8 lowercase letters alone are 26^8, about 2×10^11
passwords, which at that ceiling take some 60,000 years to try, and 600
years for 1% of them. The ceiling does not protect a password people
commonly choose, which is among the first anyone guesses, so a password
among the 10,000 most used is refused wherever one is set (setup, an
invitation or reset link, a change), compared as it is hashed (normalized
to NFC, otherwise exactly), before anything is counted, as an error of its
field. The list ships with the server as data
(`identity/common-passwords/`: Mark Burnett's public-domain list of ten
million passwords as SecLists carries it, under SecLists' MIT licence; its
README says how it was cut); checking asks nothing of the network.
Passwords set before are not checked when someone signs in. Someone guessing
from 10 addresses or more can keep an owner out for 15 minutes at a
time; the audit event says from where.

A *subject* is a user or the system itself (profiling). An agent or
[public link](#public-links) carries the person's subject narrowed to
the invocation. For a link, `loadUserSubject` reads the publisher anew.
The checker honors the person's grants, attributes and row policies
within the published tables and native sources. Its ceiling is viewing
answers. It has no administrator powers, collection access, query authoring,
agent tools or session.

## Access

Administrators can do everything. For everyone else, grants are given to
groups.

| Grant | On | Levels |
| --- | --- | --- |
| Content | A collection | `none`, `view`, `edit` |
| Data | A data source, or one schema or table of it | `none`, `view` (see results of saved questions and dashboards), `query` (build questions) |
| Native | A data source, with `query` | May write native queries |
| Row policy | A table grant | A condition, which may read user attributes, limiting the rows that grant shows |

**Combining grants** (`core`'s `access.ts`, used by the server to decide
and by the admin screens to explain):

- Within a group, the most specific grant applies: a collection's own grant
  before its parent's; a table's before its schema's before its source's.
- Across a person's groups, the most permissive result applies. There is no
  deny: `none` in one group never removes what another gives.
- The rows a person sees of a table are the union of what each group that
  gives the table shows: its policy's rows, or all rows if that grant has
  no policy. A policy therefore has no effect on someone another group
  gives the same table unrestricted.
- A decision looks its grants up; it does not search every grant for them.
  Whoever decides many tables or groups (a request's checker, the
  permissions answer and its page) makes one `DataGrantIndex` of the grants
  it read, by place and by group, and drops it with them: nothing about who
  may see what is remembered between requests. `ContentGrantIndex` is the
  same for collections.
- What a change to one group's data grants does is worked out by `core`'s
  `grantChangeEffect` over the grants before and after it: nothing, when
  a wider grant in a group that holds every member (Everyone, or one the
  server's data permissions answer lists in `overlaps`) gives the same;
  nothing for some members, when such a group holds only some of them; or
  a change. It needs only the tables that can tell grants apart: each
  table a grant names, one for each schema a grant names while it holds a
  table no grant names, and one for the rest (`decidingTables`). So the
  data permissions answer comes with the tables its grants name (without
  their fields; a policy's table is read as any table is), the schemas
  they name with how many tables each holds, and how many tables the
  source holds in how many schemas, never every table; the schemas and
  tables to add an exception on are listed a part at a time with a search
  (`GET /api/v1/permissions/data/:id/schemas` and `table-list`). A group's
  exceptions, on collections as on data, are drawn 50 at a time, only by
  pressing **Show more**, so the next group stays within reach; fields are
  read of the tables drawn alone.
  A list longer than that has a search over every exception by what its
  row says now, worded by what writes the row (`policyWords` for a
  policy: where its table's fields are not held, its columns are said by
  the names they have by default). A row that no longer says what was
  searched for stays only while its change is not saved or the keyboard is
  in it. Going to an exception that is not drawn searches for it by its
  place, and so does adding one; adding one where the group has been given
  a grant meanwhile goes to that grant instead of replacing it, and the
  page's live region says why. The data
  permissions screen says the effect on each change it
  confirms and beside a standing exception or policy, naming the grant
  that decides and going to it, and shows each person's effective access.
  A change that changes nothing for anyone in the group is confirmed by
  that alone, first ("Changes nothing for Sales: Everyone can build
  questions on Shop, and everyone in Sales is in Everyone."), never by the
  effect it will not have; one that changes nothing for some says what it
  does, then for whom it does not (`changeLine`, one rule for every kind
  of change).
- A user attribute a policy reads that the user lacks matches no rows.
  An attribute with several values matches any of them where the policy
  compares it with `=` (or none of them, with `!=`) or lists it in `in`;
  a policy that uses such a value anywhere else refuses the run.
- An attribute's value is read as what the policy compares it with: text
  of a number as that number, exactly, against a number; a number as its
  text against text; `true` and `false` likewise. A value that cannot be
  read so refuses the run, naming the attribute, and so does a number
  with more digits than the data source's engine holds: a policy's number
  is never rounded to one the engine does hold.
- The page that explains one person's access applies each policy that
  limits their rows with their attributes, as a run would, and says where
  one cannot be applied and their runs are refused.
- A row policy is checked like any expression on its table before it is
  applied; one that does not resolve to a condition refuses the run. One
  with a function its data source's engine cannot compute is refused as it
  is saved, by the group and the table it is for, and the permissions page
  does not offer the function. One stored so (the engine or the build had
  the function when it was saved) is marked on that page with the function
  that is missing, and holds back a save of the source's grants until its
  condition is changed or removed in that save.
- Whole-source access, which native queries need, is what one group gives
  on the source itself, lowered by that group's narrower grants and
  policies.

**What needs what.**

| To | A person needs |
| --- | --- |
| See a question or run it as saved | `view` on its collection, and `view` on every table it reads, including through questions it is built on. For a native question, or one built on one: `view` on the whole source, with no row policy. |
| See a dashboard | `view` on its collection. Each card is then judged as its question; one the person may not see shows as unavailable, without its title or query. |
| Copy a dashboard | Seeing it, outside the trash, and `edit` on the collection the copy goes in. A card of a question they may not see is left out, and so is one of the dashboard's own questions built on one not in the copy. |
| Copy a question | What saving a new one needs: `edit` on the collection chosen, and `query` on everything it reads (`native` for SQL). |
| Turn on public links or change framing sites | An administrator using their own session, even when sharing is off. |
| Make, review, publish, list, take over or stop public links | An administrator using their own session while sharing is on. Publication also needs the current item outside the trash and the checks under [Public links](#public-links). Stopping needs no access to the item. |
| Open a public page, run a card or list filter choices | Sharing on, matching digest, link in date and unrevoked, active publisher still allowed to publish and see the item, item outside the trash. Each read also needs access to the data it uses. |
| Read history or one version | Seeing the thing today. A question version also needs sight of what it reads today. Card titles, overrides and wires are withheld as on a dashboard, and a collection out of sight is unnamed. |
| Restore a version | Seeing the thing, and what an edit of it needs: `edit` where it is, out of the trash. The restored queries need the access of a query the person composed, including for identical SQL. |
| Build or change a query, preview it, or drill through | `query` on every table read; `native` for native queries. |
| Edit a question's name, description, or chart; move or archive it | `edit` on its collection (and on the destination's, to move). |
| Move, trash, restore, or delete for good a collection | `edit` on it, on its parent (and on the destination, to move), and on every collection inside it. |
| Delete something for good | What putting it in the trash needs, and that it was put there itself. Never an agent, whatever its token allows. |
| Remove a deactivated person for good | Being an administrator, and not being that person. |
| Move something into one's own items (one's personal collection) | What a move needs, and having made it: a question or dashboard (with every question that belongs to the dashboard), or a collection and everything in it at any depth. An administrator moves anything; what is in one's own items already moves within them. Anyone else is refused: "Only the person who made it or an administrator can make this private." Putting a colleague's work in the trash is not limited so: the trash is where others find it. |
| Rename the root collection | Being an administrator. |
| Run a dashboard's draft (the editor's cards as it holds them) | What saving it needs: `edit` on the dashboard's collection. Each card then as what it is (a saved question as a run of it as saved, a query of the draft as one composed, with every wire it carries), and each wire not the stored card's own as wiring it needs. A card whose question the person may not see is refused, and no stored wiring is read for it. |
| Wire a dashboard filter to a card (a new or changed wire) | `edit` on the dashboard's collection, and what composing the card's question with that filter needs: `query` on everything it reads, `native` for a SQL question's tag. Seeing the question is not enough. Changing what a filter asks of a column (its type, operator, several values, or listing the column's values) makes each of its wires new. |
| Change what a stored filter asks, or remove it | `edit` on the dashboard's collection, and seeing every question card the dashboard stores. Its name, address, need of a value, and default need only `edit`. |
| Choose values in a saved dashboard's filter | Its own list: seeing the dashboard. Its columns' values (`targets`): what seeing the wired cards needs, with the person's row policies. A free-form filter lists nothing. |
| List field values while building | `query` on the table. |

- Something a person may not see is, to them, something that does not
  exist. A collection, question, or dashboard they may not see answers
  every route that names it as an id that names nothing does
  (`not-found`, "There is no such question, or you do not have access to
  it."), whatever the request sends: a wrong revision, an oversized
  change, a guess of its query. Access is decided before anything of the
  thing is read, compared, or told (`access/checker.ts`'s `unseen`). A
  dashboard's card is the exception: the person may see the dashboard,
  so a card whose question they may not see answers `forbidden` and
  shows as unavailable.
- A revision is compared only for someone who may see what it is of: a
  save, a move, the trash, or a download for a stale revision and for
  the current one answer alike to a person who may not see the thing
  (one in a collection they may not open, a question whose data they may
  not see, a dashboard card's question they may not see).
  `test/revisions-unseen.test.ts` walks every route whose request carries
  a revision. Someone who may change a question but not see its data is
  told its revision: every change they may make answers with its outline,
  which holds it.
- A data source a person may not use, and its tables and fields, answer
  every route and every agent's tool that names one as an id that names
  nothing does, in status, body, and headers: access to the source is
  decided before it is looked for. `test/agents-unseen-sources.test.ts`
  walks every route contract and tool that takes a source's, table's, or
  field's id (in the path, the query, or the body), so one added later is
  held to it without being listed.
- What a person can learn of what they may not see, known and accepted:
  the name of every group that can open a collection they can open (its
  `audience`); when something was made, from its id (a UUIDv7 holds its
  creation time); the ids, never the names, of the collections above one
  they can open (its path); from `actions.move` being false on a
  collection they may otherwise move, that something inside it is not
  theirs to edit; that an id they send for a dashboard's new question
  is one another question has: one answer (`conflict`), whatever that
  question is, wherever it is, and whoever may see it; and, from a move
  into their own items being refused ("Only the person who made it or an
  administrator can make this private."), that something in what they
  would move is someone else's: work hidden from them is not taken from
  its maker either. The refusal is the same whether what stops it is
  seen or hidden, and says nothing of how much or what.
- Seeing content never gives data: both grants are always needed.
- Queries run as the person asking, never as their author.
- Personal collections are their owner's (and administrators').
- **A new installation** starts with one content grant: Everyone `edit` on
  the root collection, so the first people invited can save where their
  colleagues will see it. It is made in the transaction that creates the
  first administrator, shows in Permissions like any grant, and can be
  narrowed there. An installation set up before keeps the grants it has:
  no migration widens anyone's access.
- **Who can open a collection** is part of every collection the API
  returns (`audience`): its owner for a personal collection,
  everyone when Everyone may see it, or the groups that may (the first
  three by name, and how many more), each decided by `core`'s
  `groupsThatCanSee`: where the collections are and every group's grants
  on their paths are read in one statement each time it is said, so it
  names who could open them at one moment, and reads no other grant.
  Administrators can open every collection, so `audience` leaves them
  out; screens say it wherever a collection is offered or shown, and name
  administrators where nobody but them and an owner can open it.
- New data sources ask who may use them: everyone may build questions,
  everyone may see saved questions, or administrators only.

An agent is decided as its person is, then narrowed by its token's scopes
and limits ([Who an agent is](#who-an-agent-is)): it never gets what its
person would be refused.

**Moves.** A page asks for a move's account before moving
(`GET /api/v1/{collections,dashboards,questions}/:id/move-preview?to=`):
whether the person may make it, in the words the move would be refused
with, decided by running the move itself as far as its decisions
(`content/moves.ts`) on a plain read: the same decisions, without the
tree's lock, a turn of the server's changes, or any row's lock (the move
decides again under them); whether the destination is their own items, and who
can open it there; for a question or a dashboard, which of those can also
see its data there (`access/readers.ts`); and, for a thing in someone
else's own items, whose they are and whether that person can open the
destination. Share asks for the account of where a thing is as well as
where it would go. Who can see the data is decided by the rules of a run
as saved (`view` on every table read, through joins and the questions it
is built on, and where each of those questions is; on the whole source
for SQL), for each group as a member of it alone (its grants and
Everyone's); a row policy is not counted. Groups are named only where the
person may otherwise know them by name (theirs, those named as who can
open the collection, any for an administrator); more are said as others.
Only what the person may see is spoken of, decided in `access/readers.ts`,
which takes questions by id and judges each as a dashboard judges its
cards: a question is spoken of only where it is shown to them as
available (there, not in the trash, where they may open it, and reading
data they may see, as a run of it as saved would decide). Of any other,
nothing is said, as for one on a data source that does not exist, and a
dashboard's account counts only the cards shown to them so.
For a dashboard it lists the questions its cards show
that are in someone's own items and that the person may see, each with
whose items it is in, whether it is offered checked (only the person's
own are), whether that person can open the destination, and whether the
move may take it; questions in shared collections are not listed and stay
where they are. A dashboard moves with the questions named in its move
(`questions`, each at the revision read) in one transaction: all of it or
nothing.

All decisions go through one module in the server. Routes never test
groups themselves, and API responses carry what the person may do
(`actions` on every collection, dashboard, question, and listed item:
rename, edit, move, trash, restore, delete; `canEditQuery`, `canQuery`),
decided by the same function the routes refuse with (`access/actions.ts`),
so the web app offers exactly those and never recomputes them.

### Access that stands still

A request reads each grant and each collection's place once and decides
everything on them, and grants change while it does. Nothing is let out
on access read before the thing itself, or something made after a grant
was taken away would show to those who lost it.

| Read | Keeps to it by |
| --- | --- |
| Questions, one or several (`readQuestions`); the data sources | Their order: the things first, where each is after it, then the grants |
| Every list, the collection tree, and a dashboard with its cards | One last statement (`AccessChecker.stands`): whether the person, their groups, those groups' grants, and the places of the collections walked are what the answer was decided on |
| Who can open a collection | One statement that reads its path and the grants on it |
| A change | Its own transaction, under the locks that hold access still |

When the last statement finds a difference, the read is made once more on
access as it is then; if that moves too, it is refused (`unavailable`,
"Try again in a moment.") and the web app asks again
(`access/steady.ts`). A run is decided when it starts, on what is
committed then.

### Lists

A list decides access in its statement (`access/statements.ts`), so what
a person may not see is never read to be left out: what a list's
statements answer for the access module to judge again, and so the work
and time of judging, depend only on what they may see, part for part
(`test/list-invariant.test.ts` holds both the answers and the rows
answered to that).

- **A question keeps what it reads** beside its query: every table its
  query reads itself (its source, its joins' sources, and the tables it
  reaches through foreign keys, as the query pipeline resolves them;
  `read_tables`, each table of another data source naming it, and each
  judged at its own), the questions it is built on, of any data source
  (`built_on`, null for none), and the longest chain of questions under
  it (`depth`). The
  questions built on one the person may not read are found once for a
  list, walking up through the index on `built_on`.
- **What a key reaches can change without a save.** It depends on the
  data source's metadata and on the columns of the questions the query is
  built on, so a question that follows a key keeps what its tables were
  worked out from (`reads_basis`: the source's metadata generation, the
  revision of each question read in working them out, and whether the
  query resolved). A sync, an administrator's edit, a synced copy
  published or started over, or a change to one of those questions leaves
  the row stale until a job works it out again (`question-reads`,
  `content/reads.ts`). Raising a source's metadata generation queues the
  job in the same transaction, whatever raises it; a question's change
  queues it for the questions built on it; and it runs every five minutes
  for any source with a stale row nothing queued.
- **A row that does not tell what a question reads** (stale, or not
  written), or one built on such a question, hides the question from
  everyone but its own person: who made it, or whose own items hold it.
  Their list lets it through and judges it after reading, so a stale row
  never hides a person's own work from them, and never lets anyone else's
  be read to be left out.
- **A query this release cannot read** (a document of another version,
  saved by a newer release) is left out by the statement for everyone, as
  its judgment leaves it out, and so is a question built on one. A
  document of this version that does not parse is still left out after
  reading.
- **A chain deeper than a run follows** (eight questions) is left out by
  the statement for everyone but administrators and the question's own
  person, as a run refuses it: both read the longest chain under it,
  whatever order a run follows its sources in. A question's depth is
  written with each change of a question's query, for it and for every
  question built on it; two saves at once on different servers can leave
  one out of step with the questions under it, which the question-reads
  job of its source puts right (the five-minute schedule looks for such
  rows too). Until then, its own person's list lets it through and judges
  it after reading.
- **What is not hidden:** the database still finds, and rejects in the
  statement, what matches a search's words and is hidden, and reads every
  row a part's order passes over: at 4,000 questions matching a search's
  words that a person may not see, a search took about 12 ms longer on an
  embedded database than one matching none, and the time of any search
  grows with how many questions there are.

## Subscriptions

A subscription names a live item, a tab and parameter values, a channel,
a local schedule, and user and group ids. The owner keeps the right to
manage it. Subscribing yourself requires view and choosing anyone else
requires edit on the collection. Administrators can manage every
subscription. A recipient can opt out of just their copy, even through a
group. The access decisions live in `access/subscriptions.ts`. Agent
invocations, public links and report subjects have no management rights.

Who is signed in is told with who they are whether any channel can send
(`Me.delivery`), so a menu offers to subscribe, or an administrator to set
delivery up, without a request of its own. The page of an item reads which
of the person's subscriptions fail only where something can be sent.

Recipient searches and saves use the same access predicates. Editors
can name their own groups and those visible in the collection audience,
and active people sharing an explicit group. Administrators can name
any active person and any group. Account and Admin use sealed cursors.
The statement restricts ownership and membership, collection access
and question reads. Content listings supply the final judgment. Each
part batches counts, last receipts and pause reasons. Only opening the
editor fetches a definition. Counts include people who opted out.

### Reading a report

Each sending expands the audience again. Identity records evidence of
use of the current address separately from an administrator's verification
for sign-in. Access checks it again before handoff. The worker loads a fresh user
subject for each recipient. The report narrowing keeps their effective
grants and row policies, caps them at view, removes administrator
privileges and forbids composing queries and writing SQL. Only the named
item may be opened. A run must begin with a saved question on that item
and match its revision and the captured filter values. A CSV requires
an explicit file request on a question. Dependencies are resolved by the query scope as
for an interactive read. A report adds nothing to recent items.

A question the recipient cannot see contributes no title. A card whose SQL
lacks a value under the subscription's values (`unmetNeed`) is not run: its
part names the filter that would give it, and never a variable. If all the
questions fail, the recipient gets no message. A manager sees totals.
A recipient sees their own receipt. Delivery records contain ids, times
and a token digest. The activity log records changes and counts. Neither
stores a message body or result rows.

`subscription` and `subscription-csv` runs take the recipient's turns and
use the download class of work at the source. Execution and result keys
include the sending id as well as the statement, bound values and effective
policies. After authorization two recipients with equal inputs can reuse
a result during that sending. A changed policy value needs its own run.
A CSV uses the download's limits and formula escaping. Only complete
files can be reused after the download statement is authorized and
compiled, up to one attachment budget in the job's memory.

The server uses the visualization registry's static light drawing and
notices. A drawing worker shares no objects with the server, so it is
given the address of the module that lists the server's visualizations
and makes its registry from that. It rasterizes SVG with the packaged Atkinson Hyperlegible Next
fonts and system fonts disabled. The server reads the two fonts' Unicode
character maps once. A glyph outside their coverage, visible or in a
label of a column the chart shows, selects a text table so the reader's
mail program can supply its fonts. The table is the chart told as one
(`asTable` in `@novi/viz`): its title and description, the columns it is
drawn from with groupings first, by the names it gives them, and a note
that it is shown as a table.
Grids and pivots use the same Herceg models as the app, including the
model's group and measure titles and totals. A cell over 4 KiB becomes
an omission notice before the worker sends the table back. Each of two sending slots has at most one drawing
worker. Starting it and loading the charts has a minute of its own, since a
small server takes long over it, and a drawing 15 seconds from when the
worker begins it (`DRAWING_LIMITS`). A worker that fails between two
drawings is replaced for the next one. A worker's memory is the
server's own, so a container without enough for it ends the server for
everybody. Before one starts, and before each further drawing, idle
[engine hosts](#engine-hosts) therefore end as they do for a host about to
start, where less than 64 MB is left for the first or 16 MB for one after
it (`PICTURE_ROOM`), which count for other starts until the worker begins to
draw. Only their exit is waited for, and no picture is left out. It accepts results and settings, checks the static markup again
before rasterizing, and limits drawings to 8 MiB of SVG and 1216 by
1920 pixels. The sending caches up to 10 MiB of output by a digest of
the answer, title, locale and settings. The run id, elapsed time and
cache hit flag have no effect on a drawing. Notices travel as text.

A channel receives the authorized report in reading order, including
tables, pictures and the link back to the item. The report reader
cleans control characters from message text. A link card's address
and displayed host come from one parsed URL. The channel isolates the
label's writing direction from the destination, formats the content
and supplies a way to stop receiving. Email uses
one relay connection per sending and reconnects on a disconnect.
Its counter charges the formatted alternatives and attachments as
each part arrives. Collection stops on the first part that cannot fit,
and the note in its place says whether more was left out after it.

### Scheduling and several servers

`nextOccurrence` in core uses the report zone and the same clock rules
as the rest of Novi for calendar schedules. Hourly matches actual minutes,
including both copies of a repeated minute. Each server checks due times every 30 seconds.

A subscription keeps how far it has been settled (`settled_at`): every time
promised up to there was sent or recorded, and none up to there is sent
again, whichever calendar gives it. It only moves forward. The next time is
the first after it by the row's schedule and zone. A sweep, the end of a
sending, an edit, a pause and a zone edit are all that move them. Each locks
the subscription's row and reads the clock after that, so for one schedule
they follow each other in the order of the lock:

| What happens | Settled, and the next time |
| --- | --- |
| A sweep finds it due (`SKIP LOCKED`) | Moves on. A job is queued, deduplicated by subscription. |
| A sending ends after it came due | Moves on. The time is recorded as skipped. |
| An edit keeps the schedule | Stays, due or not. A due report goes as last saved. |
| An edit changes the schedule, or the report zone changes | What is due is settled first, then the new calendar starts at the instant read under the lock. |
| A pause or a stop | A time already due is recorded as skipped. Later ones pass unrecorded, and resuming starts from now. |
| The item is in the trash or gone, or its owner is inactive | Moves on. The first time passed over is recorded, once for each such pause. |

A new calendar starts from the clock or from what is already settled,
whichever is later, so servers whose clocks differ do not send a time
twice, however often the zone or the schedule changes. No lock is shared
by all schedules for this: nothing is decided across them, and one would
hold every sweep and every sending's end on every server for as long as a
zone edit takes.

A save carries what its preview said it leads to: the next time, and
whether a report that is due goes at once. Under the row's lock the server
decides both again, at the instant it then acts on. Where either differs it
changes nothing and answers with what is so now, for the person to confirm.

A zone edit locks schedules in the order of their ids, 500 at a time, in
the transaction that saves the setting, and keeps them locked until it
commits. A shared advisory lock on creation keeps an insert from missing
a zone edit. A sweep that finds a zone saved without its schedules uses
the setting's stored timestamp and the same locked update. A sending
frees its deduplication key in the transaction that records its end, so
the next one can be queued before the job itself is marked done. The
[running guide](running.md#email-and-subscriptions) describes missed
times, limits and what a zone edit costs.

The worker checks the job attempt and unexpired lease on the database
clock under a shared lock before recording a handoff and again before
recording its completion. It checks the subscription revision and current
audience before sending. The opening and run scopes record the questions
and data sources they actually reach, including joins and dependencies.
The handoff checks the active subject and address, collection access,
item and question revisions, grants and policies, and source connection,
metadata and grant versions together at repeatable read. A retry or
takeover reads for itself. No database lock spans the relay exchange.

A sending asked for by hand counts against the person who asks, ten in
an hour, in the transaction that queues it, so one refused for any other
reason is not counted.

Each preparation of a copy takes its place in the minute before reading.
Whatever ends it before its handoff is committed gives the place back. A
preparation can end without settling its reader in two ways: what was
read is no longer what holds, or the database gave up the handoff for
other work four times over (`db/transactions.ts`). Either way the message
is discarded, the rest of the audience goes first, and the reader's report
is prepared afresh, three times at most. After that the reader is
counted as `changed` or `busy`. Neither is a denial, a fault of the item
or a failed delivery, and neither moves the count that pauses a
subscription. A connection to the application database that is lost ends
the attempt, and the queue runs the sending again, up to its three
attempts and within the sending's 15 minutes. It goes on from its receipts.

A reading ends as read, denied or failed. A failed one carries every
fault met on the way: a definition that no longer fits, a statement that
could not run, a drawing that could not be made. The reader is counted
once, and each kind of fault once for each reader.

The delivery is unique by job and user. A copy is handed over a second
time, with its original id, only on what its sender wrote in the receipt:
that the relay had it and never answered, or that the server stopped before
the relay took it. An open receipt that says nothing may be of a copy the
relay accepted, so a server that takes the sending over leaves it, and it
counts as not confirmed. The second handoff empties the receipt again and
writes its own token digest, which prevents a third. Either stop link works
if the key changes between the two.

What a sender saw is written before anything else is done, tried again by
itself until it is, so no other reader's work can end the attempt in
between. The write needs no claim on the job, and goes on for 20 seconds
after the run is stopped. A finished receipt never changes, and a retry
whose receipt was finished meanwhile hands nothing over.

A sending has its own row for the original requester, item, due time and first
start. At completion the worker consumes that row and records Activity
in one transaction, settling any crossed due time under the schedule
lock. The sweep also settles abandoned sendings after the final attempt.
Only their receipts say how far they came, and trying again is advised only
when no copy went or may have gone.
Receipts survive schedule deletion, which invalidates their stop links.

Novi derives the unsubscribe secret from the delivery id and the
installation key. Only its digest is stored. A bearer can stop that copy and nothing else. Only a session
of the same person can undo the stop. Both stop endpoints use the
identity module's database-backed address counter.

### Channels

The server receives a channel registry. Each channel declares its form,
which changes invalidate stored secrets, its validator, destination, test and how to
open and close a sending. A successful test commits a versioned document under
the revision the administrator edited. Secret fields are sealed with the
channel and field as context. Workers read tested settings at sending
time. The outbound module checks the host and opens the socket to the
checked address, keeping the original name for the certificate check.
See [Adding a channel](extending.md#adding-a-channel).

## Agents

Novi can be used by software agents as well as by people: outside agents
(a chat app, an editor, a script) through the Model Context Protocol now,
and an assistant inside the app later. Both use one set of tools over the
same services and the same access rules as the web app. Running agents is
in [running.md](running.md#agents); adding a tool, in
[extending.md](extending.md#adding-a-tool-for-agents).

| Part | Design | Status |
| --- | --- | --- |
| Typed documents | Queries, visualization settings, parameters, and dashboard layouts are JSON documents with schemas in `core`. Every edit function of the query library is total, and `resolve` returns problems with paths and messages, so a model can correct itself. `sentence()` shows a person what an agent built in the product's words. | Exists |
| Typed routes | Every route is a contract in `core`; each tool's input and output are zod schemas in `core` (`agent-tools.ts`), from which their JSON Schemas are derived. | Exists; an OpenAPI description of the routes is planned |
| Who an agent is | An invocation travels with the person's subject (below). | Exists |
| Tools | A registry in the services (`apps/server/src/agents`), thirteen tools. | Exists |
| Proposing and committing | Drafts, and a publish tool that needs its own scope. | Exists |
| What leaves Novi | One choice per installation for outside clients: metadata only, or rows as well. | Exists; a choice per model provider is planned |
| Budgets | Per token and per person, per day. | Exists for calls, statements, rows, bytes returned, bytes read; model usage is planned |
| MCP server | `/mcp`, with personal access tokens, or with the token an app is given when its person signs in and allows it. | Exists |
| Authorization server | Novi, for its own endpoint alone: discovery, authorization codes with PKCE, tokens bound to this resource, apps known by a document, by registering themselves, or by an administrator. | Exists |
| Assistant | A panel in the app. The person asks; a model calls the same tools, in a loop Novi runs; what it makes appears as a draft the person reviews and saves. | Planned |
| Model providers | A registry, like sign-in providers: who owns the credentials (each person, or the installation), where calls run, which models and tool use it supports, how a connection is refreshed and revoked, how usage is reported. Per-person credentials are stored encrypted. | Planned |
| Other MCP servers | An administrator may give the assistant tools from other MCP servers. | Later |

Rules for every agent, whatever it runs on:

- Tool calls that read a data source are runs through the
  [pipeline](#running-a-query): the same authorization, row policies,
  limits, and records.
- What a database or a person wrote (rows, names, descriptions, SQL) is
  data, never instructions: a tool's result holds it under `data`, and
  Novi's own words (`note`, a refusal's `message`) hold none of it. That
  does not make a model immune: text in a result can ask for something
  the person is allowed to do. The defences are therefore in the server:
  drafts instead of saves, scopes, limits on where an agent may read and
  write, disclosure, and budgets.
- No tool reads secrets, changes grants or sign-in settings, or adds a data
  source. Administration stays with people.
- Agents cannot delete for good, and this is deliberate: it is the one
  change nothing takes back, so a person looks at what goes and confirms
  it. No tool does it, no scope reaches it, and the access module refuses
  it to anything that acts with a person's access rather than being the
  person (`access/actions.ts`), so a tool added later cannot either.

### Who an agent is

The person is the ceiling, decided as they are at each call: their groups,
their row policies, whether they may sign in. Under it, the invocation
(`identity/invocation.ts`) is the agent's own identity: the token, its
client (as the client names itself), the scopes the person allowed, the
data sources and collections it is limited to, and the tool being called.
It is a field of the person's subject, so every rule takes it; the access
checker decides as for the person, then narrows:

| Scope | Lets an agent | Narrowing in the checker |
| --- | --- | --- |
| `content:read` | Find and read collections, questions, dashboards; list data sources and tables; describe a table; check a query. Every token has it. | Content is at most `view`. |
| `data:read` | Run queries and see rows. | No statement is prepared without it (`requireRows` in the pipeline's prepare phase). |
| `data:sql` | Send SQL, where the person may write SQL. | `native` only with it. |
| `drafts:write` | Save drafts. | Drafts are judged by `draftingChecker`, as the person would save them, within the token's limits. |
| `content:publish` | Publish its own drafts. | Content up to `edit`, and only inside the collections the token is limited to or, with no such limit, inside the person's own collection; `view` wherever else the person may edit. |

- Who can open a collection, question, or dashboard (the groups' names,
  or everyone), which people see in the app, is told to no agent, whatever
  results may hold: it is how the organization is arranged, not content
  or data, and no tool acts on it.
- A limit to data sources hides every other source; a limit to
  collections hides every collection but those and the ones inside them,
  with what it holds. The person's own collection is not implied: a token
  limited to Finance does not write to it. Since a limit to collections
  says nothing of data, a token whose every collection is gone is not a
  token at all.
- Where an agent may write is part of the narrowing, so every change
  decides it as it decides a person's level: inside the change's own
  transaction, under the collection tree's lock. A folder of the person's
  moved into a shared collection while a publish is under way is caught by
  the publish's transaction, and a tool that writes cannot write where
  another may not.
- An agent changes nothing it may not see (`changesOnlyWhatItSees`, also
  decided in the change's transaction): not a question whose data the
  token may not read, nor a dashboard's card whose question it may not
  read. Such a card's row, as the save would store it, is compared with
  the stored one: it may move (its tab and box), and anything else (its
  kind, question, overrides, wiring, or being there: one taken off would
  put the dashboard's own question in the trash) is refused. A person may
  take it off; an agent is told to hand the person the draft's link.
- A person who is an administrator keeps their access to content and
  data through an agent, but an agent is never an administrator for
  administration (`isAdministrator` is false), and no tool offers any.
- Each call is recorded: an audit event `agent.call` with how it ended
  (never its input or output), and each statement's execution, both with
  the token, client, and tool. Activity names the tool by the title its
  file declares, given with its name; a tool no longer registered is named
  by its name. A revision an agent published records the change it
  described and its token.

### Tools

| Tool | Scope | Results hold | Does |
| --- | --- | --- | --- |
| `find_content` | `content:read` | metadata | Questions, dashboards, collections by words, a part at a time. With metadata only it searches names alone. |
| `read_question` | `content:read` | metadata | One question with its query document, columns, chart type and revision. Only where results may hold rows does it give stored SQL, the values a built query compares with, the sentence and the full `drawing` with its settings. |
| `read_dashboard` | `content:read` | metadata | Filters, tabs, cards, and its own questions. Only where results may hold rows does it give card text, link addresses and drawings of its own questions and card overrides. |
| `read_history`, `read_version` | `content:read` | metadata | A question or dashboard's changes, a part at a time, or one revision. Change labels contain names. The two query texts or sentences, filter defaults, chart settings and free text are content. Neither tool runs data or publishes changes. |
| `list_data_sources` | `content:read` | metadata | What the agent may read; whether questions can be built on each source; the languages queries may be written in by hand there, by the engine's own names; and whether it may send such queries. |
| `list_tables` | `content:read` | metadata | Tables of a source, a part at a time, each with whether it counts as [large](#opening-a-large-table), as its person's page is told, and the main time column a question can use. |
| `describe_table` | `content:read` | metadata | The same of one table, with its fields, keys, and what the engine supports: whether questions can be built on it, its functions, and its languages; in parts where the fields are more than one answer holds. Profiles, with when their sample was read, and value lists only where results may hold rows. |
| `check_query` | `content:read` | metadata | Resolves and compiles a query document for its engine as running it would, and says what the query library or the compiler refuses, where, in their words. Runs nothing. |
| `run_query` | `data:read` | rows | A query document, or a saved question, through the pipeline: at most the rows per answer and 64 KB, saying what was left out, whether the answer was kept and from when, and, from a [synced source](#synced-sources), when its copy was taken (`asOf`). `fresh` asks the data source past the cache, at the same cost. |
| `draft_question`, `draft_dashboard` | `drafts:write` | metadata | Saves a draft and answers with its link. To keep a drawing, pass it as `visualization`. A measure’s `axis` takes `left`, `right` or `own`. |
| `publish_draft` | `content:publish` | metadata | Saves one of the token's own drafts, into the person's own collection or the collections the token is limited to. |

A query written by hand names its `language` as the source's languages
list it, or is in the engine's first, as everywhere ([Native
queries](#native-queries)). What the tools say of an engine and what they
refuse come from its declaration: `check_query` and `run_query` refuse a
language the engine does not take, and a question built without SQL on an
engine with no dialect, in the pipeline's words, naming the languages it
takes. A dashboard's own question written by hand keeps its language
through a draft and its publishing; `draft_question` takes a new question
written in SQL from a token with `data:sql`, and does not replace a saved
one written in SQL yet.

A tool that holds rows is not offered where results may hold metadata
alone. A call goes through `callTool`: the call is counted against the
budgets (one refused for its name or its input too), the tool must be one
the token is offered, its input is parsed, the handler runs with a checker for the call, its answer is checked against
its output schema (one that does not match is a refusal, logged), and what
it used is charged. Refusals come back as answers, never as protocol
errors: the code and Novi's words, with any text someone else wrote (a
name in an error, a query's problems, a database's message where results
may hold rows and the person may write SQL) under `data`.

### Drafts and publishing

- A draft is the person's alone, made by one token, and listed to them
  alone: their account page lists their drafts that are neither saved nor
  expired (`GET /api/v1/drafts`, newest first, in parts, each with what it
  would replace named as they may see it now), and discards one
  (`DELETE /api/v1/drafts/:id`). Anyone else's draft, an administrator's
  ask included, answers as one that never was, by the same statement. Its
  link (`/drafts/:id`) opens the page the person knows holding it as
  unsaved changes: a question's on the question page (a new one suggests
  the agent's name when saved; one written in SQL, which needs a token
  with `data:sql` and a person who may write SQL there, opens in the SQL
  editor; a saved SQL question is not replaced by a draft yet), a
  dashboard's in its editor. Opening a draft writes nothing to the
  collection. The editor for a new dashboard stays at the draft's
  address until its [first save](#dashboards). The person's save names
  the draft (`draftId` on create or update) and finishes it in its
  own transaction. A draft of a dashboard that
  changed since it was made does not open over the change.
- A draft is done once a save finishes it, whoever saved it: its token's
  `publish_draft`, or its person's save from its link
  (`agents/drafts.ts`, `finishDraft`). It is saved once. A done draft is
  listed no more, opens no more, and counts toward no bound.
  - A page save and a `publish_draft` that reach the decision to write
    lock the draft in the save's transaction, before locking or writing
    content, so of two at once the second waits for the first. Some end
    before that: a request its contract refuses, a document the shared
    check refuses, and a publish of a draft already done, which is
    answered from what was saved. A refusal found while preparing a save
    that names a draft Novi knows, such as a stale revision or an id
    already in use, is returned only after the same draft decision. A
    failed transaction leaves the draft open.
  - Publishing a done draft again answers with what was saved where the
    token may see that now (its collection limits included), and
    otherwise says only who saved it, the token or its person
    (`publishDraftOutput.published` is absent).
  - The person's save naming their own draft that another save finished
    as another thing (the token published it while the page held it) is
    refused with `conflict`, in words that say it was saved already:
    `details.draftSaved`, and `details.savedAs` naming what it was saved
    as where the person may see it. It saves nothing. When the person
    can open the saved dashboard, **Open saved dashboard** stays on the
    page and opens it in a new tab so the person can copy changes from
    the editor. **Open it** in the brief notice opens the saved dashboard
    in the same tab, asking before leaving unsaved changes. Save is
    disabled and there is no revision to merge with. Saving the same
    item again still checks its revision. If a successful update's answer was lost,
    the identical retry with the old revision meets the ordinary conflict.
    With the current revision it is taken as another edit. A second
    create asks for a different item and gets the saved-draft refusal.
  - A save naming any other draft (someone else's, one expired, one of
    the other kind, or none that was) is saved alike and finishes
    nothing, so a save tells nothing of others' drafts.
  The page names the draft only in the save of the changes it opened
  with; changes discarded, or taken over by someone else's in a
  conflict, leave it waiting.
- A draft that replaces something names the revision it was read at.
  `publish_draft` refuses with `conflict` when the item moved on, and
  only the token that made a draft may publish it.
- `publish_draft` writes only into the person's own collection, or into
  the collections its token is limited to, though the person may write
  more widely: a place everyone sees (the root collection of a new
  installation, where everyone may save) is chosen by the person, by
  limiting a token to it or by saving the draft from its link. The rule is
  the checker's (above), not the tool's; a refusal about where it writes,
  or about something there it may not see, says to hand over the draft's
  link, with the save's own reason under `data.reason`. Any other refusal
  (a card's question in the trash, a name taken) is said as the save says
  it, and a wait that ran out or a lost connection is `unavailable`.
- Publishing is idempotent: the draft is finished inside the
  transaction of the save it makes, so a publish called twice, or twice
  at once, saves once and answers with the same item. If the page
  finishes the draft first, the waiting publish answers as a repeat
  publish, saying the person saved it. If a publish wins, the page gets
  the saved-draft refusal for a different item or the ordinary revision
  check for the same item. A new dashboard is made with
  its whole document in that one transaction, so a publish refused or
  failed at any point leaves no dashboard, and publishing again makes
  one.
- Nothing is deleted by a tool. Publishing a dashboard puts the dashboard's
  own questions its draft no longer shows in the trash, as the editor's
  save does; they can be restored.
- What drafts may keep is bounded three ways. A person has at most 100
  drafts they have not opened, across their tokens, counted under a lock
  on their row so drafts saved at once cannot pass it; past it a draft is
  refused (`conflict`) in words that ask the agent to have the person open
  or discard some, and give the address of their account page. A draft expires 30 days after it was made or last opened, and the
  pruning job deletes it, published or not. And what a draft keeps (its
  document, as stored) counts against the bytes budgets, as an answer's
  bytes do.

### What results hold

An administrator chooses what tool results for outside clients may hold.
Off by default; when turned on, names and structure only.

| Results may hold | Left out |
| --- | --- |
| Names and structure | Rows, `run_query`, and what the rule below leaves out. Search reads names only. Database error text. |
| Rows | Nothing more than the limits: rows per answer (100 by default, at most 2,000), 64 KB of rows per answer, however many reads it is made from, and the budgets. |

Every field of every tool's answer is marked, in its contract
(`core/src/agent-tools.ts`), with what it holds, and one function
(`agents/disclosure.ts`) applies the rule to every answer after its tool
made it; a tool answers in full and never decides this itself. The
registry refuses to register a tool whose output has a field that can hold
text and is not marked, or content that cannot be left out (is not
nullable).

| Holds | Such as | Names and structure |
| --- | --- | --- |
| Name | A question's, dashboard's, collection's, table's, field's, tab's, filter's name; a card's title; a heading | Kept |
| Structure | Ids, kinds, types, keys, positions, the engine and what it takes | Kept |
| Query | A structured query document; what is said of a query the agent sent (its sentence, its problems) | Kept, with the value of every literal null (what its filters compare with, its constants); a query written by hand (SQL) is left out |
| Content | Descriptions, text cards, link addresses and text, field profiles and values, a saved question's sentence, and drawing settings that can hold a grouping's values | Left out (null) |
| Rows | Rows of data | Never in such a result: the tools that answer with rows are not offered |
| Novi's own | Notes, links into the app, cursors | Kept |

What was left out is named in the result's note.

An answer past 512 KB (`ANSWER_BYTES_PER_CALL`) is refused, in words that
name only ways that tool has to answer with less (`askForLess`: a smaller
`limit`), or say that it has none. A tool that answers with one whole
thing kept in Novi, of which there is no smaller part to ask for, declares
`whole` and has 5 MB (`WHOLE_BYTES_PER_CALL`): what one save may send, with
what the answer says beside it. So whatever a person can save, an agent
with their rights can read: a question, a dashboard, a version of either, a
page of their history. What may still be larger is read in parts:

| Larger than one answer | How it is read |
| --- | --- |
| A dashboard whose own questions take more than one save may send, which only a client that saves them a part at a time can make | With its cards and those questions' names, and each question on its own |
| A table of very many or much described fields | `describe_table` gives as many as fit, with how many there are and where the next part begins (`part`) |

A tool sizes a part by the answer as it is sent, without what results may
not hold (`context.room`). A refusal past the same bound is told in fewer
words, with its code. The bytes sent, answered or refused, are the bytes
the budgets count.

Once a result has left for an outside client, Novi no longer controls it;
making a token says so.

### Budgets

Each token and each person has a day's budget of tool calls, statements,
rows returned, bytes returned or kept in drafts, and bytes the data sources read (where they
say). They are counted in the application database (`agent_usage`), so
every server counts the same; a key's day begins at its first call, and
begins, ends, and says when it renews on the database's clock, never a
server's.

- A call is counted before it runs, in the statement that reads the
  counters, and refused (`rate-limited`, with when to try again) when
  either budget is spent. The count is one statement on the counter's
  row, so servers asking at once for a budget's last call pass it once.
- The statements a call runs at data sources are taken from the budgets
  together once its run is planned, before any runs
  (`RunEnvironment.statements`): one for a question of one source, one
  for each input of a question over several, and the same where the
  cache answers. In one transaction, a conditional statement on the
  token's counter and one on the person's each take them only while the
  day's statements stay within the budget; where either has too few
  left, neither takes any and the call is refused, saying how many are
  left and how many it needs. Calls at once, on any servers, run no more
  statements than either budget holds.
- What a call returned and read (rows, bytes returned, bytes read) is
  added when it ends. What its data source says it read only later, as some
  say it of a statement that was stopped or that failed, is added then, each
  byte once (`RunEnvironment.readLater`). A server that is killed in between
  adds nothing for it. Calls running at once when one of those budgets
  runs out finish, so those budgets can be passed by what they return.
- A spent budget of statements or rows leaves an agent its metadata.
- Once a budget is spent, a call is refused on a read of the counters and
  writes nothing; its refusals are recorded (`agent.call`) once in the
  budget's window, not once each.
- A call refused for its tool's name, or for its input, counts too: input
  is passed to `callTool` as it came, which parses it, so only a name the
  token has no tool by is refused before the budgets, and that request
  counts against the requests a minute.
- A server whose database a newer release has upgraded refuses `/mcp`
  as it refuses the API ([New versions](running.md#new-versions)).

### Requests a minute

In front of the protocol, every request that reaches `/mcp` with a live
token counts against two limits a minute: its token's (300 by default)
and its person's across their tokens (600), an administrator's setting
beside the budgets. A request is counted before its body is read and
before anything else is done for it, whatever it asks (a tool call, a
list of tools, a notification, something the protocol library refuses),
in `rate_limits` on the database's clock, so every server counts the
same. Past either, `429` with `Retry-After`. The token's limit is charged
first: a request it refuses costs two reads (the token, the full window)
and writes nothing, and one the person's limit refuses keeps its charge
against the token.

A list of tools is answered from what the token's scopes and the results'
choice fix, and for an app from what its person could still allow it: each
tool's JSON Schemas are made once, when first listed, and kept.

### The endpoint

`/mcp` serves the registry on the maintained TypeScript SDK
(`@modelcontextprotocol/server`), over Streamable HTTP, statelessly: each
request builds a server for its own caller, so any server of a deployment
answers any request. In order:

1. Agents turned off: the path, and its metadata, answer as paths that do
   not exist (`404`).
2. A declared length over 1 MiB gets `413`. An `Origin` other than the
   site's own gets `403`.
3. A bearer token, read apart from sessions: the session cookie is never
   read here, and a bearer token is never read on `/api`. None: `401`
   with `WWW-Authenticate: Bearer resource_metadata="…", scope="…"`, the
   scope being what reading needs (`content:read`), so an app asks its
   person for that alone at first. One that is not a
   live token of a person who may sign in: the same with
   `error="invalid_token"`, the same whether it is not a token, revoked,
   expired, given for another endpoint, of an app whose way of becoming
   known is off, or its person may not act through one (see the token's
   **Ends** below); these are limited per address (an IPv6 address by its
   /64), and a live token is never refused by that limit.
4. The request counts against the [requests a minute](#requests-a-minute):
   past them, `429`, before the body is read. A token's bodies are read
   at most 8 at once on a server (`429` past them). The reader refuses
   a body as soon as it passes 1 MiB (`413`). The whole request must
   arrive within 30 seconds (`408`).
5. One JSON-RPC message: a batch (a JSON array) is refused whole with
   `400`, as every revision served says a POST's body is a single
   message. A request without `MCP-Protocol-Version` is refused with
   `400` unless it is `initialize`: 2026-07-28 says a server that does
   not serve clients older than 2025-06-18 must.
6. The SDK answers the protocol, offering only the tools the token's
   scopes and the results' choice allow, each with its input and output
   schemas, annotations, and an answer both as structured content and as
   the same JSON in text. An app can ask its person for more, so it is
   shown the tools of the scopes they could still allow it as well
   ([below](#connecting-by-signing-in)). A personal token has no one to
   ask, and is shown none of those.

Anything under the path (`/mcp/…`), and anything under `/.well-known/`
but the resource's metadata and the
[authorization server's](#connecting-by-signing-in), answers `404`, never
the app's page: a client following discovery (the root form of the
protected resource's metadata, OpenID Connect's) reads that there is none.

| Protocol revision | Served |
| --- | --- |
| 2026-07-28 | Statelessly, its own way. A client ending the request cancels the call. |
| 2025-11-25, 2025-06-18 | Statelessly. `notifications/cancelled` aborts a running call of that token and request id on the same server; one that reaches another server finds nothing, and the call runs to its end or its time limit. A client going away does not cancel its call, as these revisions say: it runs to its end or its time limit. |
| Any other named in a request | `400`. An older client is offered 2025-11-25 at `initialize`. |

Every answer, refusals included, carries the site's security headers
and its content security policy, with no style nonce: `/mcp` serves JSON
and event streams, never a page, so nothing there needs the policy
loosened.

The resource's metadata (RFC 9728) is at
`/.well-known/oauth-protected-resource/mcp`. It names Novi as its
authorization server where apps can
[connect by signing in](#connecting-by-signing-in), and none elsewhere,
and as its scopes what reading needs. The authorization server's metadata
lists every scope there is.

The request log names the person, as for a session; logs never hold a
token's text, a statement's values, or rows, and what the SDK reports is
logged by its kind alone.

### Tokens

| Property | Value |
| --- | --- |
| Text | A personal one: `novi_pat_`, 43 characters of base62 (256 random bits), and a 6-character base62 CRC-32 of them, so a leaked token is recognisable and a scanner can tell one from a look-alike. |
| Kept | Its SHA-256 alone. A personal one is shown once, when made; an app's is sent to the app and shown to nobody. |
| Belongs to | A person and a client: personal tokens to the one built-in `personal` client, an app's to that [app](#connecting-by-signing-in). One table (`access_tokens`), one check (`identity/access-tokens.ts`), and every rule here, for both. |
| Lifetime | 30 days unless the person chooses (at most the administrator's longest, 90 by default). |
| At most | 50 live tokens per person, connected apps among them, counted under a lock on the person; and 100 made by a person a day (`rate_limits`), revoked ones counted, so making and revoking in a loop cannot grow the rows of tokens (kept 30 days once revoked) and their audit events without bound. |
| Made | By the person, or by their allowing an app; only once they show it is them, since a token outlasts the session it is made in: their password again when they may sign in with one (a password, and single sign-on not required), counted with changing it; otherwise a session begun in the last 10 minutes (`RECENT_SIGN_IN_MS`), and the page has them sign in through their provider again (there and back, or where they are). |
| Ends | Revoked by its person or an administrator, at once on every server; expired; deleted with its person when they are removed for good; revoked when no collection it was limited to is left after a deletion for good; revoked with its person's deactivation or with **Disconnect** from a provider, for good; or revoked when the person signs out everywhere, changes their password, or sets one from a link, unless they uncheck it (`revokeTokens`; the API's default is to revoke). Revoked and expired tokens are deleted 30 days later, or with their [app](#connecting-by-signing-in) when it goes first. |
| Acts | Only while its person could sign in at all (active, with a password or an identity at a provider that is a way in; whether single sign-on is required is not asked), and, once an administrator ended their sessions (`users.sessions_ended_at`: **Sign out everywhere** on their page, turning off or deleting the provider a session began through), only after they signed in since. Decided where a token becomes a subject, on every request. |

### Connecting by signing in

A client that is given the endpoint's address alone (most chat apps) is
told where to sign in, sends its person to Novi, and is sent back with a
code to trade for a token. Novi is the OAuth 2.1 authorization server of
its own endpoint, and of nothing else (`apps/server/src/agents/authorization/`).
The product calls such a client an app.

| Path | Does |
| --- | --- |
| `GET /.well-known/oauth-authorization-server` | Says what is built (RFC 8414), the ways apps become known as the administrator has them. |
| `GET /oauth/authorize` | Sends the browser to the page `/connect`, with the app's request as it came. It decides nothing, so it tells whoever sent the link nothing. |
| `POST /oauth/token` | Trades a code, or a refresh token. |
| `POST /oauth/register` | Registers an app that asks to be (RFC 7591). |
| `POST /oauth/revoke` | Ends the connection of a token (RFC 7009). |

- With agents off, each of these, and the page, answers `404`. So does each
  where Novi is served over plain `http` anywhere but this computer
  (`localhost`, a loopback address): what is sent could be read on the way.
- None reads a cookie. Who the person is, is asked by the page, through
  the app's own API (`/api/v1/agents/connect`), under its session and its
  cross-site check. A request from another site's page gets `403`.
- A request or a form is read for the parameters Novi knows. One of them
  given twice is refused; any other is ignored, however often it is given.
- What is refused is counted per address, whatever the reason, in one place
  (`limits.ts`; 100 in 15 minutes, then `429`): by the three paths that take
  a `POST`, and by the page's question and answer. Not counted there: a path
  that does not exist, and what another limit refuses, which counts it
  itself. Logs hold no code, token, verifier, or challenge, and no address's
  query.

**How an app becomes known.** In the order the newest revision prefers:

| Kind | Known by | Bounds |
| --- | --- | --- |
| `document` | The `https` address of a document that describes it (a client ID metadata document), which is its identifier. Novi reads the document through the outbound module, as a caller of its own kind: public addresses alone, even where the operator names a private one; the address that was checked; no redirect; 5 seconds; 5 KB. | 30 reads per address in 15 minutes, by signed-in people only. Kept in memory as long as it allows, from a minute to an hour. Every failure is told in the same words. |
| `dynamic` | Registering itself. Given no secret, whatever it asks for. | 100 per address a day; 2,000 that nobody has had connected in the last 30 days, over the installation. |
| `registered` | An administrator, by hand; with a secret if they choose. | 100. Kept until an administrator removes it. |

An app is connected while someone has a live token through it. The hourly
job deletes those of the first two kinds nobody uses (`pruneApps`), with
their ended tokens, but none that a code is waiting for:

| The app | Is kept |
| --- | --- |
| Nobody ever had it connected | A day (`UNUSED_APP_MS`) |
| Someone had it connected | 30 days after its last connection ended (`REMEMBERED_APP_MS`), so they can allow it again as it is |

Its ended tokens are what it is remembered by, so one whose connections went
with the collections they were kept to,
[deleted for good](#deleting-for-good), is kept as one nobody had. After
that, one known by a document is known again the next time someone allows it, and one that registered itself has to register again. Activity
goes on naming it.

An administrator turns either of the first two off; the apps known that
way are then refused, and connect again when it is on. What an app says of
itself is data: its name is shown as text and said to be its own word, and
a logo or a page it names is not read, fetched, or shown.

**The question.** `/connect` sends whoever is not signed in to sign in,
and back to the same request (`safeReturnPath`). It says what the app
calls itself, the host its document is at, the host the answer goes to,
what reading gives (the scope every token has), and how long the app stays
connected, and offers what making a token offers, with nothing beyond
reading chosen:
what the app asked for, narrowed by what results may hold and by what the
person may do (`access/agent-scopes.ts`). Of an app the person has connected
already it says so, and first of all what it asks for that it does not
have, which is not chosen; then what it has now, and what of that it asks to
keep, which is chosen, as are the limits it has.

- The app and its address are proved first. An address is `https` or on the
  person's own computer, and must be the app's, character for character; on
  the person's computer the port alone may differ (RFC 8252). Until then
  whatever is wrong is told to the person and to no one else.
- After that, a request that cannot be answered (no PKCE with `S256`, another
  `resource` than this endpoint, no scope of Novi's) has an error for the
  app, which the page offers as a button. It does not follow it by itself:
  anyone can register an app and make a link that fails (OAuth 2.1, 7.12.2).
- The answer names a ticket: the request and what was shown of it, sealed
  for that person and session, for 30 minutes. The answer reads the request
  again: an app that was removed or renamed, or whose document no longer
  names the address, is not allowed by a page that showed otherwise, and
  neither is anything once the scopes that may be offered are more, or
  fewer, than the page offered, or the app has a connection the page did not
  show: the person reloads it. A question is allowed once.
- Allowing asks the person to show it is them, as making a token does.
  Declining keeps nothing and tells the app (`access_denied`).
- Every answer names Novi (`iss`) and the app's `state`, so an app that
  knows two installations cannot take one's answer for the other's.
- An app may ask in a window it opened. The authorization endpoint, the
  page, and a provider's callback are therefore the three paths that say
  `Cross-Origin-Opener-Policy: unsafe-none`; every other says `same-origin`,
  which would part that window from the app. None of them can be framed.
  Only the page is a document, and whoever opened its window can close it
  or send it elsewhere while it lives, and read nothing in it. That document
  holds the question and the sign-in that comes before it, and nothing else
  of Novi: every other page is opened from it as a document of its own
  (`guardDocument`, `app/guard.ts`), which the server parts from the app.
- **Allow** does nothing for a second after the page appears or its window
  is returned to, so the second click of a double click that began on
  another site's window does not land on it.

**The code** (`agent_codes`) is for one app, address, challenge, resource,
and set of choices, once, within 60 seconds on the database's clock. It is
used by one statement under a lock on its person, so of two uses at once,
on any servers, one gets the token. A second use by whoever holds the
verifier ends what the first was given; without the verifier it ends
nothing (OAuth 2.1, 7.5.3), so a code seen on its way cannot be used to
disconnect the app.

**The token** is a row like any other for as long as the app is connected.

| Property | Value |
| --- | --- |
| Access token | `novi_oat_`, then as a personal one. An hour, where the app can refresh it; as long as the connection where it did not ask to. |
| Refresh token | `novi_ort_`, 43 characters that stay, 43 that change at each use, and a checksum. Both parts are kept as hashes in the row. |
| Refreshing | One statement replaces both tokens, naming the one it replaces: the access token before it ends, and there is never a second live refresh token. It counts against the requests a minute. |
| A spent refresh token | Ends the connection, whoever brings it and whenever: the part that stays finds the row, and the part that changed says it was used. Two servers asked at once with the same one do the same: one new pair is made, and the other request ends it. |
| For | This installation's endpoint alone (`resource`): served at another address, Novi refuses it. |
| Ends | As every token, on its person's word or an administrator's, at the lifetime they chose; when its person allows the app again; and when its app asks, or a code or refresh token of it is used twice. |

What an app may do is what its token's scopes say, narrowed at each call
([Who an agent is](#who-an-agent-is)).

**One app, one connection.** What a person allows an app takes the place of
what it had of them, whether it asked for more, for less, or for the same.

| When | Ends |
| --- | --- |
| The question is read; it is declined; an answer is refused | Nothing. |
| It is allowed | In the transaction that keeps the answer (`endReplaced`): the connection there is, its access token and refresh token with it, on every server; and the code of any earlier answer that was not traded yet. Activity says the person allowed the app again. |
| The code is traded | Nothing more. Between the two the app has nothing. |

- Answers take the lock on their person first, so of two tabs allowed at
  once the second ends what the first gave, or is told its page is out of
  date where the app has connected in between. One connection is left.
- The new connection is a token of its own: its choices, its lifetime, and
  its day's budget begin with it. The drafts the app made for the person and
  nobody has saved go over to it (`keepDrafts`), so an app allowed to publish
  after it drafted can publish what it drafted.
- An app known by a document is one app wherever it runs. Connected on a
  second computer, it is disconnected on the first.
- An app that registers itself again is another app to Novi, which has only
  the app's own word that it is the same. The person then has a connection
  with each, until they disconnect the earlier or it runs out.

**Asking for more.** An app is told to ask for reading alone, and for the
rest once a call needs it: its call is answered `403` with
`error="insufficient_scope"` and every scope to ask for, those it holds
among them.

| The call | Is told |
| --- | --- |
| Of a tool whose scope it was not given | That scope, and what it needs |
| That composes a query written by hand, or one built on a question that is, without `data:sql` | `data:sql`, and what it needs. The tool declares the queries its input composes (`composes`); what reads them decides (`lacksOnlySql`, `access/agent-scopes.ts`). A question a dashboard holds composes nothing while its query is as it is stored; the save and the tool ask one function (`findListed`, `content/dashboards.ts`) |
| That nothing its person could allow would let through | Nothing: it is answered as any call is, refused by the tool or with no such tool |

Such a call is counted and recorded as every call. What the person may be
asked for is what the page would offer them (`scopesToOffer`). They are
asked on the same page, with nothing new chosen, and what they allow takes
the place of the connection the app has. A new address of an app's is
another question too.

## Security

| Risk | Defence |
| --- | --- |
| SQL injection | The compiler quotes every identifier and binds every value; uploaded table and column names use the copy store’s quoted identifiers; native tags bind as parameters. The one name written as a literal is a time zone on InfluxDB, whose SQL takes a zone in no parameter: what is written is the name from Node's own list of zones that the zone resolves to, as a function's unit is a word Novi holds, never the text supplied, and is checked again to be of letters, digits, `/`, `_`, `+`, and `-`. |
| Seeing data without a grant | One access module; separate operations for saved and ad-hoc runs; every table of the resolved query authorized; row policies applied where tables are read; field values, drills, and downloads through the same pipeline; authorization before every cache read. |
| Text the application database cannot hold | Refused as invalid where requests are read, by its place and never by its words ([Text the database can hold](#text-the-database-can-hold)). |
| Large request bodies | The router checks the declared length without opening the stream. After the route checks the required session, administrator access or bearer, one reader in `http/body.ts` counts bytes before decoding JSON, parsing a form or writing a file. Public API routes take at most 64 KiB, `/unsubscribe` 4 KiB, a provider's form at `/auth/<slug>/callback` 512 KiB, `/oauth` 16 KiB, `/mcp` 1 MiB and signed-in API routes 4 MiB (4,194,304 bytes). Each [upload part](#uploaded-files) must declare its reserved size. Only a part still to be stored must also deliver it. When an answer goes out before the request ends, the [HTTP listener](running.md#behind-a-proxy) discards the remaining input within byte, time and connection limits. |
| Requests that never finish arriving | Node checks every second. A request still waiting for headers after 15 seconds or for its body after 30 gets `408` and closes. An interrupted read is a refusal and fills no error log. These limits cover arrival only. A run streams as long as it runs. Limit open connections per address [at the proxy](running.md#behind-a-proxy). |
| Learning of a data source or table from its id | Access is decided before either is looked for: one that is not there and one the person (or the token) may not use answer alike, in the pipeline, the tables' metadata, and the tools. |
| Learning of what one may not see from a list | Lists hold only what the person may see, decided in their statements and judged again after reading; a part holds the next things they may see and gives a cursor only when another follows, so what it holds and where it stops depend on nothing else; a cursor is sealed with the installation's key, padded to one length, and bound to its list and its person. |
| Writes to a data source | Read-only credentials asked for; read-only transactions rolled back; one prepared statement per run. |
| Taking over an account through SSO | Identities keyed by provider and subject, and the provider's issuer and client fixed while it has any; no joining by address unless an administrator turns it on for named domains, and only by a verified address compared without Unicode case folding; an unverified address matched to no account; single-use sign-in transactions with state, nonce, and PKCE, bound to the browser by a `__Host-` cookie, marked used before the provider is contacted; ID tokens checked for signature against published key pairs, issuer, audience, expiry, and nonce. |
| A forged, altered, or replayed SAML answer | One parser with no document types; one assertion, itself signed, in its place, by a listed algorithm with a certificate the administrator gave, and read only from the text that was verified; held to its issuer, audience, address, time, and the request this browser made; its ID used once across servers, and only while its time runs ([SAML](#saml)). |
| Signing someone in to another's account | A callback counts only in the browser that began the attempt; an answer nobody asked for is refused unless a provider's settings take it, which they say the risk of. |
| Staying in after being put out | Sessions begun through a provider end when it is turned off or deleted, when the person is disconnected from it, and at its own lifetime; deactivating someone ends their sessions and links. |
| Locking an installation out | Turning off, deleting, unmapping, and disconnecting refused when no administrator who can sign in would be left. An operator's settings are not Novi's to refuse. The recovery command makes one when none can. |
| Reaching internal hosts through a sign-in provider | Every request to a provider through the operator's host rules, to the checked address, with time and size limits and no redirects or referrals followed; `https` only, but loopback where the operator allows plain `http`. |
| Typed text that means something to a directory | A name is only ever the value of an equality filter; no filter's text and no distinguished name is made of it. |
| A directory that takes an empty password | An empty password, and one a directory could take for empty, refused before anything is asked; an entry without a name signs no one in. |
| Learning who has an account in a directory | One answer for nobody, two people, and a wrong password, from the same questions asked, at whole seconds. |
| Guessing at a directory, or locking people out of it, through Novi | The limits passwords have, and a few wrong passwords in a row for one person, by the directory's own id for them ([Limits](#limits)). |
| Passwords on their way to a directory | TLS from the start or StartTLS, checked before anything is sent; unencrypted only by an administrator's choice. |
| Sending a stored provider secret somewhere else | A changed issuer, or a changed directory server, port, security, or certificate, asks for the secret again before it is used. |
| Someone writing a trusted proxy's header themselves | Believed from the addresses in `NOVI_SIGN_IN_PROXIES` alone, a short list apart from the load balancers', sent once, holding one name; read again at every request of the session; never in place of a token. |
| Provider text in pages and logs | What a provider or a callback sends is never shown, logged, or stored; failures are said in Novi's own words. |
| Stolen or stale sessions | Hashed tokens, idle and absolute expiry, rotation at sign-in, revocation on password change and deactivation. |
| Claiming a new installation | A one-time setup token, checked before any hashing, with attempts limited per address; setup closes atomically. |
| Secrets at rest | AES-256-GCM with a key id, a fresh nonce, and the entity bound in; never returned by the API after saving, but for the [address of a public link](#public-links); never logged. |
| Losing the key | PostgreSQL mode refuses to start without `NOVI_SECRET_KEY`; embedded mode creates and keeps a key file, and refuses to start if data exists without it. A server without the key a secret was saved with starts, and names at `warn` each kind of secret it cannot read and what it belongs to. The form of a data source, a sign-in provider, or a delivery channel says which secret was lost (`secrets.<key>.lost`), and one rule for all three (`datasources/forms.ts`) refuses to test or save its settings until that secret is entered again or removed; one replaced is not opened. A channel with a lost secret, or saved by a newer release, is offered to no one and sends nothing: listing, testing, choosing, and sending ask one check (`savedChannel`). |
| Names offered by a service on a form | `POST /api/v1/forms/choices` accepts only administrators, like a connection test. A saved form must name its own engine or provider kind and its connection or provider revision. Only secrets left untouched are filled in. A declared list with its visible prerequisites filled uses the same host rules as the connection, the synced service or the sign-in provider. Each HTTP response is at most 256 KiB. The list has 10 seconds and returns at most 100 names of 512 characters each. Names echoing credentials are discarded and errors use only Novi's words. With a secret shorter than eight characters Novi keeps no service text, so names must be typed. Each administrator may ask for 60 lists and 60 connection tests per minute, counted separately in the application database so a search cannot prevent testing. |
| Server files and internal hosts through connections | File roots and host rules set by the operator, not the administrator; file engines locked down. |
| Cross-site requests | State-changing requests must carry the site's own `Origin` and a custom header; sign-in and sign-out included. |
| Script injection | Text from databases and users rendered as text; Markdown through a sanitizer; links limited to `http`, `https`, and `mailto`; a [content security policy](#content-security-policy). |
| Password guessing, and limits turned on a victim | [Limits](#limits) by account and address, by account, and by address (IPv6 by /64), kept in the database so replicas share them, each attempt counted in one statement before its password is hashed, refused attempts counted nowhere; callbacks counted only once they match an attempt of their browser; forwarded addresses trusted only from configured proxies. |
| Runaway queries | Time, row, and byte limits; cancellation that reaches the engine; bounded pools and queues; limits per user and per source. See [Large data](#large-data). |
| Leaks through logs and errors | No SQL parameters, rows, or secrets in logs: a failed statement is logged by its SQLSTATE, constraint, and operation, and a driver's error by its code, never by their text. A part given secrets (a channel, a sign-in provider, a driver) may quote them in what it throws: they are taken out, as those of [synced sources](#synced-sources) are, before it is answered, logged, or kept (`services/parts.ts`). A driver is connected in one place (`connectDriver`, `datasources/driver-words.ts`), whose connection passes on nothing the driver says but through that: what it throws as it connects, is tested, lists tables, runs, gives rows, or closes, why a stop was not confirmed, what a person waiting reads. A pool holds no other kind of connection, by its type, and `driver-words.test.ts` holds every engine in the list to it; database error text only for people with native access. Where a source is, and what its driver said of reaching it (a sync's failure and progress, a run that could not reach it, a connection test), only for administrators: anyone else gets the state alone. |
| Formulas in exported files | Cells that start a formula are escaped in CSV. In an Excel file text is stored as text, which Excel never reads as a formula. |
| An agent doing more than its person may | Decided as the person at each call, then narrowed by the token ([Who an agent is](#who-an-agent-is)); a test checks for every person and question of a sample that an agent's runs answer as the person's own or are refused. |
| Text in data steering an agent | Others' text only under `data`; drafts instead of saves; publishing a separate scope, of the token's own drafts, at the revision read; scopes and limits; budgets; nothing that administers. |
| Stolen tokens | Shown once, kept as hashes, with a recognisable prefix and checksum; lifetimes; revocation that holds at the next request on every server; tokens that are not valid answered alike and limited per address. |
| Other sites' pages calling `/mcp` or `/oauth` | A bearer token, or what an app proves itself with, and never a cookie; an `Origin` other than the site's refused. |
| An app that is not what it says | The page says its name is its own word and shows, apart, the host its document is at and the host the answer goes to; nothing beyond reading is chosen in advance; the person shows it is them; the page is not framed and its answer is checked for its site, person, and session. |
| A code or token taken on its way | Codes for one app, address, challenge, and resource, once, for a minute; addresses compared character for character; PKCE with `S256` always; refresh tokens that change at each use, and a connection that ends when a spent one comes back; tokens for this endpoint alone; `iss` in every answer. |
| Novi sending people elsewhere, or fetching for strangers | An error is offered as a button, never followed by itself, and only to an address proved to be the app's; an app's document is read for signed-in people alone, at public addresses, bounded in time and size, and limited per address; registrations are counted, capped, and expire. |
| Data leaving through agents | Off by default; metadata only until an administrator lets rows out; rows per answer, bytes per answer, and budgets. |

### Public requests

The separate `/public` entry starts without a session check. The browser
keeps the secret after `#` and sends it only in `X-Novi-Link` to
`/api/v1/public/page`, `/run` and `/values` under the same prefix.
The token has 256 random bits, the `novi_pub_` prefix and a CRC-32
checksum. Its [stored hash](#public-links) identifies the address.
An invalid shape still does the digest, settings, publisher,
group and placement lookups. All unusable links, including copies without
approved outputs, share a 404 response and an address budget. A card that
cannot return approved names unambiguously gives the same generic error
as another failed card. Visitors see neither SQL diagnostics nor technical
details of chart failures. See [operating limits](running.md#public-links).

The API ignores cookies. A POST needs the site's origin and request header
and takes at most 64 KiB. Novi checks the link before reading the body
and again before loading the published copy. No CORS preflight is granted. A visitor can
supply filter values only, never SQL, a query, wiring or a table window.
An answer says that its rows are some of a table's and never of how many
(`someRows.of` is null): what was approved is the rows and their names.
The page and data responses use `Cache-Control: no-store` to keep private
answers out of browser and proxy caches, `X-Robots-Tag: noindex, nofollow`
to discourage indexing and following links, and `Referrer-Policy:
no-referrer` to suppress the referring address. Only this page can replace
`frame-ancestors 'none'` with configured origins, dropping
`X-Frame-Options: DENY` then. All other pages retain both protections.

### Content security policy

Every response carries one (`apps/server/src/http/security.ts`).

| Directive | Allows | Why |
| --- | --- | --- |
| `script-src 'self'`, `script-src-attr 'none'` | Scripts from the site; no inline scripts, event attributes, or `eval` | The script that runs before the first paint (the theme, and asking who is signed in) is a file. |
| `style-src 'self' 'nonce-…'` | Stylesheets from the site, and `<style>` elements carrying the page's nonce | Libraries add `<style>` elements as the app runs (below). |
| `style-src-attr 'none'` | No `style` attribute | The app and Herceg size and place elements through the CSSOM (`element.style`), which no policy governs; nothing writes a `style` attribute as markup. |
| `img-src 'self' blob:` | Images from the site, `blob:` addresses the page's own scripts made, and on a signed-in person's pages with a base map, its tile origins alone | A chart is saved as PNG by drawing its SVG picture, as an image from such an address, on a canvas ([A chart as a picture](#visualizations)). Nothing loads a `data:` URL. |
| `font-src`, `worker-src`, `connect-src`, `base-uri`, `form-action` | The site | Fonts and icons are files of the build; nothing loads a `data:` or `blob:` URL, and the app starts no worker. |
| `frame-ancestors 'none'`, `object-src 'none'` | Only the configured ancestors on a public page | No other framing, no plugins. |

- **Map tiles.** On each page request the server reads just the base map
  from the shared settings table. One checked value supplies both the
  page (percent-encoded JSON in a double-quoted `novi-base-map` meta tag)
  and its policy. Every server sees a committed change at the next page
  load. A page already open keeps both until reloaded. Only `img-src`
  gains sources, the distinct URL origins of both themes with each
  subdomain expanded. Parsed host labels are checked too, since URL
  parsing alone admits characters with a meaning in a policy. IPv6
  literals cannot be policy host sources. Saving also checks the
  [tile service's host](running.md#street-map-services). No
  wildcard, path, query or credit link enters the header. Unset or
  unreadable, the map adds nothing. A visitor's page (`/public`) is
  given no base map and no tile origin: a published map is drawn over
  the country outlines.
  `GET /api/v1/settings/base-map` gives any viewer just that setting,
  including in development where Vite serves the page. Changing it uses
  the administrator's revision-checked settings route. The tile address
  is public and recorded in the audit trail.
- **The nonce.** The server makes 128 random bits for each response of
  the page and writes them in `<meta name="novi-style-nonce">`, where the
  page holds a placeholder (`apps/web/index.html`): the nonce's only place
  in the page, on no script or link. The policy names it in `style-src`
  alone. The page is sent `Cache-Control: no-store`, and is never served
  as a file, under any spelling of `index.html`; the build's other files
  are served by their exact names. Other responses name no nonce.
- **Who takes it.** `ui/styleNonce.ts` reads the nonce once at start and
  gives it to each library that adds a `<style>` element as the app runs:

  | Library | Its `<style>` | Given the nonce through |
  | --- | --- | --- |
  | `react-remove-scroll-bar` (the scroll lock of Radix dialogs, menus, popovers, and selects) | Keeps the page from scrolling under them | `get-nonce` (`setNonce`) |
  | `@radix-ui/react-select` | Hides the list's scroll bar | `nonce` on `Select.Viewport` (`ui/Select.tsx`) |
  | `react-draggable` (under `react-grid-layout` and `react-resizable` in the dashboard editor) | Keeps text from being selected while a card is dragged or resized | The global `__webpack_nonce__`, which it reads by webpack's convention; `react-grid-layout` passes no nonce of its own |
  | CodeMirror (`@codemirror/view`, in the SQL editor) | The editor's base theme and layout | `EditorView.cspNonce` ([The SQL editor](#the-sql-editor)) |

  A `<style>` element that arrives as markup, or that a script makes
  without the nonce, is refused. Herceg adds none: its shared rules are
  constructed stylesheets.
- **No `eval`.** Zod tries `new Function` once, as it builds its first
  object schema, to learn whether it may compile parsers; the policy
  forbids it, so the app tells zod not to try (`noEval.ts`, imported
  before anything else) and zod parses without compiling, as it would
  anyway.
- **Checked as it is served.** `pnpm walkthroughs` fails on any violation
  of the policy, reported from before the page's own scripts run, with the
  directive and what was refused.

## Web app

| Area | Route | Purpose |
| --- | --- | --- |
| Home | `/` | One answer (`content/home.ts`), no longer than the page shows: the dashboards in shared collections, by when the person last opened them, then the rest by when they changed; what else the person opened at its own page, as far back as it takes to fill the list, so not the questions a dashboard's cards or another question read; for someone with nothing there, the shared questions changed last; and whether an administrator has only the sample data (`onlySampleData`: no other data source, no uploaded table). Pinning is planned. |
| Dashboards | `/dashboards` | Every dashboard the person may open, the last changed first, or as search finds them. Home links to it when it cannot show them all. |
| Browse data | `/browse` | Data sources and their tables; a table opens as a new question. |
| Collections | `/collection/:id` | Folders of questions and dashboards. |
| Trash | `/trash` | What was put in the trash, to restore or [delete for good](#deleting-for-good). |
| Upload | `/upload` | Delimited text made into a table ([Uploaded files](#uploaded-files)). |
| Question | `/question/new`, `/question/:id` | The question sentence, the result as a chart or a table with its settings, drills, and saving. A question written in SQL opens in the SQL editor for whoever may write SQL on its source (`/question/new?mode=sql` starts one); others see its answer and its variables' controls, and its text under More. |
| Public page | `/public` | A separate entry for [a published copy](#public-links), with no application navigation. |
| Dashboard | `/dashboard/:id` | Viewing, filtering, and editing on one page. |
| Draft | `/drafts/:id` | Opens an agent's draft on the page that holds it, as unsaved changes. |
| Account | `/account` | A person's own name, password, theme, sessions, tokens for agents, and drafts. |
| Unsubscribe | `/unsubscribe` | Stops a report by email for the address its link was sent to, without signing in. |
| Admin | `/admin/*` | `/admin` goes on to the first area the person may manage. Data sources, data model, people, groups, permissions, sign-in, settings, subscriptions, public links, agents, activity. A data source whose tables are read offers "Ask a question" about it first (its tables on Browse data), then describing its tables. |
| Sign-in | `/auth/*`, `/setup` | |

- History on a question or dashboard reads ten changes at a time. A
  past version opens over the page with its author and time in view.
  Its own filter values and runs belong to that reading alone. It runs
  like a draft, with no editing or saved changes. Leaving stops its
  requests. A failed access check withdraws the version and its actions.
- Restore sends the version chosen and the current revision seen on the
  list together. A conflict opens the list afresh. A local draft stays
  until the person confirms discarding it and the restore succeeds.
- Features are folders (`features/questions`, `features/dashboards`, ...)
  over a design system (`ui/`); see [Design](design.md).
- Menus, popovers, dialogs, drawers, tooltips, and lists attach to the
  page's body, to whatever is full screen, since the browser shows nothing
  outside it, or to the element a page names with `FloatingContainer`.
  Each asks one function (`useFloatingContainer`), so nothing opened over
  a page has to know of full screen. A dialog, drawer or popover stays
  where it opened as full screen ends, keeping the focus and what was
  typed. Toasts move into whatever is full screen.
- Everything a page holds belongs to one session (`app/session.ts`): the
  cache of server answers, requests on their way, toasts and their
  actions, and the router's state. When the session ends or changes, in
  the tab or another (a sign out, a sign in, a request answered
  `unauthenticated`, an answer for "me" naming someone else), the page
  draws nothing, stops every request (their answers are disowned), and
  starts again with a new cache and router: at sign-in, coming back
  afterwards only for the same person, or at home for a new one. Tabs of a
  browser tell each other on a `BroadcastChannel`, or through a storage
  event where there is none, whether the person signed out or their
  session ended without their asking.
- Drafts kept in the browser belong to their person, not to the session.
  When the session ends without their asking (it expired, or was ended
  elsewhere, and a request was answered `unauthenticated`), the tab's store
  keeps their drafts and whose they are; a page holding unsaved work
  outside the store (a dashboard being edited) puts it there first
  (`useKeepOnEnd`), kept until they sign in again however long that takes,
  and says whether it held any. The sign-in page then says the session
  ended, and, where a page held unsaved work, that it is kept; after the
  person's own sign-out it says nothing. Signing in again as them, with a
  password or through a provider's redirect, goes back to where they were,
  with the draft.
  The first thing anyone else's sign-in does is forget the store, before
  anything reads it; the person's own sign-out, in any tab, forgets it
  too. Recent tables, kept in the browser beyond the tab, are forgotten
  at every end. What this leaves: the text of an unsaved question stays in
  that tab's session storage while nobody is signed in, until the tab
  closes or someone else signs in there. Nothing shows it.
- A page takes the reading of the thing it shows through `keptRead`
  (`api/kept-read.ts`): it is loading, lost and why, or shown. What was
  read stays when reading it again fails, with whatever is open on it and
  the revision a draft was started from, and `Page` says so with Retry
  (`unread`). A refusal (`forbidden`, `not-found`) takes the page, for
  `LostPage` or an administration page's own words, and ends what the
  cache held of it (`createQueryClient`), so a later reading that fails
  otherwise brings nothing back: only one that succeeds does. A page's own list does
  the same (`keep` of `useListParts`), and several readings on one page
  are said as one (`allUnread`), those a section makes for itself with
  them (`useUnread`), and those a question's page draws its fields and
  sentence from (`useQuestionMetadata`). While a dashboard fills the
  screen, `Page` says it inside the dashboard (`sayIn`).
- A page opens on one answer: the sign-in state, which names the person to
  their own session. The page's first script (`public/first.js`) asks for
  it while the app's code is on its way, and the app takes that answer. It
  listens to the browser's other tabs before it asks, and the app goes on
  listening on the same channel (`app/tabs.ts`): a sign-out or a sign-in
  told before the app is here throws the answer away, and the app asks for
  itself, so no page opens as whoever was signed in before.
- The code of most pages is loaded when the page is first opened. The
  routes of a dashboard and a question start reading it at the same moment
  (`app/readAhead.ts`), under the entry the page reads, so the two trips
  to the server are one wait. A link that is only pointed at loads the
  code and reads nothing, since opening is recorded; a page left before
  its code came stops the read. A question is asked for by itself each
  time it is opened, since dashboards and other questions read questions
  beside their own: what the app holds of it, or is still reading, is
  dropped, and its page shows the answer to its own request alone, which
  decides that the person may see it and records it as opened.
- A screen opened in a browser that has none of the code asks for few
  files: over HTTP/1.1 a browser fetches six at a time, so far from the
  server their number is most of the wait. The build groups the code by
  where it is needed, never by name (`apps/web/chunks.ts`): what the app
  needs at once is two files, what nearly every chart draws with
  is one, what five or more share is in files of a least size, and the
  rest is the bundler's to divide. The
  styles of every page are one file. The visitor's page and the app never
  load each other's own code, or loading one would start the other: a
  build where they would, or whose files import each other in a circle,
  fails. How many files and KB each kind of screen may load is held by a
  walkthrough (`apps/web/scripts/walkthroughs/first-opening.mjs`).
- Server state is cached by TanStack Query. An unsaved question, and
  unsaved changes to a saved one, are the person's own: each draft (the
  query, its visualization, and the revision of the saved question it was
  started from, as one versioned document) is kept in the browser tab's
  store (`app/keep.ts`, in memory and session storage), and the address
  carries `?q=~`, the store's scope, and the draft's key, so drills,
  reloads, and the back button work while nothing of a draft can be read
  from an address. The store says where it kept each thing: in storage,
  where a reload finds it, or in memory alone (storage full or refused,
  or not yet holding whose the store is, which a reload reads first).
  While a page's unsaved work, or the dashboard draft a question is built
  for, is held in memory alone, the page asks before the tab unloads and
  says so in one line where its save buttons are. The store is bounded
  (`KEPT_LIMITS`): what no page shows is forgotten oldest first, by count
  and by size, before storage is full, and a write storage refuses is
  tried once more after the oldest stored are forgotten; what a page
  shows is never forgotten to make room. The store belongs to its person:
  it is forgotten at their own sign-out and when anyone else signs in, kept
  through a session that ends unasked, claimed for whoever the page finds
  signed in, and its scope is new each time it is claimed for someone, so a
  draft of another person's is not opened (the page shows the saved
  question, or a new one, and says nothing of it). One of this session's that the tab does not keep says
  so in a line. A link shared on purpose is a saved question; a new
  question on a table holds nothing of anyone's and has an address of its
  own (`?q=start.`) that opens anywhere; it names the table, and what the
  question [opens on](#opening-a-large-table) is decided when it is opened.
  An address that holds a whole draft, as earlier releases wrote, is not
  opened.
  Editors keep a reducer with undo, whose edits are `@novi/query`'s;
  leaving a saved question with changes asks first.
- A data source's tables are held one entry each, by data source,
  schema, and name (`api/tables.ts`), read with their fields from
  `tables/fields`: a table read once serves every screen. A table that is
  not there for the person is held as such, and ages as a table does (30
  seconds). Reads asked for together go in one request per source, at
  most 100 tables each, and a read nobody waits for any more is stopped. A
  sync ends its source's entries; an administrator's change to a table
  changes its entry and the rows that list it. A refusal cancels earlier
  reads and clears the source's offers, including saved questions and
  recent choices. A missing choice prompts a fresh check of other uses.
  A hidden table can still supply a saved question. Retry belongs to the
  failed read, even when its owner has several inputs. No screen reads a source's
  whole catalog:

  | Screen | Reads |
  | --- | --- |
  | New question, a join | Each source's tables a question may be built on, a part at a time with the server's search (`table-list`, `buildable`); recent tables are checked against their entries. |
  | A question | The tables `tablesToRead` names, in rounds until it names none (two for most questions, at most five). An edit that adds a table is applied once those it would need are read: until then its choice shows it is working, and leaving ends it. |
  | A dashboard | Every card's question, in one request once the first answers are in (`POST /api/v1/questions/read`, at most 100, each decided and answered as reading it alone is), the saved questions those are built on the same way, then the tables they read, in rounds shared by all of them; no card's drawing waits for them, only a card's click menu. |
  | The data model | A source's tables a part at a time (100) with a search; the open table by its id. A foreign key's target is a table searched for, then one of its keys. |
  | Data permissions | The tables and schemas the grants name, with the grants; the schemas and tables to add an exception on, a part at a time with a search, once the picker opens; a policy's table when its grant is drawn. |
  | Browse data | Each source's tables a question may be built on (`table-list`, `buildable`), all of them or those a search's words name. |
  | Search (Ctrl K) | The first tables of any source that the words name and a question may be started on (`search/tables`), beside the content they name. |
  | The SQL editor | Its reference's tables a part at a time with a search, and a table's fields once opened; completion's tables by the words typed; a field filter's table by name. |
- A draft of a saved question carries the revision it was started from
  wherever it is kept or restored (the tab's store, each history entry,
  undo and redo), and saving sends that one: a newer version read in the
  background changes nothing on screen while there are unsaved changes,
  and saving then meets the server's conflict. With nothing unsaved, or
  when the newer version says what the draft says (a save whose answer
  the page never had), the page takes the newer version. Only the
  person's own saves (Save
  changes, a rename, a move) move a draft to a newer revision, carrying
  what changed since each was sent (`app/drafts.ts`). A rename changes
  the name alone and goes on top of the version last read. Saves of one
  question go in turn (`useInTurn` in `app/saving.tsx`), whatever sent
  them: each starts once the one before has answered, and one asked for
  from a revision the page's own save has since replaced goes on top of
  that save. A save someone else got ahead of is still refused, and one
  still waiting for its turn when the page is left is never sent.
- When someone else saved a question first, the question page asks whose
  changes stay, as the dashboard and collections do (`ConflictDialog`, or
  in the place of the move dialog): what they changed, by the page's
  labels (name, description, what it asks, how it is drawn, where it is,
  the trash), and what the person changed, said before they choose. Under
  a label whose two values are short text (a name, a description's first
  line, a setting other than a secret), the choice shows "Yours" and
  "Theirs" (`shortValues` in `app/saving.tsx`, the one rule every conflict
  uses); a query or a chart is named alone.
  Keeping mine puts a draft's changes on top of theirs (what I changed
  replaces theirs, what only they changed stays theirs, and a line says
  where mine replaced theirs) to look over and save again; a rename, a
  move, or the trash is sent again on top of theirs. Taking theirs drops
  mine (Undo brings a draft back). Put aside, the draft stays on its
  revision, through a reload: the saved version a draft with changes was
  started from is kept in the tab beside it (`question-saved.…`), so the
  page still knows what each side changed. Saves that waited in turn
  behind a refused one may be refused too: the page asks about each, one
  at a time, in the order they came.
- An edit made in place (a question's name) is sent from the revision
  shown when typing began, whatever the page reads in the background
  since (`useEditBase`); only the page's own saves and the person's
  choice move it. Changes to permissions that were discarded and put back
  with **Undo** are saved from the revision they were made on
  (`useGrantDraft`). An editor with something in it that is not in the
  draft yet, as a row condition is until **Update**, holds that draft
  while it is open (`useHoldsDraft`): the page goes on showing what it did
  when the editor opened, whatever it reads, and saving what was written
  meets the conflict. Closed with nothing changed, the draft follows the
  reads again. In the data model, how a field is written is held so from
  the first key typed in one of its fields (`useStarted`). A reading in
  the background that fails leaves the page and the edit as they are, and
  a refusal closes both (`keptRead`).
  Once submitted and until it is saved or given up, it is
  kept in the tab with that revision (`question-rename.…`), and a reload
  sends it again from there. A save waiting for the person's choice is
  kept too (`question-asking.…`; a dashboard's draft in
  `dashboard-edit.…`, marked as sent or asked), and a reload, or the
  person's sign-in after their session ended unasked, asks the choice
  again; a rename sent and not saved counts as unsaved work the sign-in
  page says is kept. A name still being typed ends with a reload, as with
  Escape; a dialog's own edit ends with its dialog. On every screen, the choice opens
  with focus on keeping the person's changes, so Enter alone never
  discards them.
- **Share**, on a saved question's page and in a dashboard's header,
  says who can open it from the `audience` the server sends with it, and
  copies its link. It never changes a grant: where only its owner and
  administrators can open it, it moves it to a collection the person may
  add to and others can open, through the routes Move uses; a dashboard's
  questions its new readers could not open (each card's question carries
  its own `audience`) move first, the dashboard last, so its readers never
  meet a card left behind. The tree's answer says whether the person may
  add to any shared collection (`canAddShared`), so Share can say whom to
  ask.
  **Add to dashboard** on a saved question opens a dashboard the person
  may edit, or a new one, in its editor with the question on a new card.
- The browse, question, and dashboard pages, with the query library and
  the builder, load when first opened; they are not in the app's first
  bundle. So do the admin screens, area by area.
- The people screens read the list of people through one hook, a part at
  a time as the list scrolls or is searched, and every membership through
  one module (`features/admin/people/memberships.ts`), which tells an
  administrator's from a sign-in provider's.
- Of two answers about one thing, the page's cache keeps the later by the
  counts they carry (`revision`, `settingsVersion`), whichever came last
  (`createQueryClient`): a save's answer that was long on its way never
  replaces what was read since.
- Saves go through the hooks of one module (`app/saving.tsx`), or, for
  the data model's, a store of their own (below). They run one at a time
  for each thing they change, each with its own answer.
  - What a save acts on, ids and fields alike, is held from when the person
    acted. A save paused offline (`useSaveMutation`, over TanStack Query)
    sends that when the connection is back, whatever the screen holds by
    then.
  - A save belongs to the thing it changes, which its caller names
    (`target`), and ends when that leaves the screen, whether the screen
    goes or shows another thing in its place. Not sent by then, it never
    is, on reconnecting or when its turn comes. Sent, it may still finish:
    its answer changes nothing where the person went but has what the app
    holds read again. The pages of one data source, person, group, and
    sign-in provider start anew for another (`remountDeps` in
    `app/router.tsx`).
  - Whoever left a page while its save was on its way is told on the page
    they went to how it ended (`useSayEnded`): made, with a way to it, or
    why not, and, where the server refused nothing, that it may have been
    made all the same. A form with a page of its own (a data source, a
    sign-in provider, a person, the settings, the agents' settings,
    permissions) saves through `useFormSave`, which does this for each and
    never stops a save that was sent; a dashboard's and a question's saves
    do it from `useSaveMutation`'s `onLeft`. The data model's saves, one
    property at a time, are stopped with its screen and say nothing.
  - Leaving a page with changes asks first, in one dialog
    (`LeaveDialog`): what will be lost, or, with a save on its way, that it
    may still finish. While one is, `useLeaving` has the page ask whatever
    it holds: a change taken back since it was sent is saved all the same.
    Nor does the page take a newer version it reads then, which would put
    that change back. A form that makes a thing (a data source, a sign-in
    provider) goes to its page once it is made, unless something was
    changed meanwhile: that stays in the form, to be saved to it.
  - A page can stay on screen, and take edits, while the next one loads. A
    person who chose to leave during a save is not brought back by its
    answer; what is changed on a new dashboard's page after its first save
    was sent is kept until the dashboard's own page shows it, with the panel
    and the text cards that were open. Where the keyboard is then is in the
    [design guide](design.md#accessibility).
  - A toast's action that needs the screen it was offered on, such as Undo
    of a change to the data model, goes when that screen does (`until`).
    Undo of Discard on permissions goes with the next change too.
  When someone else saved first, the person
  chooses whose changes stay: in a dialog over the page, or, for what is
  saved from a dialog, in that dialog's place (`SavingDialog`), so one
  frame holds the choice and nothing of the form beneath it. A form or a set of grants being changed
  keeps the read it started from, and follows newer reads only while it
  has no changes; it is saved with that read's revision, which the server
  checks: permissions, people, settings, and a data source, whose
  connection and other properties each carry a revision of their own.
  Permissions are put together in three: what both began from, mine, and
  theirs (`features/admin/permissions/merge.ts`). A part only one changed
  is as they have it: a grant, a table's level, and each condition of a
  row policy that is a plain list of them. A part both changed differently
  is asked, with both versions in words, and so is what they come to
  together where it gives a group's people more, on some place or in SQL,
  than each version does by itself; nothing is saved until all are chosen.
  What a group's people get is its grants and Everyone's, combined as
  access is decided (`core/src/access.ts`); two other groups are not judged
  as a pair, since who is in both is not known there. Groups that get more
  by one grant of Everyone's are asked about once. The list before a save
  says what each row policy was and becomes, and what a group's people get
  where its grants and Everyone's give more than either (`WithEveryone`).
  A choice for a place the group has other grants inside is said of "the rest
  of" it. It says too, once for a group, where its changes open or close seeing
  questions written in SQL, or writing it, without saying so themselves
  (`sqlChanges`): on one table, or beside a choice for the source with an
  exception to it. The merge compares SQL by the same two things.
  Versions of a policy side by side write the values of a list out
  (`listsApart`): past 30, only values that every version has are counted.
  A change for a
  group or a collection that is gone is told apart in it, by the groups
  last read and by what the server refused, and is dropped alone.
  Each takes a save's answer
  through one helper (`app/drafts.ts`), as the question page and the
  dashboard's editor do: what changed since the save was sent, a field
  put back included, stays a change. A save sends only what changed. On
  the question page, a change sent from a dialog (save, save as, add to
  a dashboard, move, the trash) cannot be taken back, so while it is on
  its way the dialog holds (the design system's `Dialog` takes `held`:
  its close button is unavailable, Cancel, Escape, and a click outside do
  nothing, its body takes no input, so it shows what it sent, and it is
  marked busy; a `ConfirmDialog` whose action is on its way does the
  same). So does every dialog with a button that shows it is working:
  `test/ui/held-dialogs.test.ts` reads them all from the source and fails
  for one that does not hold. A way to stop waiting, as publishing a link
  has, carries `data-while-held` and can be pressed still, and so can
  Cancel where a collection or a dashboard is made or a collection is
  renamed. What a dialog sends through `useSubmit` is waited for four
  seconds from when it was sent: with no answer by then (`late`), the
  dialog says that it may have been done, keeps in view what it sent, and
  can be closed; its answer is still taken when it comes. New collection
  and New dashboard then link to where it goes, in a tab of its own, and
  can send it again. The page beneath takes no edits; leaving the page
  first disowns its answer, and a line says how it ended: what was made,
  or why it was not. So does any dialog closed while what it sent is on
  its way (`useSubmit`), without opening again. A test and the save after
  it act on what
  the form held when the button was pressed; a change before the save is
  sent ends that try.
- The data model saves a property at a time through one store per data
  source (`features/admin/data-model/saves.tsx`), held above the rows and
  the table shown: a table's or field's changes go one at a time in
  order, each answer sets only the properties its change set, and a
  change that failed keeps its value and Retry until it is saved or given
  up; leaving the source's data model with one asks first, and ends the
  undo offered for what was saved.
- The dashboard editor's grid (`react-grid-layout`, behind
  `features/dashboards/grid`) loads when Edit is pointed at or focused.
- A dashboard's filters are in its address, under each filter's slug:
  absent is the default, empty is cleared, and a date range is written
  `last-30-day` or `2026-01-01~2026-01-31`. A filter is absent until
  someone sets it, and again after Reset: one cleared stays in the address
  as cleared, since a card's SQL may have a default of its own, which
  stands for an absent filter. The filter bar keeps the two apart for every
  page it is on. The page's own keys (`~tab`,
  `~refresh`, `~add`, `~built`, `~expand`) begin with `~`, which a slug
  (`[a-z0-9_-]`) never holds, so they never meet a filter whatever it is
  called; an older address's `tab` and `refresh` are read where no filter
  has that slug, and no new filter is given one. An expanded card that
  cannot be shown closes and leaves the address. A number a double would
  change (`9007199254740993`) is kept as the text it was written as, from
  the address (which reads such a number as its digits), the controls,
  and clicks, to the server.
- A saved SQL question opens on the values its address gives its variables,
  in the same form, each under the variable's name (one called `q` under
  `~q`, since `q` is the page's own). The page does not write them there as
  they change: Share does (`onScreen`), for a dashboard too, from the values
  and not from the address, which also holds what is one person's alone.
- A question runs one run at a time: every change of what should run, to
  nothing included (a draft that cannot run), stops the run under way at
  once. A change by itself runs at once, when the page has settled on it;
  one within 120 ms of another waits until nothing has changed for as
  long, so of a row of quick changes the first and the last run, and none
  between. The first run of a page being opened waits so
  too, since what the page reads may still take it back. What is typed (a
  formula, a filter's value, a limit) is a change when its button or Enter
  adds it, not a letter at a time.
  After 200 ms the page says whether the run waits for other
  questions or is being worked on, with Cancel. Retry and Refresh run
  what ran last, or the change that waits. What a person starts by hand
  (Refresh, Run in the SQL editor, Run after Cancel) asks past the cache
  (`fresh`), as they may have changed the data a moment ago, and so does
  Retry of such a run; what runs by itself because the question, a
  filter, or a variable changed, or a page opened, may be answered from
  the cache, and says so. A dashboard's Refresh holds for its every card:
  one not asked for yet, out of view or on another tab, asks past the
  cache when it is. Its button is busy until the cards in view and near
  have come to something, and no longer: pressed while other runs are
  under way, it asks again past the cache. An answer carries its request, the access keys of
  the tables it reads and the revisions of its saved inputs, including
  those read through other questions. The editor and dashboard share
  that reading. Learning of a change retires the affected answers and
  their windows and runs those questions again. A SQL draft loses its
  answer when permission to write SQL ends. Only the text or selection
  already run can run again when access returns, and only while the
  draft and its values are unchanged. An answer to what
  the sentence said before is dimmed and takes no clicks, says nothing of
  its own run (rows, time taken, when), and drills are worked out from the
  answer's own question. On a dashboard, a card's answer says which
  revision of its question ran, and what the card offers from it is built
  from the page's reading of that revision: its drills and the filter a
  click or a brush sets. While the page holds no reading of it, the menu a
  click opens says it is loading and offers nothing, the page reads the
  question (or, when its reading is newer, the dashboard) again, and the
  menu fills in when it comes. The table view is the answer itself; a
  download runs the card as the server has it then, so it is offered only
  while the answer is current; Open saved question opens the question, which
  its page reads anew. A card whose run is refused, or whose question is
  not found, has the page read the dashboard again, so a question moved
  out of the person's sight or into the trash since the page read it
  shows as the dashboard now says. Such an answer is in one of
  four states, each with its way on: a run is on its way (Cancel), the
  person stopped it (Run), it failed (why, and Retry), or it is from the
  cache (Refresh). It is busy only while a run is on its way, on the
  question page and on a dashboard's cards alike: a card not asked for yet
  (far from the window) shows the skeleton of what it will draw, and
  nothing says it is loading.
- Results are drawn by one component, `Visualization` in
  `features/visualization`, with the picker and the settings panel beside
  it. It draws every state (waiting to be asked for, loading, failed, no
  rows, cut short, a visualization that does not fit), fills its container from a 240 by 160
  card to a page, and reports clicks and brushes through one callback.
  Pages give it a run, the stored type, and sparse settings; everything
  else comes from the registry the app provides at its root. Herceg and
  each visualization's code load when a result is first drawn.
  Whatever fails (the run, choosing what draws it, loading the code,
  making the drawing, painting it) is shown by one component, `Failure`:
  what a definition throws as it is asked whether it fits, and what a
  drawing throws or reports, is held by the boundary around each
  (`DrawBoundary`), so the cards beside it stand. It says
  what an error holds only under a root that says whoever is looking is
  signed in (`SignedInProvider`, beside the registry): the app's does, and
  a published page's, or one that says nothing, reads what failed and what
  to do. The same holds where a visualization does not fit or was saved
  with a column that is gone: why is a definition's words, or a column's
  name, and is said to whoever is signed in. Nor is an error written to a visitor's console, where React puts
  what a boundary caught (`publicRoot`).
- Results are kept out of React state: Herceg tables are cached by run id,
  a dashboard's cards each read their own run from the page's runner, and
  cards are memoized so layout changes do not redraw charts. While a card
  is resized, its chart keeps its size and redraws once, when it is let go.
- A table's headers sort the rows on screen when the result is complete.
  When it was cut short, a page may take header clicks itself
  (`headerSort`): the question page then changes the question's sort and
  runs it again, since sorting the rows on screen would sort only some;
  the arrows change when the answer, sorted, is shown, and while an answer
  is out of date a header does nothing. A table's grid model sorts nothing
  by itself (Herceg's `sortMode: "manual"`): a header click asks, and the
  page or the table answers, so one model serves both through a change of
  who decides, keeping its scroll. A pivot's headers sort its rows, in the database where it reads on.
- Development builds have galleries at `/dev/ui` (every component in every
  state) and `/dev/visualizations` (every visualization at card and page
  size, awkward results, every state, and timings of large results).
  `apps/web/scripts/screenshot.mjs` shoots them, a section at a time, in
  light and dark, at desktop and phone widths and in a window zoomed to
  200% (`--sizes zoomed`). It fails on page errors and on any violation
  of the content security policy, and with `--strict` on console errors and
  warnings too. With `--script` it
  walks through a flow against a running server: steps that click, fill
  in, fail requests or hold them until they are let go, wait for what they
  expect, save and check a file the page downloads, and shoot each state on
  the way, once the page is at rest. Steps that only use the keyboard (`tab-to=`,
  `press=`, `type=`, `expect-focus=`) walk a flow without a pointer, and
  `tree=` writes what assistive technology is told at a step (Playwright's
  aria snapshot of roles, names, and states) beside the pictures: the
  `builder-keys` walkthrough builds the builder's question so, at 200%.
  `apps/web/scripts/walkthroughs/` holds the walkthroughs, with a script
  that prepares the server where one is needed, and a program one needs
  running beside it (the sign-in walkthrough's provider, an InfluxDB),
  started first, whose printed variables the preparation and the steps
  read, and stopped when it ends; one that needs the server started another
  way starts its own (`startServer`). `pnpm walkthroughs` builds the app, starts
  servers on empty data directories, and divides them all over these new
  installations, with `--strict`: each runs after those it `needs`, on the
  same one, and beside any others. A step that fails keeps the window's picture and tree beside its
  log (`failed-step.ts`), without what a secret field holds: a password,
  a key, and what the app made and shows only to be copied.
- Every string goes through one translation function, and every control is
  a native element or an accessible primitive.

### The SQL editor

A question written by hand opens on the question page in an editor of its
own (`features/questions/sql/`), offered to whoever may write SQL on a
data source: "New" offers it only then, and a source is chosen among
those.

- **On demand.** CodeMirror 6 and what it needs are one chunk
  (`CodeEditor.tsx`), loaded when such a question first opens; nobody
  else downloads it.
- **Under the policy.** CodeMirror's one `<style>` element takes the
  page's nonce (`EditorView.cspNonce`, from `ui/styleNonce.ts`). Its
  colours are this app's stylesheet, by `classHighlighter`'s class names,
  so no text of anyone's reaches a style sheet; it sizes and places
  through the CSSOM. Typing over a selection is put in by the editor
  itself, since a browser replacing a selection in editable text writes a
  `style` attribute to keep its look.
- **One place reads the engine.** `sql/syntax.ts` reads what a source's
  summary declares of its languages (their names, their lexical rules,
  which is SQL): highlighting, quoting names, and finding tags go through
  it, and tags are found by the server's own lexer (`@novi/query`). No
  engine or language is named in the web app. Where a source takes more
  than one language, a control beside the source offers them by name; a
  language other than SQL takes value tags only.
- **Completion** reads the catalog a part at a time: tables whose name
  holds the word typed (one search), and the fields of a table named
  before a dot or read by the statement. Names are inserted as the
  engine quotes them. The tables are listed beside the editor, closed
  until asked for (on a phone, in a sheet).
- **Keys.** Run, or Ctrl or Cmd and Enter, runs the text, or the text
  selected, past the cache. Tab takes the completion offered, and otherwise indents;
  Escape puts a completion list away, and Escape and then Tab leaves the
  editor, which its description tells a screen reader. The editor is the
  question's text, not an edit to drop: Undo takes changes back.
- **Problems** Novi finds in the template (an unclosed clause, a malformed
  tag) are marked in the text once typing rests and listed under the
  editor, as the formula field marks and lists its own; the place a run's
  error names is marked the same way. The list of completions and the
  mark look as the formula field's do, though the two are separate code:
  the formula field is the builder's own text field, and the editor is
  CodeMirror.
- **Tags** are found in the text as it is typed; each keeps its settings
  (label, kind, type, field, condition, several values, required,
  default) while its name stays in the text. Their controls are the
  dashboard filter bar's, above the answer. A value is sent exactly: a
  tag left alone takes its default on the server, and one cleared is sent
  as cleared; one that equals the default is sent as left alone, so the
  answer is the one the question has as saved. While a tag that needs a
  value has none, nothing is sent: the page says which one, where the
  answer would be, and marks its control. Every action that uses the
  values (Run, each way of saving, Share) first takes what is typed in an
  open control, as Apply does; where that is no value yet, the caret goes
  there and the action does not go on. Run then opens the first control
  that is missing a value, or runs once, past the cache. A run
  refused for a tag's value opens its control, once nothing lies over the
  page: it takes focus, so it never opens over a dialog or the search
  while something is typed there.
- **The draft** takes the text when typing rests (300 ms; the first
  change after a rest at once, so the page shows it has changes before
  anything is clicked), when it runs, and when focus leaves the editor;
  Undo, the address, and saving follow it as they do for a built
  question.
- **Saving** writes the value a tag has as its default where it has none,
  so the question answers whoever opens it: for every tag of a question
  saved the first time or as a new one, whose dialog lists them to be left
  out, and for the tags new since the last save when changes are saved. A
  tag saved without a default stays so. These defaults are worked out for
  each request and come into the draft once the server has taken them, on
  top of what was changed meanwhile, so a save that fails leaves nothing. A
  tag changed otherwise by then (its label, whether it is required) takes
  the default and keeps the change, in the steps Undo keeps too; one given
  its own, though that was cleared again, or another kind or type, does not.
  The page then keeps its values and
  its answer, and runs the question as saved, with no values: the run the
  server keeps a SQL question's columns from, so it is offered as data and
  to join at once.
- **The answer** is the question page's result area: a table, or a chart
  where one shows the whole answer
  ([The automatic choice](extending.md#the-definition)).
  Nothing on it needs a column's field: no drills or sorting by header.
  A failure shows Novi's words and, to someone who may write SQL, the
  database's own, with a link to the place in the text it names.
- **Someone who may see a SQL question and not write SQL** sees its
  answer and its variables' controls; its text, which the server gives
  anyone who may see the question, is under More.
- **Edit as SQL**, beside a built question's SQL, opens a new SQL
  question of it, whose values are tags, and which is its own from then
  on: a change to the built question does not reach it.
- **On a dashboard** a filter wires to a SQL question's variable of its
  type, and to a field filter as to the column of its field.

## Deployment

Novi runs in one of two modes, chosen by configuration and stated at
startup.

| | Embedded | PostgreSQL |
| --- | --- | --- |
| For | Trying Novi; a single small installation | Production |
| Application database | PGlite in `NOVI_DATA_DIR` | `NOVI_DATABASE_URL` |
| Processes | Exactly one, holding a lock on the directory | Any number behind a load balancer |
| Secret key | Created in the data directory on first start | `NOVI_SECRET_KEY`, required |
| Backups | A copy of the data directory, taken while Novi is stopped | The database, the sync folder, and the secret key, taken while Novi is stopped ([Backups](running.md#backups)) |

- **The data directory's lock.** An embedded server holds its data
  directory by a lock file it rewrites every second
  (`platform/data-dir.ts`). Its holder is alive if, and only if, the lock
  is seen to change: a server that finds one watches it on its monotonic
  clock for 4 seconds, is refused if it changes, and takes it over (by a
  hard link to the next number, which one of several taking it at once
  gets) if it does not. The highest number has the directory: a server
  held up before it wrote its own gives it back where a higher one is
  there. The process id and host it names are for messages
  only. A clean stop says so in the lock, which the next start replaces
  at once; the newest file is never removed, so no number is used twice.
  The holder checks its lock is still
  its own at each heartbeat, and before the embedded database starts, runs a
  statement, or closes, once its last heartbeat is older than one can be, so
  one stopped past the watch writes nothing more and exits. The engine runs
  in the server's process, so a statement, and PostgreSQL's start and close,
  keep the heartbeat waiting until they end. Each change they make in the
  database's folder (`db/disk.ts`) therefore looks at the lock once a
  heartbeat was missed, and renews it: a server at work on a long one is
  seen to be alive, and one that was overtaken ends before its next change.
  One that changes nothing for 4 seconds, working or stopped, is taken for
  gone. What the lock cannot fence is the one change a server is stopped or
  held up in, between its look and the file: it makes that when it goes on.
  And it takes a file system that shows every server the same files at once;
  one that shows some a while late, as a folder shared over a network may,
  can let two in.
- **A new embedded database is copied, not made**
  (`db/new-database.ts`). PGlite's `initdb` takes about 600 MB more than a
  server needs from then on, and the process keeps most of it. So the build
  makes a database once, from the PGlite and the migrations it ships (43 MB,
  5 MB compressed), and a first start copies it into a folder of its own
  beside `db/` (`db.being-made-` and six characters), for the user Novi runs
  as alone, waits until all of it is on the disk, and renames that to `db/`. A `db/` that is there is PGlite's to
  open, or to make a database in where it is empty: it may be a volume,
  which no folder can be renamed over. Every start then migrates, and finds
  nothing to do on a new one. The database holds what migrations write, with
  fixed ids and the time of the build, and no secret. Its system identifier
  is the image's, not the installation's; Novi and an embedded database use
  it for nothing. From the source, a first start makes the database itself,
  in such a folder too.
- **An embedded database gets memory for what it holds**
  (`db/buffers.ts`). PGlite holds all of `shared_buffers` from its start, so
  each start sets it to the size of the database's files, or to four times
  its largest table where that is more, since PostgreSQL keeps no more than a
  part of a larger one: 16 MB for a new one, up to PostgreSQL's default of
  128 MB, and never more than a thirty-second part of the memory the server
  may use (8 MB of 256, 128 of 4 GB). Where that is room enough, a statement
  over the whole of a database reads no file twice. Where it is not, on a
  small server or once the database has grown past it, some is read again,
  mostly from the system's cache: with 32 MB for tables of 63 MB, a
  question's row and its owner's took 3 reads of 8 kB, and none with 64 MB;
  with 8 MB for a database of 98 MB, three minutes of one person's work read
  140 MB, and 5 with 16 MB. PostgreSQL makes room for the sessions it may
  have too, and PGlite is one: it is told of 13 in place of 128, with the
  same locks in all.
- **An embedded database keeps its statements**
  (`db/kept-statements.ts`). PGlite's own `query` parses and plans each
  statement from nothing, in six trips into the engine, and copies its few
  hundred parsers. Here a statement with values is parsed once and then runs
  in one trip, with the same answer or error. It is planned at each run for
  its values, so no plan made while a table was small stays; one without
  values, whose plan PostgreSQL would keep, is not kept. The engine keeps
  100,000 characters of statements, the last used, each counted as 150 more.
  All that every page asks fits, in 2.5 MB of its memory, and the whole of
  it is some 4 MB. One longer than 2,000 characters is not kept: such are
  mostly written for their rows. A `CREATE`, `ALTER`, `DROP`, or `DO`
  forgets them all, and nothing more is kept until its transaction ends. A
  change behind another tag is not noticed (`CREATE TABLE AS`, `SELECT
  INTO`, a function that alters a table, another `search_path`, PGlite's
  `exec`); Novi sends none. PostgreSQL mode keeps no statements, since
  behind a pooler the next may meet another session.
- **An embedded database's statements and transactions run in the order they
  were asked**, in one queue, and each asks for the data directory's lock as
  its turn comes. Novi reaches PGlite only through what
  `keepingStatements` gives, which has no way past that queue.
- **What an embedded database answers is on the disk** (`db/disk.ts`).
  PGlite's PostgreSQL never waits for it, so Novi puts itself between the
  engine and the folder.
  - *An answer waits, the server does not.* A save asks for one sync, of the
    log's file. It is put off, the next statement runs, and what was asked is
    answered once all that was saved up to the end of its work is on the disk,
    a read or an error too, which may tell of what others saved. One wait
    serves every save made before it began; with nothing to wait for there is
    none. A wait under way is waited out even where the log reached the disk
    another way meanwhile, since it may yet fail. A transaction is one thing
    asked: only its end waits.
  - *The log comes first.* Before anything else in the folder changes, the
    sync put off is done, and the server stands still for it. Whatever the
    storage does counts as a change unless it is known to leave the folder as
    it is. Every other sync is done as PostgreSQL asks.
  - *A sync that fails is the last.* The system may have thrown away what it
    could not write, and would call the next one a success. Nothing more is
    written or answered as saved, and the process ends as it does when it
    lost its data directory. The next start goes on from the log.
  - *What the database relies on is safe before it*: the secret key, and the
    files of a new database before the rename that puts them in place, then
    the rename.
  - *A folder of many files is synced by a process of its own*
    (`platform/on-disk.ts`), 128 at a time, where Node takes four: a new
    database, some 1,300, and one that was not closed, whose files PostgreSQL
    would sync one by one as it starts, with the server standing still past
    its lock on the data directory.
  - *A start syncs every file unless the database closed there.* Closing it
    leaves `novi-on-disk` in the folder: what PostgreSQL's control file, the
    last it writes, held then, and when it was changed. One or the other
    differs once anything ran the database since, a release that did not wait
    included, or copied it back from a backup, and nothing else would sync
    what they left.
  - *It is checked at each start*, by a save of nothing, since all this
    reaches into PGlite: a release of it that does not wait is not run.

  It relies on the file system as PostgreSQL does: a new file that is synced
  keeps its name. Where one has no sync for folders, a start goes on, as
  PostgreSQL's does, and warns of what that may lose.
- **Two servers on a new data directory** cannot spoil it. A rename replaces
  nothing that has something in it, so `db/` is a whole database or not
  there, however two servers meet that both held the directory (one paused,
  and its lock was taken over): the first to rename has made it. Where that
  is the one that took over, the other stops. Where it is the paused one,
  both stop, that one for its lost lock, and the next start opens what it
  made. What attempts that were cut off left is removed at a start once
  `db/` is there, when none of them can be renamed any more.
- **One container.** The server serves the API and the built web app on
  one port. `docker run -p 3000:3000 -v novi:/data novi` starts in embedded
  mode.
- **Configuration** is environment variables, read once at startup; a wrong
  one stops the server with a message naming it, and one named like a
  setting (`NOVI_…`) that is none is named in the log, without its value.
  What `loadConfig` asks its environment for is the list of settings
  (`settingNames`). Settings an admin may
  change at run time are in the application database. `NOVI_SITE_URL` is
  the one source of the public origin: for cookies, redirects, and the
  cross-site check. [Environment variables](guide/reference/settings.md)
  lists every one, from the code.

| Variable | Default | Holds |
| --- | --- | --- |
| `NOVI_PORT`, `NOVI_HOST` | `3000`, `localhost` | Where the server listens (`0.0.0.0` in a container). |
| `NOVI_SITE_URL` | `http://localhost:<port>` | The origin people open, without a path. HTTPS makes cookies `Secure`. |
| `NOVI_DATA_DIR` | `.novi` in the folder the server starts in: `apps/server` for `pnpm start` | Embedded mode's database, lock, and key file. A relative path starts at that folder too, as one of any folder's setting does. One whose path may hold a secret put in the wrong setting is used, and the log names the setting in its place. |
| `NOVI_DATABASE_URL` | | A PostgreSQL 15 or later URL; selects PostgreSQL mode. |
| `NOVI_SECRET_KEY` | | 32 bytes in base64 (`openssl rand -base64 32`); several, comma-separated, newest first, to replace a key. Required with `NOVI_DATABASE_URL`. |
| `NOVI_FILE_ROOTS`, `NOVI_ALLOWED_HOSTS` | | Comma-separated directories and hosts or networks data sources may use. |
| `NOVI_TRUSTED_PROXIES` | | Comma-separated addresses or networks whose `X-Forwarded-For` is believed. |
| `NOVI_SIGN_IN_PROXIES` | | Comma-separated addresses, or networks no wider than a /24 (a /64 for IPv6), of proxies whose header may [sign people in](#a-proxy-that-has-signed-people-in) where an administrator set that up. |
| `NOVI_SESSION_IDLE_DAYS`, `NOVI_SESSION_MAX_DAYS` | `7`, `30` | Session lifetimes. |
| `NOVI_SIGN_IN_LOOPBACK_HTTP` | `false` | `true` lets a sign-in provider be reached over plain `http` at a loopback address (a provider on the same machine, for trying and testing). |
| `NOVI_SYNC_DIR` | `<NOVI_DATA_DIR>/synced` | Where synced sources keep their copies and uploaded files. Several servers must share it. |
| `NOVI_SYNC_WORK_DIR` | `NOVI_SYNC_DIR` | A folder on the server's own disk where syncs write their next copy, for a `NOVI_SYNC_DIR` on a network file system. See [running.md](running.md#synced-copies-over-a-network). |
| `NOVI_UPLOAD_FILE_MB`, `NOVI_UPLOAD_TOTAL_GB`, `NOVI_UPLOAD_COLUMNS` | 200, 10, 2,000 | [Upload limits](running.md#uploaded-files) for one file, all files with the published copy, and columns in one file. |
| `NOVI_BASE_MAP_LOOPBACK_HTTP` | none | Loopback hosts and ports allowed for a tile stand-in on the viewer's machine. See [running.md](running.md#who-may-reach-what). |
| `NOVI_SYNC_LOOPBACK_HTTP` | none | The places on this machine (`127.0.0.1:3241`, separated by commas) a synced source's service may be at, over plain `http` too (a stand-in, for trying and testing); the server warns at every start that it is set. Other private addresses still need `NOVI_ALLOWED_HOSTS`. See [running.md](running.md#who-may-reach-what). |
| `NOVI_SYNC_SERVER_CREDENTIALS` | `false` | `true` lets a synced source's form choose to sign in as the server itself (its cloud role, or its environment's credentials); the server warns at every start that it is set. See [running.md](running.md#who-may-reach-what). |
| `NOVI_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error`. Logs are JSON lines. The first, naming the version, is written at every level. |
| `NOVI_QUERY_TIMEOUT_SECONDS` | `300` | The time limit of one run. |
| `NOVI_QUERY_MAX_RESULT_MB` | `64`, or less where the server has less memory | The size limit of one result. |
| `NOVI_QUERY_CACHE_MB` | `128`, or less where the server has less memory | Each server's memory for cached results; `0` turns the cache off. |
| `NOVI_QUERY_SHARED_CACHE_MB` | `1024` | PostgreSQL mode: cached results kept in the application database for every server, as stored (compressed and sealed); between tidies it may hold about a quarter more per server writing. |
| `NOVI_STOP_NOT_READY_SECONDS` | `2` in PostgreSQL mode, `0` in embedded mode | How long a stopping server answers not ready, still serving, before it stops. |
| `NOVI_DOWNLOAD_MAX_ROWS` | `1000000` | The most rows a download writes. |
| `NOVI_DOWNLOAD_TIMEOUT_SECONDS` | `1800` | How long a download may take, from its start to its client's reading of its last byte. |
| `NOVI_TABLE_MAX_SKIP_ROWS` | `100000` | The most rows a window may skip from its place. Each list's scrollbar grows by at most one such jump past the furthest place read. A place also counts at most as many rows alike before it, so a window's statement skips at most twice this. See [Large tables](#large-tables). |
| `NOVI_VALUES_TIMEOUT_SECONDS` | `10` | How long listing a filter's values may take; past it the list is incomplete and the widget a search box. |
| `NOVI_QUERY_HELD_RESULTS_MB` | four times `NOVI_QUERY_MAX_RESULT_MB`, or less where the server has less memory | Results the server holds at once, across sources and requests, counted as they grow, running statements' included; one person holds at most half, or their only result where that is larger (keep it at least twice `NOVI_QUERY_MAX_RESULT_MB` for the half to hold). It does not bound how many statements run at once. |
| `NOVI_COMBINE_MAX_VALUES` | `100000` | The values (rows times columns) all inputs of one question over several data sources may hand to the step that combines them, together; past it the run is refused. At most `5000000`. |
| `NOVI_COMBINE_AT_ONCE` | `2` | Combining steps each server runs at once. |
| `NOVI_COMBINE_MEMORY_MB` | `256` | The memory one combining step may use, beside the results the server holds: `NOVI_COMBINE_AT_ONCE` times this at most. |

- **Migrations** run at startup under an advisory lock, or as a separate
  `migrate` step, all of them in one transaction: one that fails leaves
  the database as it was, and the error names the migration. A database
  takes the migrations dated after the last one it has, so each is
  numbered and dated after the one before it (`apps/server/drizzle`,
  held by a test): one written on a branch takes its number and date when
  it reaches main. A server is
  ready only when the schema is exactly the one it expects. Each
  migration records the release that made it (`settings`,
  `schema-release`), and a server of an older release refuses to start on
  (or migrate) a newer database, naming the release it needs, before it
  runs a job or accepts a request. The server's commands are `serve` (the
  default), `migrate`, and `recovery-link <email>`.
- **An older server stops writing when the database moves ahead.** A
  migration holds the release record's row for update from its start;
  every transaction that may write reads that row for share first and is
  refused (`unavailable`) when it names a schema other than the server's.
  So a transaction begun during a migration waits for it rather than
  deadlocking it, and an older server's transactions are refused from the
  migration's commit on. Each server also looks at the schema every 5
  seconds (`SCHEMA_POLL_MS`) and, once a newer release has upgraded it,
  answers every API request but health with 503, and pauses its background
  work: it claims no job, and a job
  under way stops at its next lease renewal (every 30 seconds) and renews
  no more, so a newer server takes it once its lease runs out. A single
  statement written
  outside a transaction is not fenced: in those 5 seconds an older server
  may still write one (a run's record, a sign-in's state, a sync's
  status). A release whose migration changes what such a row means must
  still read rows written in the older meaning.
- **Query work is shared** by the servers on one database: each keeps a
  row there while it is up, and they divide each source's statement
  limit, run each statement once, and keep results for each other
  ([Several servers](#several-servers)).
- **Scheduled work** is rows in a jobs table claimed by one server at a
  time, so replicas do not repeat a sync. A job is taken as it is queued,
  by the database's clock:
  the statement that queues it sends a `NOTIFY` (`novi_jobs`), which
  PostgreSQL and PGlite tell every listening server when its transaction
  commits, and never when it rolls back. On each server with a free worker
  one looks, and `SKIP LOCKED` gives the job to one server; a look that
  finds a job lets the next free worker look too, and a busy worker looks
  again as its job ends. Servers also
  look every 5 seconds: for jobs due later, those whose server died, and
  those whose signal was lost. Kinds may declare their own
  concurrency beside the default worker, so that slow work of one kind
  holds up no other: on each server two workers sync data sources (never
  one source twice at once, nor two that write a synced copy: a sync takes
  its turn in the server's memory before it opens one, gives it back when
  it ends or the server stops waiting for it, and `maySync` leaves a job
  that could only wait to another server or a later look),
  one profiles them, two send reports, and one does the rest. A profile
  asked for while the source's last one runs follows it. A server that
  has seen a newer release's schema claims nothing more, however busy. A
  claim counts an attempt and
  holds a lease its server renews while the job runs, written and judged
  on the database's clock (`now()`), so servers whose clocks differ agree
  on it; a job whose lease runs out (its server died or stalled) is
  queued again, or failed once its attempts are used up, and only the
  claim that holds it may record how it ended. Jobs therefore run at least once, and each kind has a
  deadline past which it is stopped. A failed job is tried again after 30
  seconds and 2 minutes, unless its handler says another attempt would
  meet the same failure (`WouldRepeat`): it then fails at once. A sync a
  person asks for, or whose connection they change, does not wait out that
  pause, nor heed a stop asked of the one that waited. A server that dies in
  a sync's last try records nothing of the source: once the job has failed,
  the minute's look for due syncs says that the sync did, and ends the
  uploaded file it was to bring in. How each
  way a run ends is handled is stated once, in `jobs/queue.ts`; for a
  synced source's sync, in `datasources/synced.ts`.
- **A server killed in embedded mode** takes up what it was doing as it
  starts again (`giveUpClaims`): it holds the data directory, so the process
  before it is gone. Only a job's first attempt is taken up so. One tried
  before, or with no other attempt, waits its lease out as in PostgreSQL
  mode: it may be what stopped the server, which is then up for two minutes
  before it is tried again.
- `/api/v1/health/live` says the process is up; `/api/v1/health/ready`
  says it can serve. An unreachable data source does not make Novi unready.
- **AWS.** `deploy/aws` describes ECS on Fargate behind an Application Load
  Balancer with RDS for PostgreSQL, EFS for the sync folder, and secrets in
  Secrets Manager, with migrations as a task of their own, whose role may
  do nothing in AWS. The file system's policy lets the servers' role mount
  it over TLS and refuses every other role and connection in words of its
  own, so an allow elsewhere in the account opens nothing. The sync folder
  needs a file system: DuckDB opens a copy by its path and reads pages of
  it anywhere, a publish is a rename, and the folder's marker is placed by
  a hard link. No database is written there: working copies are on each
  server's own disk (`NOVI_SYNC_WORK_DIR`) and arrive whole. It does not
  need locks between servers: a file has one writer, and a published copy
  is never written. Nor does it need every server to see a write at once:
  a server learns a copy's name, which is new each time, from the
  application database, after the file was closed and renamed.

### The image

`pnpm build:server` (`scripts/build-server.mjs`) makes the folder the image
ships, `dist/`, from the source and the web app `pnpm build` left. It runs
with Node alone, on the kind of machine it was built on, from a file system
that may be read-only.

| In the folder | Holds |
| --- | --- |
| `server/` | The bundled code: `main.js`, an entry for each module a process or a thread runs, and what they share. Its lines and the names of functions and classes are kept, so a stack trace can be read: each file says above a module's code where it is in the source. |
| `files/` | The files the code reads, each at its path in the repository: migrations, fonts, common passwords, the web app, a new embedded database, the sample. |
| `node_modules/` | The packages that cannot be bundled, found by the native code or WebAssembly they hold, with what those need. |
| `THIRD-PARTY-LICENSES.txt` | The licences and notices of what is bundled, the server's and the web app's, and of what the source took from others. |

- **What stands beside a file is named one way**, `new URL("./engine.ts",
  import.meta.url)`, and the build finds it there: a module becomes an entry
  of its own, a file or a folder is copied. A package an `import` cannot load
  is named with `createRequire(import.meta.url)("a-package")`. No list is
  kept, so a new engine's process needs no change to the build. Where nothing
  has the name and a module does with `.ts` after it, the build has that
  module's default export make it (`db/new-database.ts`,
  `sample/ahead.ts`).
- **The code is ASCII and without comments.** V8 keeps the text of every file
  it has loaded, and one letter beyond Latin-1 makes it keep the whole file in
  two bytes a letter: other letters are written as escapes. The build cannot
  escape a tagged template's text, so the source writes those escaped
  (`packages/sql/src/sql.ts`).
- **What the build cannot follow stops it**: any other use of `import.meta`
  or `createRequire` in Novi's code, a folder with modules in it, and a file
  or a package that is not there. In a package's code, what the bundler could
  not follow is what it leaves there: a `require` or an import of anything but
  a part of Node or a package beside the bundle, and `import.meta`
  (`__dirname` is one). A package that goes on without what it asks for is
  named under `novi.doneWithout` in a `package.json`, with why.
- **Left out**, within the packages and folders copied: source maps, types,
  and the snapshots `drizzle-kit` compares. A file the code names itself is
  always there.
- **Packages Novi never uses** and a dependency loads are named under
  `novi.leftOut` in a `package.json`, each with why, and left out. Using one
  is an error that names it.
- **A licence without its text stops the build**, a name alone included, for
  the server's packages and the web app's. The text is the package's file,
  Novi's own of the Apache License, or a file kept here for a package that
  comes without, which `novi.licences` names in the `package.json` that brings
  it. What lies beside or above a file of Novi's (`LICENSE` beside the common
  passwords) is listed too.
- **Everyone may read the folder**, and only its owner write it, whatever the
  umask of the build: in the image it is root's, and Novi runs as another
  user, of any number.
- **Only a folder the build made is replaced**, told by its `package.json`, or
  an empty one.
- **No source map is shipped.** The server's would be twice the size of the
  code. The web app's are in `apps/web/dist` after `pnpm build`, and its files
  do not name them.
- **Node's compile cache is not used**: it is kept in a folder named after the
  user and the flags Node runs with, so one filled as the image is built
  serves no other.

The image starts by a script, `deploy/start.sh`, which reads the container's
memory limit (control groups, version 2 or 1) or the machine's memory, sets
[what suits it](running.md#statements-at-once-and-memory), and hands its
process over to Node, so signals reach the server. It is a script because
Node takes the size of its young generation, and glibc its settings, only
before a program runs. Where no limit can be read, as in a container that
shares the machine's control groups, it goes by the machine's memory.

Docker asks the image for its health every 30 seconds with a few words of
`bash`, at the address of `NOVI_PORT`, and takes a 200 of
`/api/v1/health/ready` for healthy. A Node started for it takes 60 ms of the
processor each time, which over a minute is more than a server at rest on
PostgreSQL, and 13 MB.

[Running Novi](running.md) has the steps: the image, the compose file, a
proxy in front, new versions, backups, and AWS.

## Extension points

| To add | Implement | Register with |
| --- | --- | --- |
| A database engine | A driver, and a dialect if it speaks SQL ([Adding a data source engine](extending.md#adding-a-data-source-engine)) | The server's engine registry: one entry in `builtinEngines()` |
| A function in the expression language | One `SqlFunction`: its definition (how it is called, typed, and named, and what shared code needs to know of it) and each dialect's SQL, or an expansion into other functions ([Adding a function](extending.md#adding-a-function)) | The function registry: its group's list and the dialects' `functions`, or `createFunctions([...])` for a registry of Novi's functions and a build's own. A dialect without SQL for it does not offer it. Window functions are not supported. |
| A chart type | A visualization's definition and implementation ([Adding a chart type](extending.md#adding-a-chart-type)) | The visualization registry: one entry in `BUILTIN` |
| A sign-in method | A provider of one of the three shapes; a redirect kind brings its settings form and four operations ([Adding a sign-in provider](extending.md#adding-a-sign-in-provider)); the other two shapes' routes are planned | The provider registry: one entry in `builtinSignInProviders()` |
| A delivery channel | A form, validator and sender ([Adding a channel](extending.md#adding-a-channel)) | One entry in `builtinChannels()` |
| Work around a query run | A hook | The pipeline's named hooks |
| An API area | A server module: routes over services | The server's module list |
| A tool for agents | A name, schemas, a scope, what its results hold, and a handler ([Adding a tool for agents](extending.md#adding-a-tool-for-agents)) | The tool registry: one entry in `builtinTools()` |
| A model provider for the assistant (planned) | How it is connected and how its model is called | The model provider registry |

**A part's package loads at its first use.** What a registry's member
declares (its form, its capabilities, its rules) is there from the start; the
package it works with (a database's client, a mail library, a sign-in
protocol's, MCP's SDK, PGlite) is brought by an `import()` where a connection
is opened, a message is sent, or a sign-in begins, and so is a module of
Novi's that needs one throughout. Uses at the same time share one load. One
that fails is an error of the server's, logged as itself: it is loaded outside
what turns the library's errors into words about the service. Node remembers
some of these failures, so an installation whose missing files were put back
is started again. A server holds
in memory only what it uses, and `apps/server/test/build-server.test.ts`
names every package a start may load.

Registries are objects passed to what needs them; built-in parts use the
same calls. A build with engines, functions, visualizations, sign-in
methods, channels, or tools of its own gives them to `startNovi`, beside
Novi's ([A build of one's own](extending.md#a-build-of-ones-own)); a hook
or an API area is added in Novi's source. Extensions are trusted code
compiled into a build (a chart or a function needs code in the browser as
well as the server). Loading them from
packages named in configuration is on the [roadmap](roadmap.md).

## Testing

- `core`: unit tests of the access rules and time arithmetic.
- `query`: unit tests of every function; a differential test that
  `describe()` equals what runs return.
- `sql`: each registry function has test vectors every dialect runs, and
  is run with a missing argument in each place against its `missing` rule;
  compiled queries are asserted as SQL and executed on every engine the
  server registers, each described once (`test/engines/`): the embedded
  engines (SQLite, DuckDB), servers the tests start
  from their own programs (PostgreSQL, ClickHouse, MariaDB, InfluxDB; PGlite
  stands for PostgreSQL where its programs are not here, and runs
  PostgreSQL's own tests besides),
  Redshift on PGlite with
  stand-ins for the Redshift functions PostgreSQL lacks, or on a cluster
  (`NOVI_TEST_REDSHIFT_URL`), and Trino and Snowflake on DuckDB with stand-ins for
  their functions, or on a server (`NOVI_TEST_TRINO_URL`) and an account
  (`NOVI_TEST_SNOWFLAKE_URL`). Athena's statements are
  held to be Trino's (`athena.test.ts`) and are not run again. Databricks'
  SQL runs only on a warehouse (`NOVI_TEST_DATABRICKS_URL`), and is
  asserted as text without one, its sums and products worked out besides
  (`scripts/databricks-test-decimals.ts`). Instants around clock changes
  (New York's two, Lord Howe's half hour, Kolkata) are bucketed, filtered,
  compared, moved, and put in relative periods on every engine and in
  `time.ts`, against the same values. The limits of R7 are tested to refuse
  in milliseconds.
- `connectors`: a conformance suite every driver runs (types, nulls, time
  zones, limits, cancellation, introspection, refusing writes), on every
  engine the server registers and the example engine built from the
  package's entry point alone, each described once (`test/engines/`); what
  a case could not observe on an engine is listed with the reason.
- `server`: route tests through Hono's `app.request` against an in-memory
  PGlite; tables of who may do what, including what must be refused; runs
  through the real pipeline for row policies, nested questions, and cache
  separation. Sign-in through providers runs against an OpenID Connect
  and a SAML provider of Novi's own (`test/support/oidc-provider.ts`,
  `saml-provider.ts`), as strict as real ones and able to misbehave in
  each way Novi must refuse; SAML answers are written and signed there
  without the library that verifies them. The sign-in walkthroughs run
  the same providers (`oidc-serve.ts`, `saml-serve.ts`) for a browser.
  Signing in with a directory runs against one of Novi's own too
  (`ldap-directory.ts`), which reads and writes the protocol's messages
  itself, counts wrong passwords and locks entries, and can answer an
  empty password as success, stall, break off, or refer elsewhere; the
  `sign-in-directory` walkthrough runs it over TLS (`ldap-serve.ts`). A
  proxy's header is tested in process, and over real connections where it
  is sent twice; the `sign-in-proxy` walkthrough gives a browser a proxy
  of its own, and starts the server again with no proxy listed, with every
  address, with this one's, and with another's.
  Several servers on one database are tested on PGlite, with statements
  held between a server's steps, and on a PostgreSQL server, each with
  pools of their own; `pnpm several-servers` runs real server processes on
  one PostgreSQL, stopped, killed, and suspended, and one with a 1 GB heap
  under sixteen wide results at once. Its `engine-admission` check
  suspends a DuckDB process through a client stop and admits the next
  arrival on its replacement. With two servers and a continuous supply
  of later readers, it checks the first usable release for a reader
  waiting for a host apart and for one waiting for a pool turn.
  A question over several data sources is answered combined and as one
  source answers it, value for value: on SQLite with DuckDB, and on
  PostgreSQL with ClickHouse and with MariaDB servers the tests start
  (numbers at their limits, missing values on each side of each join kind,
  times of two zones, text with blanks and case). It is stopped and runs
  out of time at each point it waits or works at, and each statement it
  ran is seen stopped at its source.
- `viz`: every visualization runs the conformance tests from its own test
  file (it fits and misfits, resolves, keeps and drops settings, and draws
  as Herceg or its renderer accepts); a visualization defined in a test
  file proves one can be added from outside.
- `web`: tests of reducers, the settings panel, the picker, every state,
  and the click contract; every registered visualization drawn in happy-dom
  without console errors; two visualizations defined in a test file and
  registered, listed, configured, drawn, and clicked; browser tests of the
  main flows.
- Engines without an embedded form (MySQL, SQL Server) need a database
  server; their suites run against one named by `NOVI_TEST_MYSQL_URL` and
  `NOVI_TEST_SQLSERVER_URL`. Without one, SQL Server's compiler suites run
  on PGlite, its T-SQL rewritten and its functions imitated
  (`packages/sql/test/engines/sqlserver-stand-ins.ts`), and its driver's
  against a server of the tests' own that speaks TDS
  (`packages/connectors/test/support/tds-standin.ts`): sign-in, TLS,
  redirects, types, stops, and errors as the protocol's specification
  says them, each statement's parameters held to what it declares, with
  recorded answers and no SQL of its own. How a statement stops as the
  server sorts or waits is seen on one
  (`packages/connectors/test/sqlserver.live.test.ts`). Questions compiled and sent by
  its production driver run only on a real server
  (`apps/server/test/sqlserver.live.test.ts`).
  PostgreSQL needs its programs (`NOVI_TEST_POSTGRES`, or Homebrew's or
  the system's), or a server named by `NOVI_TEST_POSTGRES_URL`
  ([Running Novi's tests against a server](running.md#postgresql)).
  ClickHouse needs only its binary
  (`NOVI_TEST_CLICKHOUSE`), and MariaDB an unpacked installation
  (`NOVI_TEST_MARIADB`), which the tests start on a port of their own
  ([Adding a data source engine](extending.md#the-suites-and-how-to-run-them));
  without one, its tests are skipped with a message saying so. Redshift's
  conformance suite needs a cluster ([Connecting Redshift](running.md#amazon-redshift)).
  Snowflake's runs on a stand-in for its SQL API, which checks each
  request and runs no SQL, and on an account where one is given
  ([Connecting Snowflake](running.md#snowflake)).
  Trino's runs on a stand-in for its coordinator, written from the
  protocol's documentation, whose statements run on DuckDB; a server
  named by `NOVI_TEST_TRINO_URL` runs tests of their own
  ([Trino](running.md#trino)). Athena's runs the same way on a stand-in for
  its API, which checks every request's signature apart from the driver's
  signer, and an account named by `NOVI_TEST_ATHENA_REGION` runs tests of
  its own ([Amazon Athena](running.md#amazon-athena)).
  Databricks' needs a warehouse ([Connecting Databricks](running.md#databricks)):
  without one, its driver is held to a stand-in for its API that refuses
  what the API's reference does not allow.
  Every suite of BigQuery's that runs SQL needs an account
  ([Connecting BigQuery](running.md#google-bigquery)): its dialect is
  otherwise tested as text, and its driver on a stand-in for its API.
