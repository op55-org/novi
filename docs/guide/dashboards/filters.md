# Add filters to a dashboard

A filter sits above the cards and narrows every card it is connected to.

1. Choose **Edit**, then **Add a filter**, and the column to filter by. The
   list has the columns of the dashboard's questions, by table, each with
   how many of the questions it would filter.
2. Novi names the filter after the column and connects it to each of those
   questions at once. While some are still being read, **Save** waits;
   **Don't wait** goes on without connecting those.
3. In the panel that opens, change what you need. **Questions** opens to
   the column it filters on each card, or **Not filtered**.
4. **Save** the dashboard.

![A filter's settings beside the dashboard, with the column it filters on each question](../pictures/filter.png)

| A column of | Makes a filter that takes |
| --- | --- |
| Text: status, country, a name | Values chosen from the column's own, several at once |
| Numbers | An amount, or under **Condition** one over, under, or between amounts |
| Dates and times | A period, with quick ones such as **Previous 30 days**, or under **Condition** a single day |
| Yes or no | One of the two |

## Settings

| Setting | Means |
| --- | --- |
| **Name** | What it is called above the cards. |
| **Column** | What it filters. Another column is connected to every card that has it, and the filter takes its name, unless you gave it your own. Its **Default** and a list of its own go with the old column, but for dates. |
| **Condition** | How it compares: is, is not, contains, between, and more, by the kind of column. A date is asked for **In a period**, or as a day. |
| **Several values** | People may choose more than one. |
| **Default** | What it holds when the dashboard opens. People can change it. |
| **Required** | Its cards wait until it has a value, and say so. Give it a **Default** too, or the dashboard opens with cards that wait. |
| **Questions** | How many questions it filters, and the column on each card, which you can change for one card alone. It is open when a card differs. |
| **Move earlier**, **Move later** | Its place among the filters. |
| **Remove filter** | Takes it away from every card. **Undo** brings it back until you save. |

**No matching column** beside a question means nothing in it fits the
filter. That card shows the same whatever is chosen. **Several columns**
under **Column** means its cards are on different ones and none leads:
choose one to put them all on it.

A saved filter's address stays when its column or name changes, so links to
the dashboard keep working. Where the dashboard has a question you can't
see, a saved filter stays on its column: add another one instead.

## What a filter lists

**A filter can show values that no card does.** Whoever may see a card can
read the values of the column a filter is on there, such as customers' names
behind a total. Before you add one, think of who opens the dashboard.

| Filter | Lists |
| --- | --- |
| On a column | Its values in the rows the question reads: within the question's own filters up to the step the column is on, the other filters as they are set now, and the person's [limited rows](../admin/permissions.md#limit-the-rows). |
| On a [field filter](../sql/variables.md) of a question in SQL | The field's values. The SQL around it and the other filters do not narrow them. |
| On another variable of a question in SQL | Nothing: people type a value. |
| Of dates, or yes or no | Nothing from the data. |

A list read some time ago says so under its values, with **Refresh**. A long
list is shown in part, and typing searches the rest. A question of
completed orders lists Completed alone under Status, and one of all orders
lists every status. The other filters protect nothing: whoever opens the
dashboard can clear them.

## Good to know

- **Automatic times follow the dates.** A chart grouped by an
  [automatic unit](../questions/build-a-question.md#automatic-units-of-time)
  shows weeks or months for a wide range and days or hours for a narrow one.
- **SQL needs a variable.** A question in SQL takes a filter through one
  of its [variables](../sql/variables.md) of the same kind. They are at the
  end of the list by their names; a field filter counts with its column.
- **A question built on another keeps what is underneath.** It is filtered
  on its own columns. The filter does not reach into the question below.
- **A link can hold a value that no longer fits.** Put a filter on another
  kind of column, and a report sent earlier may open with a value it can't
  take. Its cards say so and show nothing until you clear the filter, in
  the line above them.
- **Two ways to the same column are yours to choose between.** An order's
  billing and shipping address both lead to a city, so that card is not
  filtered until you choose one under **Questions**.
- **A filter is not a lock.** Anyone who opens the dashboard can change it,
  **Required** or not, and see the other rows. To keep rows from someone,
  [limit the rows](../admin/permissions.md#limit-the-rows) of their group.
