# Adjust a chart

**Settings**, above the answer, opens what this chart lets you change. A
setting you changed is marked, with a button that puts it back to
automatic. **More options** holds the rest. Changes are saved with the
question; on a dashboard, a card can have its own through **Change
visualization**.

## Lines, bars, and areas

| Setting | Use it to |
| --- | --- |
| **Split by** | Draw a series for each value of a grouping. |
| **Stacking** | Pile the series: **Stacked**, or **Stacked to 100%** to compare shares. |
| **Missing periods** | Say what a month without rows means: **Leave a gap**, **Show as zero**, or **Connect across**. |
| **Goal line**, **Goal label** | Draw a line across the chart at a value. With several measures, **Goal for** says whose scale it is on: the first one's, until you choose. |
| **Order** | Put the largest bar first. |
| **X axis title**, **Y axis title** | Name an axis. Clear it for none. |
| **Y axis scale** | Choose **Logarithmic** when values span many powers of ten. |
| **Axis**, for each measure of a line or a combo | Measure it on the **Left**, on the **Right**, or on **Its own** scale, drawn further to the right. |
| **Show values** | Write each value on the chart. |
| **Legend** | Place it above, below, or beside, or leave it out. |

### Names along an axis

Names under a chart that do not fit side by side are written on several
lines, or turned. A name too long for its place is cut with "…", at its end or,
where two would then read alike, in its middle: point at its
bar to read it whole. Some are left out only where there are more bars than
lines of text have room for. Where many names are long, a **Row** chart has
the most room for them.

### Which measures get an axis of their own

On a line or a combo, Novi separates measures of very different sizes. It
puts them in order of the furthest each goes from zero, and starts a new
group wherever the next goes at least ten times as far as the one before:

| That gives | Axes |
| --- | --- |
| One group | All on the left. |
| Two groups | The larger on the left, the smaller on the right. |
| Three groups | One of them stands alone on **Its own**: the smallest that is a single measure. Of the other two, the larger is on the left and the smaller on the right. Where every group has several measures, all are on the left. |
| Four groups or more | All on the left. |

So revenue in millions goes on the left, orders in thousands on the right,
and a conversion rate on its own.

- Once you choose an **Axis** for one measure, those without a choice go on
  the left. Put every choice back to automatic, and the chart decides again.
- Nothing is separated while a measure is split by a grouping, on a
  **Logarithmic** scale, or where one of the measures is zero or missing
  throughout.
- If an axis does not fit, a notice under the chart names it. To read its
  values, focus the chart and press `i`.

## Tables

| Setting | Use it to |
| --- | --- |
| **Columns, in order** | Add or take out columns, and move them: drag one, or use its arrows. |
| **Format and colors** | Write a column as currency or a percentage, and color its cells from given values up. |
| **Group rows by** | Fold the rows under up to four columns. Each group says how many rows it holds, and its totals while **Totals row** is on. Open one with its arrow, or with Enter. |
| **Totals row** | Add up the columns that can be: counts, sums, amounts. |

In a table itself, choose a heading to sort. Its menu pins, hides, and
moves the column.

## Pivot tables

Two groupings make one. The grouping with fewer values goes across, unless
**Rows** and **Columns** say otherwise. **Totals** shows row and column
totals, for values that add up. Values go across in the database's own order,
up to 1,024 columns: a value takes one for each number the pivot shows. Totals
count the ones left out too, so filter to bring those into view.

| A cell | Means |
| --- | --- |
| Blank | No records there. |
| Several values | Its records differ in a value that cannot be added up, such as an average, a text, or yes and no. |
| The words given for **Missing values**, in the settings of its column | There are records, but no value. |

A pivot with too many columns to draw is shown as a table. One too large for
the database to work out shows the rows the question returned. The line
under each says so. Choose fewer values, or filter the grouping across.

## Others

| Chart | Setting | Use it to |
| --- | --- | --- |
| **Pie** | **Smallest slice** | Gather slices under this share into Other. `0.02` is 2%. |
| **Pie** | **Total in the middle** | Write the whole in a donut's hole. |
| **Gauge** | **Bands** | Color ranges of the dial, each up to where it ends. |
| **Trend** | **A rise is** | Say whether more is good news or bad news. |
| **Waterfall** | **First step is a starting balance** | Start from a balance, not from zero. |
| **Histogram** | **Height** | Sum a measure for each bin. Unset, it counts rows. |
| **Map of points** | **Point size**, **Color by** | Show a measure at each place. |
| **Map of countries** | **Country** | Choose the column of countries: names in English, or ISO codes of two or three letters. A row the map cannot place is counted under it. AQ, BV, GS, HM, IO, PN and UM are not on the map. |
| **Map of points** | **Street map** | Show streets under the points. On, where an administrator [set a service up](../admin/settings.md#street-maps). Off gives country outlines. |

A **Calendar** starts its weeks on the day the question or this installation
says. Answers kept from before that was recorded start on Monday.

Borders on both maps are those in fact, not every claim, as drawn by Natural
Earth (public domain). Small countries are dots. Where two would cover each
other they are drawn side by side.

## Move around a street map

Drag to pan. Hold Control, or Command on a Mac, and scroll to zoom; the
wheel alone scrolls the page. The map's buttons zoom too: on a small card,
choose **Expand** to see them. Zooming out stops at the whole world. With the
keyboard, focus the map: `+` and `-` zoom, Shift with an arrow pans, and `0`
goes back to the start.

On a phone, a swipe over the map scrolls the page: tap the map, then use its
buttons to move and zoom it.

Country outlines stand in for streets:

- When a point lies further than 80° north or south.
- In downloaded pictures, always.
- When the service does not answer. A notice says so. Open the page again to
  try again. Where an administrator gave another address for dark screens,
  each is tried apart: the other theme may still show streets.
- When the card has no room for the service's credit. Make the card larger.
