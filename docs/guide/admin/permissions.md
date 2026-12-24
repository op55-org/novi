# Say who may see what

**Admin**, then **Permissions**. To see an answer, a person needs two
things: to open the collection it is in, and to see the data it reads.
Neither gives the other.

![Each group's access to a data source, as a sentence, with one table different for one of them](../pictures/permissions.png)

## Data

Choose a **Data source**, where there is more than one. Each group has a
sentence, "Analysts **can build questions** on Shop", and the words in the
middle are the choice:

| Choice | Lets the group |
| --- | --- |
| **cannot see anything** | Nothing of this data. |
| **can see saved questions** | See answers of saved questions and dashboards that use it. |
| **can build questions** | Also ask their own, look into a value, and pick from a filter's values. |
| **can build questions and write SQL** | Also write SQL. It is for a whole data source, since SQL can read any table there. |

To make a schema or a table different, choose the plus beside the group's
sentence, then the **Schema or table** and what the group may do there, and
**Add**. It is then listed under the sentence.

## Limit the rows

A group can see some rows of a table and not the rest.

1. Give the group different access to the table.
2. Beside it, choose **limit rows**.
3. Choose a **Column** and a **Condition**: **is the person's**, and the name
   of an [attribute](people.md#attributes), or a fixed value, as a filter.

"Region is the person's region" shows each person the rows of their own
region. Someone without the attribute sees no rows. Someone with several
values sees the rows of all of them.

The limit holds everywhere: charts, totals, a filter's list of values,
downloads, email, and agents. It also takes away writing SQL for that
group.

## Files people upload

**Who can upload files**, at the top of the page, turns
[uploading](../questions/upload-a-file.md) on for a group. The tables they
make are in a data source of their own, Uploaded files, with access like
any other: sending a file gives nobody a look at its rows.

## Collections

Under **Collections**, a group **cannot see**, **can see**, or **can edit**
a collection. **can edit** covers adding, changing, moving, and putting in
the trash. A collection follows the one it is in until it is given access
of its own.

## How it adds up

- **The most permissive wins.** A person in two groups has what either
  gives. **cannot see anything** in one takes nothing away from the other.
- **Rows add up too.** If one of a person's groups sees a whole table, a
  limit in another does nothing for them. The page says so beside the limit.
- **Everyone counts.** What Everyone may do, all may. Narrow Everyone
  first, or nothing else has an effect.
- **The narrower grant wins inside a group.** A table's own access beats its
  data source's.

Changes wait until **Save changes**, which lists them. **Discard** drops
them.

## Check one person

**One person** shows, for a person and a data source, what they may do with
each table, whether they see all rows, and which groups that comes from.
Use it after every change that matters.

[Worked examples](access-examples.md) go through four common cases.
