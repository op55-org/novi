# Download an answer

Open **Download**, above the answer.

| Choice | Gives |
| --- | --- |
| **CSV** | Every row, for a spreadsheet. |
| **JSON lines** | Every row, one JSON object on each line. |
| **SVG** | The chart as drawn, which stays sharp at any size. |
| **PNG** | The chart as an image. |

- CSV and JSON lines run the question again without the page's limit on
  rows. A **Row limit** of the question's own still holds.
- **A file ends at a limit.** The menu names the most rows it holds, 1,000,000
  unless whoever runs Novi changed it, and it also ends after about 1 GB of
  data. Nothing in the file says that it was cut: for so large an answer,
  count its rows, or filter and download it in parts.
- A download that takes longer than 30 minutes, unless that was changed,
  breaks off.
- What you download is what you may see: [row policies](../admin/permissions.md#limit-the-rows)
  hold in a file too. Whoever you send it to sees all that is in it.
- A picture is of the chart, so there is none of a table.
- A map's picture has country outlines, never streets.

On a dashboard, each card's menu has the same choices, once the card is
saved and shows a finished answer.
