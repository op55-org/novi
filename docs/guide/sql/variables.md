# Add variables to a query

Write `{{discount}}` in a query and a control named Discount appears above
the answer. Its settings are under **Variables**, beside the editor. The
editor marks what it reads as a variable. One inside quotes or a comment is
not marked, and is sent as text: write `= {{status}}`, never
`= '{{status}}'`.

```sql
SELECT channel, sum(total) AS revenue
FROM orders
WHERE status = 'Completed'
  AND {{created}}
  [[AND discount > {{discount}}]]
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
empty. `[[AND discount > {{discount}}]]` is dropped until someone gives a
discount.

- A part with several variables is kept only when every one has a value.
- Double brackets with no variable between them are the query's own, and
  stay. The editor marks the ones it reads as such a part.
- For a nested list with a variable in it, leave a blank between the
  brackets, so that it is not read as one: `[ [{{a}}, 2] ]`.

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

Type a value in a control and press Enter. **Run** and saving also take what
is typed. Where a value is missing, the page says which one and marks
its control.

## What it starts with

Save a question for the first time, or as a new one, and each variable that
has a value and no **Default** starts with that value: the dialog says
"Status starts as Completed". Clear the box to leave it without one; the
question then asks whoever opens it. When you save changes, only variables
you have added since are given a default.

Values are sent apart from the text, never written into it, so what someone
types cannot change the query.

## On a dashboard

[A dashboard's filter](../dashboards/filters.md) connects to a variable of
the same type. Where people may choose several values, the variable has to
take several too, and a field filter has to have the same **Condition**.

A variable that needs a value has to get one: connect a filter to it, or
give it a **Default**. Until then its card says that the value is missing.

A filter someone cleared stays clear: the variable's **Default** does not
come back. It counts only for a filter nobody has set.
