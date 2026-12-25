# Move between SQL and the builder

| You have | You want | Do |
| --- | --- | --- |
| A question you built | To see its SQL | **More**, then **View the SQL**. It is there if you [may write SQL](../admin/permissions.md#sql) on the data source. Values are listed apart, as they are sent. |
| A question you built | To go on in SQL | **View the SQL**, then **Edit as SQL**. It opens as a new question, and the two are apart from then on. |
| A question in SQL | To group and filter it without SQL | Save and run it, then [start a question from it](../questions/questions-on-questions.md). |

To start a question from one in SQL, you need the right to write SQL on its
data source too. To see the answer, others need what
[any SQL question](editor.md#who-sees-what) needs.

A question built on SQL reads the columns the query gave when it last ran
as saved. After you change them, run the saved question once more.

- Give every column a name of its own: `count(*) AS orders`. Two columns
  with one name cannot be told apart.
- Give its [variables](variables.md) defaults, or leave them optional. The
  question on top has no controls for them.
- The query must be in SQL. A question in InfluxQL cannot be built on.
- A click on a chart of SQL opens nothing. On a question built on it, it
  does.
