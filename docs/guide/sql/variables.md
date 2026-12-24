# Add variables to a query

Write `{{status}}` in a query and a control named Status appears above the
answer. Its settings are under **Variables**, beside the editor.

```sql
SELECT channel, sum(total) AS revenue
FROM orders
WHERE {{created}}
  [[AND status = {{status}}]]
GROUP BY channel
```

## Two kinds

| Kind | Write | It becomes |
| --- | --- | --- |
| **Value** | `status = {{status}}` | One value, or a list when **Several values** is on: `status IN ({{status}})` |
| **Field filter** | `WHERE {{created}}`, with no column or `=` | The whole condition, on the column you choose under **Field** |

Use a field filter for dates and for columns with a list of values: people
get a calendar or the values to choose from, and with nothing chosen the
condition lets every row through.

## Leave a part out

Put double square brackets around what should go when its variable is
empty. `[[AND status = {{status}}]]` is dropped until someone chooses a
status.

For a nested list with a variable in it, leave a blank between the
brackets, so that it is not read as such a part: `[ [{{a}}, 2] ]`.

## Settings

| Setting | Means |
| --- | --- |
| **Label** | What the control is called. |
| **Type** | **Text**, **Number**, **Date**, or **Yes or no**. |
| **Field** | For a field filter, the column it filters. |
| **Its table in the SQL** | For a field filter, the name the query gives the table, when it has an alias. |
| **Condition** | For a field filter, how it compares. |
| **Several values** | More than one may be chosen. |
| **Required** | The query does not run without a value. |
| **Default** | The value when nobody chose one. |

Values are sent apart from the text, never written into it, so what someone
types cannot change the query.

## On a dashboard

[A dashboard's filter](../dashboards/filters.md) connects to a value of the
same type, and to a field filter as it does to the column itself.
