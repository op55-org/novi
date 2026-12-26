# Database engines

<!-- Written by `pnpm docs:reference` from the code. Change what it is written from, not this page. -->

What Novi does with each engine, as the engine declares it. What to enter
for each, and the account to give it, is under
[Connecting data sources](../../running.md#connecting-data-sources).

## How each is read

| Engine | Written by hand in | Its data is read |
| --- | --- | --- |
| PostgreSQL | SQL | As each question runs |
| MySQL (experimental) | SQL | As each question runs |
| MariaDB | SQL | As each question runs |
| SQLite | SQL | As each question runs |
| DuckDB | SQL | As each question runs |
| ClickHouse | SQL | As each question runs |
| Amazon Redshift (experimental) | SQL | As each question runs |
| Databricks (experimental) | SQL | As each question runs |
| Google BigQuery (experimental) | SQL | As each question runs |
| InfluxDB | SQL and InfluxQL | As each question runs |
| SQL Server (experimental) | SQL | As each question runs |
| Snowflake (experimental) | SQL | As each question runs |
| Trino (experimental) | SQL | As each question runs |
| Amazon Athena (experimental) | SQL | As each question runs |
| Azure DevOps Boards (experimental) | SQL | A copy, every hour unless set, at most every 15 minutes |
| Amazon DynamoDB (experimental) | SQL | A copy, every hour unless set, at most every 15 minutes |
| Uploaded files | SQL | A copy, made when a file is saved |

## What the question builder has on each

A function an engine lacks is not offered on it, in summaries or in
formulas. **Every row of both** keeps the unmatched rows of both sides of a
join.

| Engine | Functions it lacks | Every row of both | Links between tables |
| --- | --- | --- | --- |
| PostgreSQL | `approxDistinct` | Yes | From the database's keys, or set in the data model |
| MySQL | `median`, `percentile` and `approxDistinct` | No | From the database's keys, or set in the data model |
| MariaDB | `median`, `percentile` and `approxDistinct` | No | From the database's keys, or set in the data model |
| SQLite | `median`, `percentile` and `approxDistinct` | Yes | From the database's keys, or set in the data model |
| DuckDB | None | Yes | From the database's keys, or set in the data model |
| ClickHouse | None | Yes | Set in the data model |
| Amazon Redshift | `variance` and `stddev` | Yes | From the database's keys, or set in the data model |
| Databricks | `variance` and `stddev` | Yes | From the database's keys, or set in the data model |
| Google BigQuery | `countDistinct` of JSON, lists, or records, `variance` of floating-point numbers, `stddev` of floating-point numbers and `approxDistinct` of JSON, lists, or records | Yes | From the database's keys, or set in the data model |
| InfluxDB | `variance` and `stddev` | Yes | Set in the data model |
| SQL Server | `median`, `percentile`, `variance`, `stddev` and `approxDistinct` | Yes | From the database's keys, or set in the data model |
| Snowflake | `variance` and `stddev` | Yes | From the database's keys, or set in the data model |
| Trino | `median`, `percentile`, `variance` and `stddev` | Yes | Set in the data model |
| Amazon Athena | `median`, `percentile`, `variance` and `stddev` | Yes | Set in the data model |
| Azure DevOps Boards | None | Yes | From the database's keys, or set in the data model |
| Amazon DynamoDB | None | Yes | From the database's keys, or set in the data model |
| Uploaded files | None | Yes | From the database's keys, or set in the data model |

## How each is kept to reading, and stopped

| Engine | Kept to reading | When a question is stopped |
| --- | --- | --- |
| PostgreSQL | Each statement runs in a read-only transaction | The engine confirms it |
| MySQL | Each statement runs in a read-only transaction | The engine confirms it |
| MariaDB | Each statement runs in a read-only transaction | The engine confirms it |
| SQLite | The connection is opened read-only | The engine confirms it |
| DuckDB | The connection is opened read-only | The engine confirms it |
| ClickHouse | Each statement runs in the engine's read-only mode | The engine confirms it |
| Amazon Redshift | Each statement runs in a read-only transaction | The engine confirms it |
| Databricks | Only by the account it is given | The engine confirms it |
| Google BigQuery | Only by the account it is given | The engine confirms it |
| InfluxDB | Each statement runs in the engine's read-only mode | The connection is closed, and the engine is expected to stop |
| SQL Server | Only by the account it is given | The engine confirms it |
| Snowflake | Only by the account it is given | The engine confirms it |
| Trino | Only by the account it is given | The engine confirms it |
| Amazon Athena | Only by the account it is given | The engine confirms it |
| Azure DevOps Boards | The connection is opened read-only | The engine confirms it |
| Amazon DynamoDB | The connection is opened read-only | The engine confirms it |
| Uploaded files | The connection is opened read-only | The engine confirms it |
