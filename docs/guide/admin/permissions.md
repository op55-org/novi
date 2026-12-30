# Say who may see what

**Admin**, then **Permissions**. Access is given to
[groups](groups.md), in two places: to data, and to collections. To see an
answer a person needs both. [Who sees what](../share/who-sees-what.md) has
the whole picture, public links and email included.

![Each group's access to a data source, as a sentence, with one table different for one of them](../pictures/permissions.png)

## Data

Choose a **Data source**, where there is more than one. Each group has a
sentence, "Analysts **can build questions** on Shop", and the words in the
middle are the choice:

| Choice | Lets the group |
| --- | --- |
| **cannot see anything** | Nothing of this data. |
| **can see saved questions** | See the answers of saved questions and dashboards that use it, and download them. On a dashboard, change its filters and pick from the values they list, also of a column no card shows: [what a filter lists](../dashboards/filters.md#what-a-filter-lists). |
| **can build questions** | Also ask their own, of every column, and look into a value. |
| **can build questions and write SQL** | Also write SQL. It is for a whole data source, since SQL can read any table there. |

To make a schema or a table different, choose the plus beside the group's
sentence, then the **Schema or table** and what the group may do there, and
**Add**. It is then listed under the sentence.

A group with more than 50 of them shows the first 50, then **Show more**.
**Search Everyone's different access**, above them (with the name of the
group), looks through all of them: by table or schema, and by the rest of
what a line says, such as "cannot see" or "is the person's country". Where a
column was renamed in Novi, search for its name in the database. What you
changed is saved whether or not it is shown at the moment.

**Changes nothing** beside one means the group's wider access gives the same
today. Novi keeps it, and it holds its level when the wider access changes.
Take it away if you do not want that.

## Limit the rows

A group can see some rows of a table and not the rest. Some screens call
this a row policy.

1. Give the group different access to the table.
2. Beside it, choose **limit rows**.
3. Choose a **Column** and a **Condition**: **is the person's**, and the name
   of an [attribute](people.md#attributes), or a fixed value, as a filter.

"Country is the person's country" shows each person the rows of their own
country. An attribute can hold several values, or be missing:

| The person's `country` is | **is the person's** shows | **is not the person's** shows |
| --- | --- | --- |
| Germany | Germany's rows | Every row but Germany's |
| Germany and France | Rows of any of them | Rows of none of them |
| Not set | No rows | No rows |

The limit holds wherever the person asks as themselves: charts, totals, a
filter's list of values, downloads, email, and their agents. Know its edges:

- **It is lifted by any other group of theirs that sees the whole table.**
  Everyone is one of them.
- **It is on one table.** Someone who sees only their country's customers
  still sees every order, if they may see Orders. Limit each table that
  needs it.
- **It takes away SQL.** The group can neither write SQL on the data source
  nor see answers of saved SQL, which could read past it.
- **Capitals count.** Where region is `emea`, the rows of `EMEA` are not
  shown, on MySQL and MariaDB too. They are in a Redshift database or column
  made to ignore case, and in a SQLite, DuckDB, or PostgreSQL column whose
  collation does: Novi does not change how those compare.
- **It does not reach a public link.** That shows every visitor what the
  administrator who published it sees.

## SQL

SQL can read any table of its data source, whatever you chose for that
table. So Novi goes by the least a group has anywhere in the source. Writing
SQL and seeing the answers of saved SQL are lost at different points:

| The group's access | Writes SQL | Sees answers of saved SQL |
| --- | --- | --- |
| **can build questions and write SQL**, with nothing less inside | Yes | Yes |
| The same, but one table or schema **can build questions** | Yes | Yes |
| The same, but one table or schema **can see saved questions** | No | Yes, of that table too |
| The same, but one table or schema **cannot see anything** | No | No |
| The same, but one table with limited rows | No | No |
| **can build questions** or **can see saved questions**, with nothing less inside | No | Yes |
| **can see saved questions** on each table, one by one, and **cannot see anything** on the data source | No | No |
| Two groups that give every table between them, and neither the whole source | No | No |

**To keep a table from a group, choose cannot see anything for it.** With
**can see saved questions**, the group still reads whatever saved SQL takes
from that table, in any collection it may open.

So it takes the whole data source, from one group by itself. "Different access to a table takes away SQL", under a sentence, is
about writing it. Whether a person still sees saved SQL is the first line of
[One person](#check-one-person). The choice itself stays: take the exception
away, and the group can write SQL again.

## Files people upload

**Who can upload files**, at the top of the page, turns
[uploading](../questions/upload-a-file.md) on for a group. **Each switch
there acts at once.** It does not wait for **Save changes**, and **Discard**
does not undo it.

The tables people make are in a data source of their own, Uploaded files,
with access like any other: **Set who can see the rows** leads there.

## Collections

Under **Collections**, a group **cannot see**, **can see**, or **can edit**
a collection. **can edit** covers adding, changing, moving, and putting in
the trash. A collection follows the one it is in until it is given access
of its own. **My items** takes no access: each person's is open to them and
to administrators.

A group with access of its own to more than 50 collections shows the first
50, then **Show more**, with a search as under [Data](#data). It looks through
all of them: by name, by the collections one is in, and by the rest of what a
line says, such as "cannot see".

## How it adds up

- **The most permissive wins.** A person in two groups has what either
  gives. **cannot see anything** in one takes nothing away from the other.
- **Rows add up too.** If one of a person's groups sees a whole table, a
  limit in another does nothing for them. The page says so beside the limit.
- **Everyone counts.** What Everyone may do, all may. To give one group
  less than Everyone has, give Everyone less.
- **The narrower grant wins inside a group.** A table's own access beats its
  data source's.

## Save, and check

Changes under **Data** and **Collections** wait until **Save changes**,
which lists them, with what limited rows were and become, and whether SQL opens
or closes with them. The two are saved
apart: save one before you go to the other. Novi asks before you leave with changes, and leaving drops them.

- **Discard** drops them too, with **Undo** for a moment, or until you change
  something else.
- If someone else saved first, choose **Keep my changes on top of theirs** or
  **Discard my changes**. Kept, what only one of you changed stands: your
  condition on a table's rows, and the one they added beside it. Where you
  both changed the same thing, or your changes together would give a group
  more than either of you did, Novi asks which to take: **Yours**,
  **Theirs**, or **Both together**. What Everyone has counts there: you let
  Support build questions on some customers, they open all customers to
  Everyone, and together Support builds questions on every customer. Then
  save again.
- If a group or a collection you changed something for was deleted meanwhile,
  the list says so. Drop those changes there, and save the rest.

### Check one person

**One person** shows, for a person and a data source, whether they can write
SQL or see saved SQL, what they may do with each table, whether they see all
rows, and which groups each of these comes from. It reads what is saved, not
what you are changing. Use it after every change that matters.

- It is about data. For collections, open the collection: its page names
  who can open it.
- For someone deactivated, it says what their groups give, which they can
  use once reactivated.

[Worked examples](access-examples.md) go through four common cases.
