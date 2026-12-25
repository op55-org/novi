# Examples of access

## Each manager sees one country

Regional managers share a dashboard, and each sees the customers of their
own country. The steps use the sample data, so you can try them. With your
own data, start from a source added with **Administrators only** and leave
out step 3.

1. In **Groups**, make Sales.
2. In **People**, open each manager. Put them in Sales, and add the attribute
   `country` with the value as the database has it: `Germany`. Choose
   **Save changes**.
3. In **Permissions**, on Sample data, set Everyone to **cannot see
   anything**. A new installation lets everyone build questions on it, and
   what Everyone sees, no other group can limit.
4. Give Sales different access to Customers: **can see saved questions**.
   Beside it, choose **limit rows**: Country, **is the person's**, `country`.
5. **Save changes.** What you set on data is dropped if you go on without it.
6. Under **Collections**, let Sales see the collection the dashboard is in,
   and **Save changes** again.
7. In **One person**, choose a manager. Customers should say **Limited**, by
   Sales, and the other tables **cannot see anything**.
8. Sign in as a manager, or sit with one, and open the dashboard.

Do step 7 for each group a manager is in. It shows the groups behind the
rows, so another group that sees all of Customers is named there.

**Look at every card.** Each needs its collection, and access to every table
it reads:

| A card | Shows a manager |
| --- | --- |
| Customers by country | Their country. |
| Orders by the customer's country, while Sales has no access to Orders | That they do not have access to the data. |
| The same, once Sales **can see saved questions** on Orders | Their country, and every other country's orders added up under no country. |
| Any question written in SQL | That it needs access to the whole data source. |

The third is the one to watch. The limit is on Customers, and the sample's
Orders have no country to limit. Where totals must be a manager's own, give
Novi a view of the orders with the country in it, and limit that.

**Do not use a public link for this.** It shows every visitor what you, an
administrator, see: all countries. Send the link from **Copy link**, which
asks people to sign in.

| If | Check |
| --- | --- |
| A manager sees every country | Which group **One person** names beside **All**. Often it is Everyone. |
| They see nothing | Whether they have the attribute, and its value matches the database's, letter for letter. |
| They see two countries | Whether the attribute has two values. |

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
3. Look at every other group on that data source. One that can see all of
   it, such as Analysts above, can see payroll: give it different access to
   the schema too.
4. **Save changes.**
5. Make a collection for Finance. Under **Collections**, Everyone **cannot
   see** it, and Finance **can edit** it. **Save changes.**
6. In **One person**, choose someone from each group that is not Finance.
   The tables of `payroll` should say **cannot see anything**.

After this, only administrators and a group that may see all of the source
can write SQL here, since SQL reaches every table.

## Hiding a column

Access is by table, not by column. To keep a salary column from people who
may see the rest, make a view in the database without it, and give access
to the view, not the table. **Hidden**, in the [data model](data-model.md),
only tidies: it protects nothing.
