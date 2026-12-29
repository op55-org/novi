# Read an answer

Under every answer, a line says how much of it you see and when it was
worked out.

| It says | It means |
| --- | --- |
| A number of rows | All of the answer is here. |
| "Showing the first 2,000 rows", or "2,000 of about 30,000 rows, in no particular order" | There are more. A [table](#large-tables) usually reads on, and a [download](download.md) holds many more, up to a limit of its own. Better: summarize or filter. |
| **Ran 5 minutes ago** | The database answered this then. |
| **From the cache, computed 5 minutes ago** | Someone asked the same shortly before, and this is that answer. Databases keep answers only where an administrator [set how long](../../running.md#settings-of-one-data-source). **Refresh** asks the database again. |
| Data as of a time | The data is a copy, taken then. [Synced sources](../admin/data-sources.md#synced-sources) work so. The answer itself may have been worked out before: Novi keeps an answer until the next copy, since the copy would give the same. |
| **Stopped: this answer is from before your last change.** | You stopped the run. The older answer is dimmed and takes no clicks. **Run** starts it again. |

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
read. Where rows or totals were kept from before, it adds "computed since"
and the time of the oldest. **Refresh** starts again, with rows added since
and new columns across.

Reading on needs an order to follow, so some tables stop, and say why:

| The table | Do |
| --- | --- |
| Has rows in no particular order | Choose a heading to sort by. |
| Has a **Row limit** of the question's own, and no sort | Sort the question, or take the limit away. |
| Has many rows that are alike in all it is sorted by | Add a column that tells them apart, or summarize. |
| Is of a question [over two data sources](more-data.md#two-data-sources-in-one-question), or in a language other than SQL | Nothing: it shows its first rows. Filter to see others. |

To copy a cell, focus it and press Control+C, or Command+C on a Mac.
