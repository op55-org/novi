# Build a question

A question is a sentence. Each part of it opens where it stands: choose a
part to change it, or focus it and press Delete to remove it. The answer
follows every change. **Undo** and **Redo** go back and forth.

![The sentence of a question, one of its parts open to be changed](../pictures/sentence.png)

## Start from data

**New**, then **Question** lists what you may ask about: the tables you
used lately, every table by data source, then saved questions. Type to
search. **Browse data**, in the sidebar, lists the tables too, and one
click there starts a question. The rows it says a table has are the
database's own estimate.

Where you may see saved questions on some data but not build your own, its
tables are not offered, and **Browse data** says so. An administrator can let
your group build questions on it.

### A very large table

A very large table opens on its recent rows: "where Created at is in the
previous 30 days and today". It is a filter like any other. Choose it to
take another period, or remove it to ask about every date, which can take a
while.

- **Show all dates** removes it when nothing is that recent.
- The period moves with the calendar. A question saved with it always reads
  the latest days.
- A saved question, and a card on a dashboard, is never given one.

What counts as large, and the period, are
[settings](../admin/settings.md#large-tables).

## Add to it

**add**, at the end of the sentence, lists every part. While a question has
no name yet, quiet words in it, such as **group by**, add the most common
ones too, but not on a phone.

| Part | What it does | Example |
| --- | --- | --- |
| **Filter** | Keeps the rows that match. | Status is one of Completed, Shipped |
| **Summary** | Turns rows into numbers. | Sum of Total |
| **Grouping** | One number for each value. | By Channel, by month |
| **Sort** | Orders the answer. | Total, **Descending** |
| **Row limit** | Keeps the first rows only. | The first 10 |
| **Data from another table** | [Joins](more-data.md) another table or saved question. | Orders with Customers |
| **Column of your own** | Adds a column [by formula](formulas.md). | `[Total] + [Discount]` |
| **Which columns to show** | Picks and orders a table's columns, while nothing is summarized. | Created at, Total |
| **Filter on the result** | Keeps the groups that match, after summarizing. | Months where the sum is over 10,000 |

The columns a summary or a filter offers include those of the tables
your table points to, where you may see them: on Orders, Customer → Country
is there without a join, because each order names its customer.

## Summaries

| Summary | Gives |
| --- | --- |
| **Count of rows** | How many rows. |
| **Sum**, **Average**, **Minimum**, **Maximum** | Of a column you choose next. |
| **Distinct values** | How many different values a column has. |
| **Median**, **Variance**, **Standard deviation** | Where the database has them ([which do](../reference/engines.md)). |
| **Formula** | Anything else: a ratio, a percentile, a count of some rows ([how](formulas.md)). |

To find one by its column, type the column's name: "total" offers Sum of
Total, Average of Total, and the rest.

A question may have several summaries. Without a grouping, each is one
number.

## Groupings

- For a time, "Automatic" comes first: Novi takes the finest unit that suits
  the period you look at ([how it chooses](#automatic-units-of-time)). To keep
  one unit whatever the period, choose it by name, from Minute to Year; from
  Day for a date, with no time in it.
- A number is grouped into 10, 50, or 100 bins, or **Not binned**, by
  each value. The bins divide the range you filter to and have a round width,
  so there may be one more, or a few less.
- Anything else is grouped by its values, a number that names rows, such as
  an order's, included.

A database that cannot group by a unit or into bins offers the values only.

With two groupings, a line or bar chart draws a series for each value of
the second, and a [pivot table](charts.md) puts one down and one across.

### Automatic units of time

A day is shown by hour, a month by day, and a year by week: at most 100
points, unless the period is longer than a hundred years. Change the period
and the unit follows. Once the answer is there, the sentence says what it came
to: "Created at: Automatic (Week)".

- With no filter on the time, Novi goes by how far the column reaches, where
  it has read the whole table, and by month where it has not. It does not ask
  your database to find out. For a finer chart, filter to a period or choose a
  unit.
- Someone who may see only some of a table's rows is told nothing of the
  rest, so their chart may be by month where a colleague's is by day.
- Choosing a point filters to exactly the hour, day, or week it shows, also
  when the chart later changes to another unit.
- A bin in a filter or a formula, and bins that a later step or another
  question reads, go by the column's whole range. What they select does not
  change with other filters.

## Filters

What a filter offers follows the column:

| Column | Offers first | Then |
| --- | --- | --- |
| Text | Its values, to check | Is none of, contains, starts with, ends with, is empty |
| Number | **From** and **To** | Equal to, more than, less than, is empty |
| Date or time | **Quick periods**, such as **Previous 30 days** | **Between days**, and **Relative to today**, such as the previous 6 weeks |
| Yes or no | **True**, **False** | |

- Several filters must all match. For "this or that", add a
  [column by formula](formulas.md) and filter on it.
- A relative period moves with the calendar: a question saved with
  **This month** shows the current month whenever it is opened.
- Contains, starts with, and ends with ignore capitals. To mind them,
  filter on a [formula](formulas.md#examples) with `caseSensitive: true`.
  Once a filter does, **Match case** is there to change it.

## Save it

**Save** asks for a name and a collection. After that, **Save changes**
saves over it, and **Save as new** keeps both. Until you save, a question
lives in its browser tab, for you alone. Signing out forgets it.
