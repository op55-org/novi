# Add filters to a dashboard

A filter sits above the cards and narrows every card it is connected to.

1. Choose **Edit**, then **Add a filter**, and what it takes.
2. Novi names it after the column most of the questions share and connects
   it to each of them at once.
3. In the panel that opens, look over **Questions**: the column it filters
   on each card, or **Not filtered**.
4. **Save** the dashboard.

![A filter's settings beside the dashboard, with the column it filters on each question](../pictures/filter.png)

| Choose | For |
| --- | --- |
| **Category or text** | Status, country, a name |
| **Number** | A total equal to, over, under, or between amounts |
| **Date range** | A period, with quick ones such as **Previous 30 days** |
| **Single date** | One day |
| **Yes or no** | A true or false column |

## Settings

| Setting | Means |
| --- | --- |
| **Name** | What it is called above the cards. |
| **Condition** | How it compares: is, is not, contains, between, and more, by the kind of filter. |
| **Several values** | People may choose more than one. |
| **Default** | What it holds when the dashboard opens. People can change it. |
| **Required** | Its cards wait until it has a value, and say so. Give it a **Default** too, or the dashboard opens with cards that wait. |
| **Questions** | The column it filters on each card. |
| **Move earlier**, **Move later** | Its place among the filters. |
| **Remove filter** | Takes it away from every card. **Undo** brings it back until you save. |

**No matching column** beside a question means nothing in it fits the
filter. That card shows the same whatever is chosen.

## Good to know

- **A filter shows its column's values.** Whoever may see a card can read
  the list of the column a filter is on there, also a column the card does
  not show, such as customers' names behind a total. Their
  [limited rows](../admin/permissions.md#limit-the-rows) hold in it.
- **SQL needs a variable.** A question in SQL takes a filter through one
  of its [variables](../sql/variables.md) of the same kind.
- **A question built on another keeps what is underneath.** It is filtered
  on its own columns. The filter does not reach into the question below.
- **Two ways to the same column are yours to choose between.** An order's
  billing and shipping address both lead to a city.
- **A filter is not a lock.** Anyone who opens the dashboard can change it,
  **Required** or not, and see the other rows. To keep rows from someone,
  [limit the rows](../admin/permissions.md#limit-the-rows) of their group.
