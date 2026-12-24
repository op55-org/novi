# Name and tidy tables

**Admin**, then **Data model**, is where tables and columns get the names
people use. Choose a data source, then a table. Each change is saved as you
make it, and never touches the database.

| Change | Where | Effect |
| --- | --- | --- |
| **Display name** | Table or field | What people see everywhere. |
| **Description** | Table or field | A table's is shown where people choose it. A field's is kept here, and [agents](../../running.md#agents) that may read rows read both. |
| **People see this table** | Table | Off leaves it out of lists. |
| **Shown**, **Only in details**, **Hidden** | Field | Whether it is offered. **Only in details** leaves it out of a table's first columns. |
| **Meaning** | Field | What it holds: a category, a currency amount, a latitude. Charts and filters follow it: a latitude and a longitude give a map. |
| **Points to** | Field | The table and key it leads to. Columns of that table are then [offered without a join](../questions/more-data.md). |
| **Write numbers as**, **Write times as** | Field | Its format wherever it appears: currency, percent, decimal places. |
| **Times stored as** | Field | How a number or text holds a time. |

Hiding tidies. It protects nothing: anyone who may query a table can read
all its fields. To keep data from someone, use
[Permissions](permissions.md).

**Edited** marks what you changed. **Put back** returns it to what the
database says. A sync never overwrites an edit. If someone changed the same
field meanwhile, your edit stays beside theirs: **Save my change**, or
**Keep what was saved**.

## Links between tables

Most databases declare them, and Novi reads those. Where one is missing,
open the field and choose under **Points to**: the table, then its key. Only
keys whose stored values can match exactly are offered. Choose one with a
different value in each row, or answers repeat rows.

**Links to fix (2)** counts links that cannot be used, such as one to a table
that is gone. Open the field marked **Check link** to see why. Choose
another key, or **Clear link**.

## Times

Change **Times stored as** only when Novi has it wrong.

| Choice | Example |
| --- | --- |
| **A moment, with its time zone** | 2026-03-01 14:30:00+01:00 |
| **A date and time, without a zone** | 2026-03-01 14:30:00, read in the data source's time zone |
| **A calendar day** | 2026-03-01 |
| **Text in ISO 8601 form** | "2026-03-01T14:30:00Z" |
| **Seconds since 1970** | 1772371800 |
| **Milliseconds since 1970** | 1772371800000 |
| **It does not hold times** | A number or text that only looks like one |

## Sample

A field shows what Novi learned from its last sample: how many different
values, how many are missing, the smallest and largest. "All 1,200 rows"
means the sample was the whole table. Otherwise it is a hint. Whether
samples are taken is [the data source's setting](data-sources.md#settings-worth-a-look).
