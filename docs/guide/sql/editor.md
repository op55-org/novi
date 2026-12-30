# Write a question in SQL

Choose **New**, then **SQL query**. It is there if you
[may write SQL](../admin/permissions.md#sql) on a data source.

1. Choose the **Data source**.
2. Write the query. Names of tables and columns are completed as you type.
   **Tables** lists them beside the editor.
3. Choose **Run**, or press Control+Enter, or Command+Enter on a Mac. With
   part of the text selected, only that part runs. **Run** always asks the
   database, never [an answer kept](../questions/read-an-answer.md#how-old-a-number-may-be).
4. The answer is drawn as the chart that suits it, or as a table.
   [Choose another](../questions/charts.md) above it.
5. **Save** it. It goes on dashboards, is shared, and is downloaded like
   any other.

```sql
SELECT channel, count(*) AS orders, sum(total) AS revenue
FROM orders
WHERE status = 'Completed'
GROUP BY channel
ORDER BY revenue DESC
```

## What it may hold

- One statement, in the data source's own SQL: the tables and functions that
  Novi's account there may use. Some engines are held to less: a DuckDB or
  SQLite source reads no other file, whatever the function.
- Reading only. A statement that writes is refused
  ([how, for each engine](../reference/engines.md#how-each-is-kept-to-reading-and-stopped)).
- Where a source takes more than one language, **Language** chooses: InfluxDB
  takes SQL and InfluxQL.
- [Variables](variables.md), `{{name}}`, which people fill in above the
  answer.

The row limit and time limit are [those of any question](../questions/read-an-answer.md#limits).

## When it fails

Novi marks what it can tell before running, such as a bracket left open,
under **Problems**. A mistake in the SQL comes back in the database's own
words, with a link to the place it names.

## With the keyboard

Tab takes the completion offered, and otherwise indents. To leave the
editor, press Escape and then Tab.

## Who sees what

SQL can read any table of its data source. So it opens to whoever
[can see saved questions](../admin/permissions.md#sql) on the whole data
source, from one group, with no table kept from that group and no limit on
rows. Access to each of its tables, one by one, is not enough. Writing it
takes more. Someone who sees
the answer but may not change it can read the query: **More**, then **View
the SQL**.

[Who can open it](../share/who-sees-what.md) follows its collection, as for
any question.
