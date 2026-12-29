# Read an answer

Under every answer, a line says how much of it you see and when it was
worked out.

| It says | It means |
| --- | --- |
| A number of rows | All of the answer is here. |
| "Showing the first 2,000 rows", or "2,000 of about 30,000 rows, in no particular order" | There are more. A [table](#large-tables) usually reads on, and a [download](download.md) holds many more, up to a limit of its own. Better: summarize or filter. |
| **Ran 5 minutes ago** | The database answered this then. |
| **From the cache, computed 3 minutes ago** | Someone asked the same shortly before, and this is that answer. [How old a number may be](#how-old-a-number-may-be) says more. **Refresh** asks the database again. |
| Data as of a time | The data is a copy, taken then: uploaded files and [synced sources](../admin/data-sources.md#synced-sources) work so. When the question ran is said only [where it matters](#how-old-a-number-may-be). |
| **Stopped: this answer is from before your last change.** | You stopped the run. The older answer is dimmed and takes no clicks. **Run** starts it again. |

## How old a number may be

Novi may keep an answer and give it to the next person who asks the same and
may see the same rows, so it is not worked out again. How old it can be when
you get it depends on where the data is:

| The data is | An answer is |
| --- | --- |
| In your database, or in the sample that comes with Novi | At most 5 minutes old, unless an administrator chose otherwise. |
| A copy: uploaded files, and [synced sources](../admin/data-sources.md#synced-sources) | Exactly what the copy holds, and as old as the copy. It is kept until the next one. |
| A copy, asked in SQL, or with the time now in the question | Worked out at most 5 minutes ago, as for a database, unless an administrator chose otherwise; its data is as old as the copy. |

Novi can let an answer go earlier. Then it is worked out again.

- An answer kept from a database says so, and from when: under a question, in
  the corner of a dashboard's card as you point at it, under a table. One
  from a copy says when the copy was taken: "Data as of". A question asked
  in SQL, or with the time now in it, says both where its answer was kept.
- A question over several data sources is as old as its oldest part, and says
  so where any part was kept.
- A page left open grows older. It asks again when you do, or when a
  dashboard [refreshes by itself](../dashboards/read.md#keep-it-current).
- To see the data as it is now, choose **Refresh** there or on the
  dashboard, or **Run** in the SQL editor. A [download](download.md) and an
  [email](../dashboards/subscriptions.md) always ask the database. Of a copy,
  all of these ask the copy: newer data comes with its next sync.
- An administrator sets how long, or turns it off,
  [for each data source](../admin/data-sources.md#settings-worth-a-look).
- A [public page](../share/with-others.md) reuses its answers for as long as
  its link was made to, whatever the data source keeps.

## While it runs

A question that is waiting says what for: **Waiting for other questions to
finish** is a queue in Novi, **Running in the database** is the database at
work. **Cancel** stops both.

Stopping a question that had no answer yet leaves none, with **Run** in its
place.

## Limits

| What | Rule |
| --- | --- |
| Rows not summarized | The answer holds the first of them, as many as the line under it says. The question's own **Row limit** asks for another number, up to the most an answer may hold. |
| Groups, and answers of SQL | The answer holds them all, up to that same most. |
| Size | An answer too large is cut, and says so. |
| Time in the database | A question that takes too long is stopped, and says so. |
| One person's questions at once | A few run together. The rest wait their turn, and one that has waited too long says to try again. |

Size and time are [settings of the server](../reference/settings.md), with
their numbers there.

A chart drawn from the first rows of many shows only those. The notice
under it says so. Group by something with fewer values, or filter.

## Large tables

A table, and a pivot, read on as you scroll, past the rows the answer came
with. A pivot reads on sideways too: "…" stands in a cell until its number
comes. Sorting by a heading and **Totals row** then work over every row, in
the database. The line under it, "Opened" and a time, says when you began to
read. Where rows or totals were kept from before, it says when the oldest
of them was computed. **Refresh** starts again, with rows added since and
new columns across.

Reading on needs an order to follow, so some tables stop, and say why:

| The table | Do |
| --- | --- |
| Has rows in no particular order | Choose a heading to sort by. |
| Has a **Row limit** of the question's own, and no sort | Sort the question, or take the limit away. |
| Has many rows that are alike in all it is sorted by | Add a column that tells them apart, or summarize. |
| Is of a question [over two data sources](more-data.md#two-data-sources-in-one-question), or in a language other than SQL | Nothing: it shows its first rows. Filter to see others. |

To copy a cell, focus it and press Control+C, or Command+C on a Mac.
