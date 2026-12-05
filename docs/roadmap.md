# Roadmap

What is planned, in order. [Architecture](architecture.md) describes the
design these milestones build.

## First release

Work proceeds as slices that each leave something a person can use, not as
layers finished one at a time.

| Slice | A person can |
| --- | --- |
| 1. Sign in and connect | Set up the first administrator, sign in, add a SQLite, DuckDB, or PostgreSQL data source, and browse its tables. A sample data source is there from the start. |
| 2. Ask and chart | Build a question as a sentence (table, filters, summaries, groupings, sorting), see it as a table, a number, a line, or a bar, and save it to a collection. |
| 3. Dashboards | Put questions on a dashboard, arrange them, add text, and add filters wired to cards. |
| 4. SQL | Write SQL with parameters, chart it, and use it on dashboards. |
| 5. Share safely | Invite people, make groups, grant content and data access, write row policies, and turn on OpenID Connect. |
| 6. Breadth | The rest of the chart types; MySQL; joins, custom columns, and questions built on questions in the builder; drill-through and cross-filtering; time ranges and auto-refresh. |
| 7. Run it | Docker image, compose file, AWS templates, backup and restore, the data model and settings screens. |

## After the first release

| Area | Planned |
| --- | --- |
| Engines | ClickHouse, SQL Server, BigQuery, Snowflake, Trino, Athena, Redshift, Databricks; Prometheus and Elasticsearch as native-only sources. |
| Semantic layer | Models (curated tables built from questions) and metrics (named aggregations) reusable in the builder. |
| Large tables | Tables and pivots that sort, filter, and group in the database through Herceg's remote grid. |
| Sharing | Public links; signed embedding in other sites; PDF and PNG export of dashboards. |
| Subscriptions and alerts | Dashboards by email or Slack on a schedule; alerts when a question's result crosses a threshold. |
| Identity | SAML, LDAP, proxy-header sign-in, SCIM provisioning, API keys. |
| Content | Version history and restore; verified content; search across descriptions and SQL. |
| Operations | Redis cache; usage analytics dashboards; dashboards and questions as files for version control. |
| Extensions | Loading third-party drivers and visualizations from packages named in configuration. |
| Languages | Translations of the interface. |
