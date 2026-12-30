# Use a dashboard

Everything here changes only what you see, not the dashboard.

## Filter

Choose a filter above the cards, pick values, and **Apply**, or press Enter. **Reset
filters** goes back to how the dashboard opens. The address in your browser
holds what you chose: send it, and the other person sees the same choices,
with the data they may see.

## Click to filter

Choose a bar, a slice, or a point. Where a filter covers what you chose,
the menu offers to filter the dashboard by it. Where you may build questions
on the data, it also offers [a closer look](../questions/look-into-a-value.md),
as a new question. The browser's Back button undoes a filter.

## One card

Each card's menu has:

| Choice | Does |
| --- | --- |
| **Expand** | Shows the card as large as the window. Escape closes it. |
| **Open saved question** | Opens the question on its own page. |
| **Show as table**, **Show as chart** | Switches, for you, for now. Not offered for a card that is a table. |
| **Refresh** | Asks the database again, for this card. |
| **Excel**, **CSV**, **JSON lines** | [Downloads](../questions/download.md) the rows, as the page is filtered. Offered while the card's answer is up to date, and not while it needs a value. |
| **PNG**, **SVG** | Downloads a picture of the chart. |

## Keep it current

A card's answer may be [some minutes old](../questions/read-an-answer.md#how-old-a-number-may-be).
Point at the card: a clock beside its menu says from when, and choosing it
asks again.

**Refresh** asks the database again for the cards of the tab you see.
**More**, then **Refresh automatically**, does so every 1, 5, 15, or 60
minutes, while the page is open and in view. It waits while cards are still
running. The page's address holds the choice, so a link carries it.

**Full screen** shows the dashboard alone. With refreshing on, that suits a
screen on a wall.

## On a phone

The cards stand in one column, in reading order. **Filters** opens them
all in a sheet.

## When a card shows no answer

| It says | Because |
| --- | --- |
| **A question you don't have access to** | You may open the dashboard, but not that question or its data. |
| A filter needs a value | The question has no answer without it. **Choose a value** opens the filter. |
| This question needs a value nobody set here | Its SQL has a variable with no default, and no filter gives it one. Ask whoever made the dashboard to connect one. |
| **Could not run**, on one card | That question failed, or its database refused or could not be reached. **Why?** has the reason, and **Retry** tries it again. |
| One message above the cards | Novi itself could not be reached, or the connection to it broke before the answers came. **Retry** there runs them all again. |
| **Not available** | The question is in the trash, or cannot be shown for the reason under it. |
