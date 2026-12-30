# Novi — instructions for contributors and coding agents

Novi is a self-hosted business intelligence app: connect databases, ask
questions without SQL or with it, chart the answers with
[Herceg](https://github.com/op55-org/herceg), and share dashboards safely.
Read [docs/architecture.md](docs/architecture.md) before changing anything,
and [docs/design.md](docs/design.md) before touching the web app.

Treat this as a product other people will run with their company's data.
Optimize for correctness, clear behavior for non-technical users, security,
and code the next person can extend. Do not optimize for volume of code.

## Layout

| Path | Holds |
| --- | --- |
| `packages/core` | Contracts as zod schemas and types: query model, results, metadata, access rules, forms, time arithmetic, route contracts, errors. No I/O, no Node-only APIs. |
| `packages/query` | Query semantics that run anywhere: resolve, describe, scopes, names, edits, drills. No I/O, no Node-only APIs. |
| `packages/sql` | Dialects and the compiler from a resolved query to SQL; native query templates. No I/O. |
| `packages/connectors` | Data source drivers and their registry. Node only. |
| `packages/viz` | Visualization registry and definitions over Herceg. No React, no Node-only APIs. |
| `apps/server` | The HTTP API, sign-in, access rules, query pipeline, application database. |
| `apps/web` | The React app. |
| `apps/docs` | The documentation site, made from `docs/`. |
| `deploy` | Dockerfile, compose file, AWS templates. |
| `docs` | Permanent documentation; `docs/guide` is the guide for the people who use and administer Novi. |
| `vendor` | Herceg tarballs (see [Herceg](#herceg)). |
| `tmp` | Gitignored scratch space: briefs, reviews, experiments. Never commit from it. |

Imports point one way. `pnpm boundaries` checks it.

```
core <- query <- sql <- server
core <- connectors <- server
core <- viz <- web          viz <- server (exports)
core <- query <- web
```

- Packages never import apps. `web` never imports `server`, `sql`, or
  `connectors`. `docs` imports nothing of the others.
- If two packages need the same thing, it belongs in the lower one. Do not
  copy a type or a rule: move it. Query knowledge (what columns exist at a
  point, which operators fit a type, how a part is named) lives in
  `packages/query` and nowhere else.

## Commands

Run from the repository root.

```sh
pnpm install             # install everything
pnpm dev                 # server on :3000 and web on :5173, both reloading
pnpm build               # build the web app into apps/web/dist
pnpm build:server        # bundle the server into dist, the folder the image ships, after pnpm build
pnpm start               # run the server, which serves the built web app
pnpm typecheck           # type-check every package
pnpm lint                # biome: lint and format check
pnpm format              # biome: apply formatting and safe fixes
pnpm test                # the fixtures check, then every package's tests in one run
pnpm boundaries          # check the import rules above, and that shared code names no function
pnpm fixtures            # write the web app's engine fixtures from the server's engines
pnpm fixtures:check      # fail when those fixtures are out of date
pnpm docs:dev            # the documentation site, following the documents as they are written
pnpm docs:build          # build the site into apps/docs/dist/site, and check its links
pnpm docs:bases          # build it for two paths in turn: neither may keep the other's addresses
pnpm docs:reference      # write the guide's reference pages from the code
pnpm docs:reference:check # fail when those pages are out of date
pnpm docs:pictures       # make the guide's pictures from the served app
pnpm walkthroughs        # build, serve on an empty data directory, and walk every screen with --strict
pnpm several-servers     # real server processes on one PostgreSQL: the limit, takeovers, a suspension, memory
pnpm measure             # what each screen costs and how long it takes on a large installation, as one table
pnpm measure:statements  # what the rules about values cost each engine's statements, beside plain ones
pnpm vendor:herceg       # rebuild vendor/ from a Herceg checkout
pnpm --filter @novi/query test    # one package's tests
```

Keep this list in step with `package.json`.

## Code

- **TypeScript that Node runs as it is.** No enums, namespaces, parameter
  properties, or decorators (`erasableSyntaxOnly`). Relative imports end in
  `.ts` or `.tsx`. Types are imported with `import type`.
- **Packages export their source** (`"exports": "./src/index.ts"`); there
  is no build step for packages. Node runs the server's TypeScript as it
  is; the web app is built by Vite, and the image ships the server bundled
  ([docs/architecture.md](docs/architecture.md#the-image)). So a module of
  the server's names what stands beside it with
  `new URL("./name.ts", import.meta.url)`, the name written out, and nothing
  else: the build follows it, and refuses what it cannot follow.
- **Contracts are zod schemas in `core`.** Infer types from them. Anything
  that crosses a package or the network is parsed at the boundary, and
  stored documents carry a `version`; an unknown version is refused, not
  guessed at.
- **Errors are `NoviError`s with a code** (`core/src/errors.ts`). Messages
  are written for the person using the app: what went wrong, and what to do.
- **No `any`.** Use `unknown` and narrow. No non-null assertions on values
  that come from outside the function.
- **Registries are instances** passed to what needs them, not module-level
  singletons, so tests and plugins can make their own.
- **Adding one is its own files and one registration.** A data source
  engine, a chart type, a function, a sign-in provider: each is added
  without editing shared code. No engine's or chart's id appears outside
  its own files; what it needs, it declares, and shared code reads that
  generically (a function's is `FunctionDef`). If adding one makes you
  edit a shared file beyond its registration, fix the shared code so the
  next one does not.
- **Comments say what a reader cannot see**: why, units, invariants, what a
  caller must do. Exported functions and types have a doc comment. No
  history ("was", "no longer", "new"), no references to tasks or reviews.
- **Names**: say what a thing is in the product's words (data source,
  table, field, question, dashboard, collection, group, grant, row policy).
- **Dependencies**: add one only when it clearly earns its place, to the
  package that uses it. One that only some installations need (a driver's, a
  sign-in protocol's) is imported where it is first used, never at a start.
  Versions shared by packages go in the catalog in
  `pnpm-workspace.yaml`. Read a library's current documentation before
  writing code against it (Context7 if you have it; otherwise the README
  and types in `node_modules`); do not code from memory.

## Security rules

These hold everywhere; a change that breaks one is wrong even if tests pass.

- Every value in SQL is a bound parameter. Every identifier is quoted by
  the dialect. No string concatenation of user input into SQL, ever.
- Every route that returns or changes data asks the access module first
  (`apps/server/src/access`). Routes never test roles or groups themselves.
  A path that cannot decide refuses.
- Every query that reads a data source goes through the query pipeline:
  field values, drill-through, previews, and downloads included.
- Secrets (connection passwords, provider secrets, tokens) are encrypted at
  rest, never returned by the API after saving, and never logged. One is
  given again: the address of a public link that works, by one route, to
  whoever may make and stop links, and recorded in Activity each time
  ([Public links](docs/architecture.md#public-links)). Logs do not contain
  SQL parameters or result rows.
- Text from a database or a user is rendered as text. Links are limited to
  `http`, `https`, and `mailto`.

## Web app rules

These hold on every screen; each was a real defect found in review.

- **A draft carries the revision it was started from.** When the page
  reads the thing again in the background, a draft with unsaved changes
  keeps its own revision, so saving meets the server's conflict instead of
  overwriting someone else's change.
- **What is on screen is the answer to what the page says.** An answer is
  kept with the request that produced it; one that is out of date is shown
  as out of date and takes no clicks; a request nobody is waiting for is
  stopped and its answer disowned.
- **What was confirmed is what is done.** A request acts on what was sent,
  not on what a form holds when the answer comes; leaving a screen ends
  what was pending.
- **One save at a time for one thing**, each owning its own progress and
  error, so a late answer cannot undo a newer change or leave Retry dead.
  An edit that failed to save survives closing its row.
- **Escape drops an edit and never saves it.** A button that shows it is
  working does nothing when activated again.
- **Values travel exactly.** A number is text unless it is known to fit a
  JavaScript number; text keeps its blanks; a range of instants keeps its
  ends; editing one property of a thing keeps the others.
- **Query knowledge is not rewritten in the web app**: which columns a
  person may choose, when two columns are the same, time arithmetic, and
  what an engine supports come from `packages/query` and `packages/core`.
- **Fakes are as strict as the server.** A fake API in a test refuses what
  the server refuses (a stale revision, a missing permission) and can
  answer late, fail, and answer out of order.

## Tests

- Tests live in each package's `test/` directory, named `*.test.ts`, and
  run with Vitest.
- Test behavior through public functions and routes, not internals.
- Compiler tests assert the SQL **and** run it on the embedded engines.
- Access tests are tables of who, what, and the expected answer, including
  the cases that must be refused.
- A bug fix comes with the test that would have caught it.
- A test is kept for a mistake in Novi's code that it alone would notice.
  Write none that cannot fail, that repeats what the types prove or what
  another test fails with too, that tries a library or a test's own fake
  instead of Novi, or that says a removed feature is gone. A table has a
  row for each path through the code, not for each value. Data is as large
  as the limit it crosses needs, and an engine's own rules are tried on
  that engine: what does not depend on the engine is tried on one.
- A suite fails for a fault, never for a busy machine. How long a test may
  take is said once, in its package's Vitest configuration: a limit only a
  test that hangs reaches. A test gives itself none, waits for what it
  expects and not for a time it takes to be enough, and asserts how often
  something was done, not how long it took.
- This machine has no Docker and no database servers. Tests use embedded
  engines (SQLite, DuckDB, PGlite), and a server engine's own binaries
  where it has them, started by the tests on a port of their own:
  PostgreSQL's from `NOVI_TEST_POSTGRES` or the installation Homebrew or
  the system has (`brew install postgresql@17`), unless
  `NOVI_TEST_POSTGRES_URL` names a server to use
  ([how](docs/running.md#postgresql)); ClickHouse's single file is looked
  for in `tmp/engines/` of the main checkout or at the path in
  `NOVI_TEST_CLICKHOUSE`, and MariaDB's unpacked installation in
  `tmp/engines/mariadb` or at `NOVI_TEST_MARIADB`
  ([how to unpack one](docs/running.md#mysql-and-mariadb)); their tests
  skip without them. MySQL's run only against a server named by
  `NOVI_TEST_MYSQL_URL`, and SQL Server's against one named by
  `NOVI_TEST_SQLSERVER_URL`, with stand-ins for it otherwise. Say plainly in your report what was not
  exercised against a live server, and which tests were skipped.
- Several servers sharing a source's limit are tested on PGlite, where
  statements can be held between two steps of a server
  (`apps/server/test/support/stage.ts`), and on the PostgreSQL server,
  where connections really interleave. A test that waits on a clock holds
  what matters in counts (rounds, heartbeats), not in seconds, so a busy
  machine slows it without failing it. What only real processes show is
  checked by `pnpm several-servers` (`scripts/several-servers.mjs`): the
  limit across three processes, taking over a statement from a server
  stopped and one killed, a server suspended for 15 seconds, cache
  lifetime changes against replaced results, a synced source's sync
  taken over from a server suspended just before publishing, and from one
  suspended after publishing, before reading the copy's tables, copies
  made on each server's own disk while one is suspended between passes and
  suspended, within its job's lease and past it, or killed as it puts a
  finished one in the shared folder, and a
  question over two data sources whose server is stopped while an input
  runs (another takes it over) and while it combines, a server with a
  1 GB heap answering sixteen wide results at once, a statement sent
  back for room run at most twice, and what its run learned read by the
  server that takes it over from one killed. It also checks subscription
  handoffs through process stops, a crossed due time, unanswered relay
  acceptance and the shared minute limit. `--only <names>` runs some of its checks
  and `--lanes <n>` that many at the same time (four, unless it says). Run it after a change to how servers
  share a source's limit, statements, results, a synced source's copy,
  a question over several data sources, or what a result holds in memory.
- The web app is checked as it is served, not only in the dev server, which
  sends no content security policy and serves unbuilt code:
  `pnpm walkthroughs` builds it, starts servers on empty data
  directories, and runs every walkthrough in `apps/web/scripts/walkthroughs/`
  with `--strict` on those new installations, four of them at a time
  (`--lanes <n>`), from the source or, with `--shipped`, from the folder the
  image ships, as GitHub does, which starts the source once too: in the light theme, and in the dark one too where what
  it checks differs there (`--themes light,dark` for everything in both,
  `--together` for both at once; `--only <names>` for some). A walkthrough passes on a new
  installation with only those it `needs` before it, whichever others
  its installation has walked. A
  walkthrough added there is added to the list in
  `scripts/walkthroughs.mjs`; one of an engine or a synced source, to that
  source's file in `sources/` beside it.
- GitHub runs the checks, every package's tests, and the walkthroughs at
  each push (`.github/workflows/tests.yaml`), on Linux and x86-64: the
  tests in parts side by side, with the runner's PostgreSQL 16 and the
  ClickHouse, MariaDB, and InfluxDB of `.github/engines.sh`, and MySQL's
  and SQL Server's on servers of theirs, the oldest version Novi takes and
  the newest of each. On those it runs the blocks whose name names the
  engine: a test that needs one of these servers is in such a block. It
  builds the image too, and starts it until it is healthy. It
  does not run `pnpm several-servers`.
- A walkthrough is for what only the served app in a real browser shows: the
  content security policy, layout and focus as a browser gives them, a real
  engine or provider, a whole path across pages. What a package's tests
  hold is not walked again, and a state is not walked for its picture
  alone. It waits for what it expects (`expect=`, `until=`, `settle`) or
  holds a request until it lets it go (`api-hold=`, `online=`); a fixed
  `wait=` stands only where the check is that nothing happens. It is walked
  at one size, and at a phone's only for what differs there; one whose
  checks differ by theme says so in its `themes`.

## Documentation

- Docs describe what exists and what is planned. No history, no "previously",
  no references to conversations, tasks, or reviews.
- Short sections, tables, lists, and examples. One home per topic; link to
  it from elsewhere.
- When behavior changes, the doc that describes it changes in the same
  commit.
- `docs/guide` and `docs/running.md` name the app's controls as its screens
  do: bold is a control's own name, or a sentence that begins a list item
  or a paragraph.
- A page of the guide answers one question, and is on the site once
  `apps/docs/src/map.ts` lists it, as a `##` section of `running.md` or
  `extending.md` is; a `###` under "Connecting data sources" is on the site
  once it is written. `apps/docs/screens.json` names the page of each screen
  of the app: one of the things a screen lists (`/admin/groups/$id`) is
  explained by that screen's page, and any other new route needs its line.
- `docs/guide/reference` is written by `pnpm docs:reference` from the code;
  what an environment variable is for is in `scripts/docs/settings.mjs`.
- `@novi/docs`'s tests hold every document to the repository: links and
  anchors, commands, environment variables, the names of controls, and the
  pictures. What they cannot tell is written at the top of
  `apps/docs/test/documents.test.ts`.

## Herceg

Herceg is not on npm yet. `vendor/` holds tarballs of `herceg` and
`@herceg/react` packed from a checkout by `pnpm vendor:herceg`, without
their source and source maps;
`vendor/herceg.json` records the commit. Its documentation is in the
checkout (`docs/README.md` indexes it), by default at `../Herceg`.

- Read Herceg's guides before using an API; do not guess its options.
- Never edit the Herceg checkout from Novi work. If Herceg lacks something,
  work within what it has and report the gap.

## Working in this repository

- Work on a branch in your own worktree. Commit there in small, coherent
  commits with messages that say what changed and why. Do not push.
- Commit messages and code carry no AI attribution: no `Co-Authored-By`
  trailers, no "Generated with" lines.
- Do not start sub-agents, delegated tasks, or workflows.
- Stop only processes you started, by PID. Never `pkill` by name.
- Disk space is short: no large downloads, no Docker images, and clean up
  temporary files you create outside `tmp/`.
- Stay inside the paths your task names. If you need a change elsewhere
  (a contract in `core`, a shared setting), make the smallest one that
  works, and call it out in your report.
- Before you finish: `pnpm typecheck`, `pnpm lint`, and your package's
  tests pass, and `pnpm boundaries` passes; for a change to the web app,
  `pnpm walkthroughs` passes too.
- Report what you built, what you verified and how, what you did not
  verify, and what you would do next. Do not claim a behavior you did not
  run.
