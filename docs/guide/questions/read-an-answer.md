# Read an answer

Under every answer, a line says how much of it you see and when it was
worked out.

| It says | It means |
| --- | --- |
| A number of rows | All of the answer is here. |
| Showing the first 2,000 rows. | There are more. Scroll a table for the rest, or [download it](download.md). Better: summarize or filter. |
| **Ran 5 minutes ago** | The database answered this then. |
| **From the cache, computed 5 minutes ago** | Someone asked the same shortly before, and this is that answer. Data sources keep answers only where an administrator [set how long](../../running.md#with-postgresql). **Refresh** asks the database again. |
| Data as of a time | The data is a copy, taken then. [Synced sources](../admin/data-sources.md#synced-sources) work so. |
| **Stopped: this answer is from before your last change.** | You stopped the run. **Run** starts it again. |

## While it runs

A question that is waiting says what for: **Waiting for other questions to
finish** is a queue in Novi, **Running in the database** is the database at
work. **Cancel** stops both.

## Limits

| What | Limit |
| --- | --- |
| Rows on the page | 2,000. A **Row limit** of the question's own raises it, up to 10,000. |
| Time in the database | 5 minutes, unless whoever runs Novi [set another](../reference/settings.md) |
| One person's questions at once | 4. The rest wait their turn. |

A chart drawn from the first 2,000 rows of many shows only those. The
notice under it says so. Group by something with fewer values, or filter.

## Large tables

A table, and a pivot, read on as you scroll, however many rows there are.
Sorting by a heading and **Totals row** then work over every row, in the
database. A question [over two data sources](more-data.md#two-data-sources-in-one-question)
does not read on: it shows what its row limit gives.

To copy a cell, focus it and press Control+C, or Command+C on a Mac.
