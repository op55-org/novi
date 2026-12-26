# Roadmap

What is planned, in order. [Architecture](architecture.md) describes the
design this work builds.

## First release

Work proceeds as slices that each leave something a person can use, not as
layers finished one at a time.

| Slice | A person can |
| --- | --- |
| 1. Sign in and connect | Set up the first administrator, sign in, add a SQLite, DuckDB, or PostgreSQL data source, browse its tables, or [upload delimited text](architecture.md#uploaded-files). A sample data source is there from the start. |
| 2. Ask and chart | Build a question as a sentence (table, filters, summaries, groupings, sorting), see it as a table, a number, a line, or a bar, and save it to a collection. |
| 3. Dashboards | Put questions on a dashboard, arrange them, add text, and add filters wired to cards. |
| 4. SQL | Write SQL with parameters, chart it, and use it on dashboards. |
| 5. Share safely | Invite people, make groups, grant content and data access, write row policies, and turn on single sign-on. |
| 6. Breadth | The rest of the chart types; MySQL; joins, custom columns, and questions built on questions in the builder; joins of a table or saved question of another data source, combined on the server under a cap ([Questions over several data sources](architecture.md#questions-over-several-data-sources)); drill-through and cross-filtering; time ranges and auto-refresh. |
| 7. Warehouses | Connect ClickHouse, Amazon Redshift, and InfluxDB, and work on tables of billions of rows: the first-release rules of [Large data](architecture.md#large-data), proved as it describes, and a table that reads on past its row limit, sorted and totalled in the database, and grouped there ([Large tables](architecture.md#large-tables)). |
| 8. Run it | Docker image, compose file, AWS templates, backup and restore, the data model and settings screens. |
| 9. Send and publish | Send a question or a dashboard by email on a schedule ([Subscriptions](architecture.md#subscriptions)), and publish one at an address anyone can open ([Public links](architecture.md#public-links)). |

## After the first release

| Area | Planned |
| --- | --- |
| Engines | Trino, Amazon Athena, Databricks, Snowflake, Google BigQuery, SQL Server, and Azure SQL Database are written and wait for servers, accounts, and a warehouse to run against; Windows and Microsoft Entra sign-in for SQL Server; Athena signing in with a role; suggestions of Databricks' catalogs. signing in to BigQuery without a key; structured queries on InfluxDB 1 and 2; Prometheus and Elasticsearch as native-only sources. |
| Synced sources | Azure DevOps Boards and Amazon DynamoDB tried against the real services; DynamoDB exports to S3 for tables too large to scan at each sync; Jira; workbook sheets. See [Synced sources](architecture.md#synced-sources). |
| Large data | Summary tables that answer covered questions without reading the table, first those a warehouse already keeps; scheduled refresh of dashboards; the bytes a run read and a limit on them, where an engine bills by data read. |
| Agents | Novi as its own authorization server for MCP clients (discovery, authorization code with PKCE, registered clients); an assistant in the app whose model each person connects (signing in with ChatGPT, or a key an administrator sets), with what results may hold chosen per model provider. The tools, drafts, personal tokens, and the endpoint exist. See [Agents](architecture.md#agents). |
| Semantic layer | Models (curated tables built from questions) and metrics (named aggregations) reusable in the builder. |
| Large tables | Groups by a time's bucket or a number's bin, including a pivot's keys, several keys down a pivot and measures computed again from their input rows ([Large tables](architecture.md#large-tables)). Also drills on rows read on; reading on in a combined question's table, a public link, and a signed embed; filtering in a table's headers. |
| Sharing | Signed embedding in other sites, PDF and PNG export of dashboards. |
| Subscriptions and alerts | Reports to Slack; alerts when a question's result crosses a threshold. |
| Identity | SCIM provisioning, API keys. |
| Content | Verified content; search across the text of SQL questions (names and descriptions are searched today). |
| Operations | Usage analytics dashboards; dashboards and questions as files for version control. |
| Extensions | Loading third-party drivers and visualizations from packages named in configuration. |
| Languages | Translations of the interface. |
| Documentation | A documentation site for people who use and run Novi, published separately from the app (GitHub Pages), which the app's Help and "Learn more" links open. |
