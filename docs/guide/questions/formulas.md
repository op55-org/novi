# Columns and summaries by formula

A formula makes what the lists do not offer. There are two places for one:

- **Column of your own**, from **add** in the sentence: a value for each
  row.
- **Formula**, in the list of summaries: a number over many rows.

Both complete names as you type and mark a mistake where it is. Under the
formula, Novi says what it gives, such as **Gives a number**.

## Write one

| Write | For |
| --- | --- |
| `[Total]` | A column. |
| `[Customer → Country]` or `[Customer -> Country]` | A column of a table this one points to. |
| `12.5`, `"text"`, `true`, `false`, `null` | A value. Text takes double quotes. |
| `date("2026-01-15")`, `datetime("2026-01-15 09:30")` | A day, or a moment. |
| `+ - * /`, `= != < <= > >=`, `and`, `or`, `not` | Arithmetic and conditions. Parentheses group. |
| `name(value, option: value)` | A function. Options are written by name, last. |

[Every function](../reference/functions.md), with what it takes and gives.

## Examples

A column of your own:

| To get | Write |
| --- | --- |
| The price before the discount | `[Total] + coalesce([Discount], 0)` |
| Large and small orders | `case([Total] >= 100, "Large", "Small")` |
| This or that | `[Status] = "Returned" or [Total] = 0` |
| A match that minds capitals | `contains([Customer → Name], "Mc", caseSensitive: true)` |
| Days from signing up to the order | `timeDiff([Customer → Signup date], [Created at], unit: "day")` |

A summary by formula:

| To get | Write |
| --- | --- |
| Average total of an order, of any status | `sum([Total]) / count()` |
| Share of orders returned | `share([Status] = "Returned")` |
| Revenue from the website | `sumIf([Total], [Status] = "Completed" and [Channel] = "Website")` |
| The amount 9 orders in 10 stay under, [where the database can](../reference/engines.md) | `percentile([Total], p: 0.9)` |

Revenue is the total of completed orders, as in
[Your first question](first-question.md). Without the status, the third would
add up cancelled and returned orders too.

## Missing values

- **In a row, missing makes missing.** `[Total] + [Discount]` is missing where
  the discount is. `coalesce([Discount], 0)` gives 0 instead.
- **Over many rows, missing is left out.** `sum([Discount])` adds up the
  discounts there are, and `avg([Discount])` divides by how many there are,
  not by how many orders. Of 2, missing, and 4 the average is 3. For the
  average over all, write `avg(coalesce([Discount], 0))`.
