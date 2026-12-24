# Examples of access

Each starts from a data source added with **Administrators only**, so that
no one has anything yet.

## Sales sees only its region

Regional managers share one dashboard, and each sees their own region.

1. In **People**, give each manager the attribute `region`, with the values
   as the database has them: `North`.
2. In **Groups**, make Sales and add them.
3. In **Permissions**, on the data source, leave Sales at **cannot see
   anything**. Give it different access to Orders: **can see saved
   questions**.
4. Beside Orders, choose **limit rows**: Region, **is the person's**,
   `region`.
5. Under **Collections**, let Sales see the collection the dashboard is in.
6. In **One person**, choose a manager. Orders should say **Limited**, by
   Sales.

| If | Check |
| --- | --- |
| They see every region | Whether Everyone, or another group of theirs, sees all of Orders. |
| They see nothing | Whether the attribute's value matches the database's, letter for letter. |
| One card shows nothing | Whether it reads another table, which needs access of its own. |

A table without a region column cannot be limited this way. Give Novi a
view that has it.

## Analysts build, everyone reads

| Group | On the data | On collections |
| --- | --- | --- |
| Everyone | **can see saved questions** | **can see** the top collection |
| Analysts | **can build questions and write SQL** | **can edit** the top collection |

People open dashboards and change filters. Analysts make them.

## Payroll is for Finance

Salaries are in the schema `payroll`, among tables everyone uses.

1. Let Everyone **can build questions** on the data source, and give it
   different access to the schema: **cannot see anything**.
2. Give Finance different access to the schema: **can build questions**.
3. Make a collection for Finance. Under **Collections**, Everyone **cannot
   see** it, and Finance **can edit** it.

No one but administrators can write SQL here except a group that may read
all of the source, since SQL reaches every table.

## Hiding a column

Access is by table, not by column. To keep a salary column from people who
may see the rest, make a view in the database without it, and give access
to the view. **Hidden**, in the [data model](data-model.md), only tidies:
it protects nothing.
