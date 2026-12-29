# Connect a data source

A data source is a database Novi reads. You need its address, its name, and
an account that can only read.

## Connect one

1. **Admin**, then **Data sources**, then **Add a data source**.
2. Choose the kind of database.
3. Give it a **Name**: what people will see, such as Shop.
4. Fill in how to reach it. What each field means, and the account to make,
   is on the page of that kind:
   [Connecting data sources](../../running.md#connecting-data-sources) lists
   them.
5. Choose who may use it.
6. **Connect** tests the connection, saves it, and starts to read the list
   of tables.

If the test fails, the page says why. **Connect anyway** is offered only when
the database could not be reached, for one that is not up yet. A wrong
password or name has to be put right first.

**Give Novi an account that can only read.** Novi asks each engine for
reading only, but the account is what holds if anything else fails. The form
says it where the engine cannot be told.

## Who may use it

| Choice | Means |
| --- | --- |
| **Everyone can build questions** | Everyone may ask their own. |
| **Everyone can see saved questions** | Everyone may see what others built on it. |
| **Administrators only** | No one else, until you give a group [access](permissions.md). |

This is asked once, as you add it. Afterwards it is under
[Permissions](permissions.md), group by group.

## Settings worth a look

Under **Advanced options**:

| Setting | Means |
| --- | --- |
| **Database time zone** | Two things. Times stored without a zone are read as this zone's, and as UTC until you choose. Reports on this source are counted in it, and in [the site's zone](settings.md#which-zone-a-question-is-counted-in) until you choose. A wrong one moves every chart by some hours. |
| **Sync tables and fields** | How often Novi reads the list of tables and columns. |
| **Sample tables after each sync** | Whether Novi also reads some rows, to learn what fields hold. |
| **Keep results** | How long an answer may be given again to whoever asks the same, before the database is asked anew. **5 minutes** as you add a source: a number may be that old when it is given, [and says so](../questions/read-an-answer.md#how-old-a-number-may-be). Longer spares a slow or costly database. **Off** asks it every time. An answer that is [exactly what a copy holds](../questions/read-an-answer.md#how-old-a-number-may-be) is kept until the next copy, whatever is chosen here. |
| **Queries at once** | How many questions run on it at the same time. |

[Settings of one data source](../../running.md#settings-of-one-data-source)
has the last two in full, and how to set them through the API.

To change the connection later, change the fields and choose **Save
changes**. Novi tests the new settings before it keeps them, then reads the
tables again.

## What Novi reads, and when

| Reading | What it takes | When |
| --- | --- | --- |
| The list of tables and columns | Names, types, and keys. No rows. | At each sync: on its schedule, after the connection changes, and with **Sync now**. |
| A sample | Up to 10,000 rows of each table, for lists of values and good bins. On an engine that bills by what it reads, it costs money, and starts off there. | After a sync, while **Sample tables after each sync** is on. |
| Answers | What the question asks. | When someone opens it and no answer [is kept](../questions/read-an-answer.md#how-old-a-number-may-be), and always when someone refreshes it or runs its SQL by hand, for a download, and for an email. |
| A copy, of a [synced source](#synced-sources) | All its rows, or what changed since the last time. | At each of its syncs. |

The page of a source says where its sync stands:

| It says | It means |
| --- | --- |
| **Waiting for its first sync** | Its tables appear when that ends. |
| **Waiting to sync** | It begins as soon as a server is free, or when the one that holds a sync half made goes on with it. |
| **Syncing** | It is reading. The tables you had stay usable. |
| "Synced", with when | The list is as fresh as that. New tables and columns appear at the next one. |
| **Sync failed** | Why, and when the last one worked. Check the settings, choose **Test connection**, then **Sync now**. |

A table that is gone from the database is no longer offered. Questions on it
fail until it is back.

## Synced sources

Some kinds, such as Azure DevOps Boards and Amazon DynamoDB, cannot answer
questions as a database does. Novi keeps a copy of their data on its own
disk and asks that. An answer is as fresh as the last sync, and says so:
"Data as of".

For these the schedule is called **Sync its data**, and **Largest copy (GB)**
holds the size of the copy. **Start the copy over**, in the source's menu,
reads everything again.

## When a kind is missing

**Not available on this server** beside a data source means the server does
not have its engine any more. Its settings cannot be changed and its questions do not
run until whoever runs Novi adds it back.

## Remove one

**Remove data source**, in its menu. Questions on it stay but stop working,
and dashboards show their cards as unavailable. What you wrote about its
tables, and who may see them, is gone. It cannot be undone, so Novi asks you
to type its name.
