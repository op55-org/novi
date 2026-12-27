# Novi

Self-hosted business intelligence. Connect your databases, ask questions
without SQL or with it, chart the answers with
[Herceg](https://github.com/op55-org/herceg), and share dashboards with the
people who should see them.

Novi is before its first release. [The roadmap](docs/roadmap.md) says what
is planned and in what order.

## What is in it

| | |
| --- | --- |
| Data sources | PostgreSQL, MySQL, MariaDB, SQLite, DuckDB, ClickHouse, Amazon Redshift, InfluxDB 3 (SQL and InfluxQL), and, experimental, Databricks SQL, Snowflake, Google BigQuery, Trino, Amazon Athena, and SQL Server with Azure SQL Database, which are written and not yet run against their services. Azure DevOps Boards and Amazon DynamoDB as synced sources: Novi keeps a copy and queries it like any table. Delimited text can be uploaded and asked about as a table. |
| Questions | A question is built as a sentence: a table, filters, summaries, groupings, joins, columns by formula, questions built on other questions. A join may read another data source's table or saved question; Novi combines the two on its server, under a cap on what goes in. Or written in SQL, with variables. |
| Charts | Table, pivot, number, trend, progress, gauge, line, area, bar, row, combined, waterfall, calendar, timeline, before and after, scatter, histogram, box plot, violin, density, candlestick, heat map, pie, funnel, radar, Sankey, network, tree, sunburst, treemap, map of points, and map of countries. A click on a chart opens the rows behind it. |
| Dashboards | Cards on a grid with tabs, text, and filters wired to cards. A click on a card sets a filter; a dashboard can refresh by itself. |
| Sharing | A question or a dashboard can be sent by email on a schedule, and published at an address anyone can open. |
| Access | People, groups, and collections. Access to content by collection and to data by table, with row policies that say which rows a group may read. Sign-in by password, OpenID Connect, SAML, a directory (LDAP), or a trusted proxy's header. |
| Agents | An MCP endpoint (`/mcp`). A chat app connects by its address, once its person signs in and allows it; anything else, with a personal access token. An agent reads what its person may read, and what it makes arrives as a draft the person opens and saves. |
| Large data | Every result is bounded, each data source has a limit on statements at once that several servers share, and results can be kept and shared for as long as you set. A table past its row limit reads on from the database as it is scrolled, sorted and totalled there. |

## Run it

Node 22.18 or later and pnpm 12.

```sh
pnpm install
pnpm build
pnpm start
```

Novi is then at <http://localhost:3000> and prints a link that sets up the
first administrator. It keeps everything in one folder (`apps/server/.novi`)
and comes with a sample data source. [Running Novi](docs/running.md) covers
Docker, PostgreSQL as the application database, single sign-on, proxies,
upgrades, and backups. [The guide](docs/guide/README.md) is for the people
who then use Novi.

## Work on it

```sh
pnpm dev          # the server on :3000 and the web app on :5173, both reloading
pnpm test         # every package's tests
```

| Read | For |
| --- | --- |
| [AGENTS.md](AGENTS.md) | The layout, the commands, and the rules for code, security, tests, and documentation. |
| [docs/architecture.md](docs/architecture.md) | How Novi is built and why. |
| [docs/design.md](docs/design.md) | How the web app looks and speaks. |
| [docs/extending.md](docs/extending.md) | Adding a chart type, a data source engine, a synced source, a function, a sign-in provider, a channel, or a tool for agents, in Novi or in a build of one's own. |

## Security

Report a vulnerability privately, as [the security policy](SECURITY.md) says.

## License

[Apache-2.0](LICENSE).
