# Use data from another table

Often no join is needed. When a table points to another, as Orders does to
Customers, the other's columns are offered everywhere under its name:
Customer → Country. That needs a link Novi can use, and access to the other
table: an administrator can [add a link](../admin/data-model.md#links-between-tables)
or give access.

Join when no such link exists, when you need the rows of both, or when the
other data is a saved question or in another data source.

## Join

1. At the end of the sentence, choose **add**, then **Data from another
   table**.
2. Choose a table or a saved question. Where one points to the other in one
   way, the columns to match are filled in.
3. Look at **Matched on**. Where nothing is filled in, or they are linked
   more than once, choose a column of each. **Another pair
   of columns** adds a pair, when one is not enough to match.
4. Under **Rows to keep**, choose what happens to rows with no match.
5. Choose **Add**, with the table's name.

| Rows to keep | Orders joined with Reviews, by customer, gives |
| --- | --- |
| **Every row of Orders** | Every order; review columns are empty where there is none. |
| **Only rows that match in both** | Orders of customers who wrote a review. |
| **Every row of both** | Also reviews of customers without an order. Not on MySQL and MariaDB. |

## When rows repeat

An order whose customer wrote three reviews becomes three rows, so its
total is summed three times. When a join can do that to a summary, the join
is marked with a warning that names it. Two ways out:

- Summarize the other table first, in a saved question with one row for
  each value you match on, and join that.
- Start from the table with the most rows, and reach the others through its
  links: each of Order items has one order and one product.

## Two data sources in one question

The list of data to join has your question's own data source first, then
the others. Novi reads each database apart and combines the answers on its
own server, so:

- No link leads from one database to another: choose the columns to match.
- What goes in is limited, to 100,000 values together unless your
  administrator set another number. Past it the question is refused, never
  cut, and the message says which side is too large. Filter that side, use
  fewer of its columns, or summarize it in a saved question first.
- Both must be open to you.
