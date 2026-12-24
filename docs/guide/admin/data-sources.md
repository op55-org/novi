# Connect a data source

A data source is a database Novi reads. You need its address, its name, and
an account that can only read.

1. **Admin**, then **Data sources**, then **Add a data source**.
2. Choose the kind of database.
3. Give it a **Name**: what people will see, such as Shop.
4. Fill in how to reach it. What each field means, and the account to make,
   is on the page of that kind (below).
5. Choose who may use it.
6. **Connect** tests the connection, saves it, and starts to read the list
   of tables.

| Kind | Page |
| --- | --- |
| PostgreSQL | [PostgreSQL](../../running.md#postgresql) |
| MySQL, MariaDB | [MySQL and MariaDB](../../running.md#mysql-and-mariadb) |
| SQLite | [SQLite](../../running.md#sqlite) |
| DuckDB, and Parquet, CSV, or JSON files on the server | [DuckDB](../../running.md#duckdb) |
| ClickHouse | [ClickHouse](../../running.md#clickhouse) |
| Amazon Redshift | [Amazon Redshift](../../running.md#amazon-redshift) |
| InfluxDB 3 | [InfluxDB](../../running.md#influxdb) |
| Azure DevOps Boards | [Azure DevOps Boards](../../running.md#azure-devops-boards) |
| Amazon DynamoDB | [Amazon DynamoDB](../../running.md#amazon-dynamodb) |
| Files people upload | [Uploaded files](../../running.md#uploaded-files) |

If the test fails, the page says why. When the database cannot be reached
yet, **Connect anyway** saves the settings all the same.

## Who may use it

| Choice | Means |
| --- | --- |
| **Everyone can build questions** | Everyone may ask their own. |
| **Everyone can see saved questions** | Everyone may see what others built on it. |
| **Administrators only** | No one else, until you give a group [access](permissions.md). |

## Settings worth a look

| Setting | Means |
| --- | --- |
| **Database time zone** | The zone of times stored without one. A wrong one moves every chart by some hours. |
| **Sync tables and fields** | How often Novi reads the list of tables and columns. It reads no rows. |
| **Sample tables after each sync** | Reads up to 10,000 rows of each table, to offer lists of values and good bins. Off at first where a query costs money. |

How many questions run on it at once, and how long answers are kept to be
served again, are set [through the API](../../running.md#with-postgresql).

## Sync

New tables and columns appear at the next sync. **Sync now** does it at
once. The page says when the last one ran and, if it failed, why. A table
that is gone from the database is no longer offered; questions on it fail
until it is back. The first sync ends before its tables appear.

## Synced sources

Azure DevOps Boards and Amazon DynamoDB cannot answer questions as a
database does, so Novi keeps a copy and asks that. An answer is as fresh as
the last sync, and says so: "Data as of". **Start the copy over**, in the
source's menu, reads everything again.

## When a kind is missing

**Not available on this server** beside a data source means the server does
not have its engine any more. Its settings cannot be changed and its questions do not
run until whoever runs Novi adds it back.

## Remove one

**Remove data source**, in its menu. Questions on it stop working, and what
you wrote about its tables and who may see them is gone. It cannot be
undone, so Novi asks you to type its name.
