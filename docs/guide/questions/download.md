# Download an answer

Open **Download**, above the answer.

| Choice | Gives |
| --- | --- |
| **Excel** | The rows as a spreadsheet: all of them, up to [the limit of a file](#the-limit-of-a-file). |
| **CSV** | The same rows as text, for other programs. |
| **PNG** | The chart as an image. |
| **SVG** | The chart as drawn, which stays sharp at any size. |
| **JSON lines** | The rows for a program, one JSON object on each line. |

- Excel, CSV, and JSON lines run the question again without the page's limit
  on rows. A **Row limit** of the question's own still holds.
- What you download is what you may see: [row policies](../admin/permissions.md#limit-the-rows)
  hold in a file too. Whoever you send it to sees all that is in it.
- A picture is of the chart, so there is none of a table.
- A map's picture has country outlines, never streets.

On a dashboard, each card's menu has the same choices, once the card is
saved and shows a finished answer.

## What an Excel file holds

- Numbers, dates, and text are what they are: a code such as `007` keeps its
  zeros, and text that begins with `=` is not a formula.
- A number of more than 15 digits is text, because Excel would change its
  last digits. A sum leaves it out. One your database keeps as a rounded
  number (a float) stays a number.
- Times are on the clock you see in Novi, to the thousandth of a second.
  Excel has no time zones.
- What Excel cannot hold is text: a date before March 1900, a time of day
  that has a time zone or is finer than a thousandth of a second, and a
  number too large or too near zero.

A sheet holds 1,048,575 rows under its header, 16,384 columns, and 32,767
characters or 253 line breaks in a cell. Where an answer has more, Novi says so: take **CSV**,
which has only [the limit of a file](#the-limit-of-a-file).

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
