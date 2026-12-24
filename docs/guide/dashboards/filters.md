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
| **Number** | A range of totals |
| **Date range** | A period, with quick ones such as **Previous 30 days** |
| **Single date** | One day |
| **Yes or no** | A true or false column |

## Settings

| Setting | Means |
| --- | --- |
| **Condition** | How it compares: is, is not, contains, between, and more, by the kind of filter. |
| **Several values** | People may choose more than one. |
| **Default** | What it holds when the dashboard opens. |
| **Required** | It always has a value. Without one, its cards wait and say so. |
| **Questions** | The column it filters on each card. |

**No matching column** beside a question means nothing in it fits the
filter. That card shows the same whatever is chosen.

## Good to know

- **A question in SQL** takes a filter through one of its
  [variables](../sql/variables.md) of the same kind.
- **A question built on another** is filtered on its own columns. The
  filter does not reach into the question underneath.
- **Two links to the same table**, such as a billing and a shipping
  address, are left for you to choose between.
- **A filter is not a lock.** Anyone who opens the dashboard can clear it.
  To keep rows from someone, use [row policies](../admin/permissions.md#limit-the-rows).
