# Write a question in SQL

Choose **New**, then **SQL query**. It is there if you may write SQL on a
data source.

1. Choose the **Data source**.
2. Write the query. Names of tables and columns are completed as you type.
   **Tables** lists them beside the editor.
3. Choose **Run**, or press Control+Enter, or Command+Enter on a Mac. With
   part of the text selected, only that part runs.
4. Choose **Chart** above the answer, and [which](../questions/charts.md).
5. **Save** it. It goes on dashboards, is shared, and is downloaded like
   any other.

```sql
SELECT status, count(*) AS orders, sum(total) AS revenue
FROM orders
GROUP BY status
ORDER BY revenue DESC
```

## What it may hold

- One statement, in the data source's own SQL. Any function the database
  has is yours, and the tables Novi's account may read.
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

To write SQL on a data source, a person needs that right on all of it, with
no row policy: SQL can read any table there. Others who may see the
question see its answer, and its SQL under **More**, then **View the
SQL**.
