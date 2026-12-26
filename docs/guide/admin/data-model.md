# Name and tidy tables

**Admin**, then **Data model**, is where tables and columns get the names
people use. Choose a data source, then a table. Each change is saved as you
make it, and never touches the database. The message that confirms one has
**Undo**.

| Change | Where | Effect |
| --- | --- | --- |
| **Display name** | Table or field | What people see everywhere. |
| **Description** | Table or field | A table's is shown where people choose it. A field's is kept here, and [agents](../../running.md#agents) that may read rows read both. |
| **People see this table** | Table | Off leaves it out of lists. |
| **Main time** | Table | The date that says [when a row is from](#main-time). |
| **Shown**, **Only in details**, **Hidden** | Field | **Shown** is offered everywhere. **Only in details** is offered when someone builds a question, and left out of a table's first columns. **Hidden** is neither offered nor shown. |
| **Meaning** | Field | What it holds: a category, a currency amount, a latitude. Charts and filters follow it: a latitude and a longitude give a map. |
| **Points to** | Field | The table and key it leads to. Columns of that table are then [offered without a join](../questions/more-data.md). |
| **Write numbers as**, **Write times as** | Field | Its format wherever it appears: percent, decimal places, or a currency by its three-letter code, such as USD or EUR. |
| **Times stored as** | Field | How a number or text holds a time. |

Hiding tidies. It protects nothing: anyone who may query a table can read
all its fields. To keep data from someone, use
[Permissions](permissions.md).

**Edited** marks what you changed. **Put back** returns it to what the
database says. A sync never overwrites an edit. If someone changed the same
table or field meanwhile, your edit stays beside theirs: **Save my change**, or
**Keep what was saved**.

## Links between tables

Most databases declare them, and Novi reads those. Where one is missing,
open the field and choose under **Points to**: the table, then its key. A
link the database declares, and that works, cannot be changed here.

- **Only keys whose stored values match exactly are offered.** A whole number
  cannot point to a number with decimals, nor a date to a date and time. In
  text, capitals, accents, and blanks at the end all count.
- **Choose a key with a different value in each row.** Otherwise answers
  repeat rows.

**Links to fix (2)** counts links that cannot be used, such as one to a table
that is gone. It goes on counting them all while you search the list of
tables.

1. Open the field marked **Check link**. It says why the link cannot be used.
2. Choose another table and key, or **Clear link**.
3. Run the questions that used it. One works again when the new key's table
   has the fields it asks for.

## Times

Change **Times stored as** only when Novi has it wrong.

| Choice | Example | Means |
| --- | --- | --- |
| **A moment, with its time zone** | 2026-03-01 14:30:00+01:00 | The same instant everywhere. |
| **A date and time, without a zone** | 2026-03-01 14:30:00 | A clock's reading, in the data source's time zone, or in UTC where [none is set](data-sources.md#settings-worth-a-look). |
| **A calendar day** | 2026-03-01 | A day, with no time in it and no zone. |
| **Text in ISO 8601 form** | "2026-03-01T14:30:00Z" | Text that is read as a time. |
| **Seconds since 1970** | 1772371800 | Counted in UTC. |
| **Milliseconds since 1970** | 1772371800000 | Counted in UTC. |
| **It does not hold times** | 1772371800 | A number or text that only looks like one. |

## Main time

The date that says when a row of a table is from: when an order was placed,
when an event happened. A [large table](settings.md#large-tables) opens on a
recent period of it.

| Choice | Means |
| --- | --- |
| **From the database** | The date the database keeps the table by, where it says so. It follows the database at each sync. |
| **None** | The table always opens whole, whatever a later sync finds. |
| A field | That date, whatever a later sync finds. Prefer one the database partitions, sorts, or indexes the table by: recent rows are then quick to find. |

A hidden field is not used, and a hidden table never opens on a period.

## Sample

A field shows what Novi learned from its last sample: how many different
values, how many are missing, the smallest and largest, and the values
themselves when there are few. "All 1,200 rows" means the sample was the
whole table. Otherwise it is a hint.

**Not sampled yet.** It fills in after the next sync, while
[the data source's setting](data-sources.md#what-novi-reads-and-when) is on.
