# Download an answer

Open **Download**, above the answer.

| Choice | Gives |
| --- | --- |
| **CSV** | The rows, for a spreadsheet: all of them, up to [the limit of a file](#the-limit-of-a-file). |
| **JSON lines** | The same rows, one JSON object on each line. |
| **SVG** | The chart as drawn, which stays sharp at any size. |
| **PNG** | The chart as an image. |

- CSV and JSON lines run the question again without the page's limit on
  rows. A **Row limit** of the question's own still holds.
- What you download is what you may see: [row policies](../admin/permissions.md#limit-the-rows)
  hold in a file too. Whoever you send it to sees all that is in it.
- A picture is of the chart, so there is none of a table.
- A map's picture has country outlines, never streets.

On a dashboard, each card's menu has the same choices, once the card is
saved and shows a finished answer.

## The limit of a file

The menu names the most rows a file holds. A very large one ends at a size
of its own before that. **Nothing in the file says that it was cut.** Before
you add one up:

1. Ask how many rows there are: the same question, summarized by **Count of
   rows**.
2. Compare that with the rows of the file.
3. If the file has fewer, filter, and download it in parts.

A download that takes too long breaks off. How many rows and how long are
[settings of the server](../reference/settings.md).
