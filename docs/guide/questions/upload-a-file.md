# Upload a file

To ask questions of a spreadsheet, save it as CSV and upload it. It becomes
a table like any other. You need a group that
[may upload](../../running.md#uploaded-files), or to be an administrator.

1. Choose **New**, then **Upload a file**.
2. Choose the file, or drop it on the page. It is delimited text in UTF-8,
   with commas, semicolons, tabs, or pipes between the values.
3. Look over the preview. **First row has column names** says how to read
   the first line. Rename a column, change its type, or choose **Leave
   out**.
4. Give the table a name and choose **Create table**.

The preview names what will not read as the type you chose. Choose another
type, or **Leave these empty**.

| Watch for | Do |
| --- | --- |
| Dates such as 03/04/2026 | Choose **Date · day first** or **Date · month first**. |
| Codes such as 00420 | Leave them as **Text**, which the preview suggests. As a number, the zeros go. |
| Times without a zone | They are read in the zone the preview names. |

The new table is [open to whoever](../share/who-sees-what.md) may see
Uploaded files. Uploading gives you no access to it yourself: if you cannot
ask questions of it, an administrator can allow it.

## Change it later

First find the table:

| You are | It is |
| --- | --- |
| An administrator | In **Browse data**, under Uploaded files. Choose **Manage** beside it. You can manage everyone's. |
| Anyone else | On the page where you upload, under **Manage my uploaded tables**, which lists yours. Where you may also ask questions of it, **Browse data** has **Manage** beside it too. |

Then:

| Choice | Does |
| --- | --- |
| **Replace rows** | Swaps the whole table for a new file. |
| **Add rows** | Adds a file's rows to those there. |
| **Rename table** | Changes its name. Questions on it go on. |
| **Remove table** | Removes it and its files. Questions using it stop working. |

**Replacing and adding show the new rows at once.** Everyone who can see the
table sees them, and so may anyone with a public link that reads it. The
line beside the button that confirms it says who. Stop there if the file
holds something they should not see.

Keep each column's name, meaning, and type:

| If | Then |
| --- | --- |
| A name goes | Questions, filters, and row limits that use it may stop working. |
| A type changes | The same. Where a limit on rows no longer fits its column, the people it limits are refused the table. |
| A name stays and holds something else | A question, or a public link, shows the new values under the old name. |

The page lists what it finds. Some it can only count, because you may not
see it, and with SQL it can only say what may read the table.
[Every rule, and public links in detail](../../running.md#uploaded-files).
