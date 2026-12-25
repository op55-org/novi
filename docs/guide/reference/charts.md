# Chart types

<!-- Written by `pnpm docs:reference` from the code. Change what it is written from, not this page. -->

The charts of the picker, in its order. **Draws, at the least.** Each answer
listed is enough by itself. One with more groupings or numbers may fit too:
the picker says beside a chart why an answer does not. While the type is
**Automatic**, Novi chooses; the last column has examples of what each
chart is chosen for. [Choose a chart](../questions/charts.md) says when to
use which.

- A category is a grouping by names, such as a status or a country.
- Rows are a table's own, before anything is summarized.

## Tables

| Chart | Draws, at the least | Also needs | Chosen by itself for |
| --- | --- | --- | --- |
| **Table** | Any answer. |  | Orders, as rows; 400 orders; Orders by weekday and hour |
| **Pivot table** | A number by two categories; a number by time and a category; text, such as the latest title, by two categories; text by time and a category. |  | Orders and revenue by category and status |

## Numbers

| Chart | Draws, at the least | Also needs | Chosen by itself for |
| --- | --- | --- | --- |
| **Number** | One number; rows with a number. |  | Revenue this year; Delivered on time |
| **Trend** | A number by month or another unit of time; rows with a time and a number. | At least two periods to compare. |  |
| **Gauge** | One number; rows with a number. |  |  |
| **Progress** | One number; rows with a number. |  |  |

## Time and comparison

| Chart | Draws, at the least | Also needs | Chosen by itself for |
| --- | --- | --- | --- |
| **Line** | A number by a category; a number by month or another unit of time; a number by bins; rows with a time and a number. | At least two rows to draw a line. | Revenue by month; Revenue by month and category; Revenue and orders by month; Euro to dollar, by week |
| **Area** | A number by a category; a number by month or another unit of time; a number by bins; rows with a time and a number. | At least two rows to draw a line. |  |
| **Bar** | A number by a category; a number by month or another unit of time; a number by bins. |  | Orders by status; From revenue to profit; Revenue by category; Checkout; Orders from each channel to each category; Revenue by category and year |
| **Row** | A number by a category. |  | Revenue by product |
| **Combo** | Two numbers by a category; two numbers by time. |  |  |
| **Waterfall** | A number by a category; a number by month or another unit of time; a number by bins; rows with a time and a number. | A number that adds up, such as a count or a sum; averages and distinct counts do not. |  |

## Part of a whole

| Chart | Draws, at the least | Also needs | Chosen by itself for |
| --- | --- | --- | --- |
| **Pie** | A number by a category; rows with a number and a category. | A number that adds up, such as a count or a sum; averages and distinct counts do not. Numbers that are zero or more. At least two values to compare. |  |
| **Funnel** | A number by a category; rows with a number and a category. | Numbers that are zero or more. |  |
| **Treemap** | A number by a category; rows with a number and a category. | A number that adds up, such as a count or a sum; averages and distinct counts do not. Numbers that are zero or more. |  |
| **Sunburst** | A number by two categories. | A number that adds up, such as a count or a sum; averages and distinct counts do not. Numbers that are zero or more. |  |

## Distribution and relation

| Chart | Draws, at the least | Also needs | Chosen by itself for |
| --- | --- | --- | --- |
| **Scatter** | A number by bins; two numbers by a category; two numbers by time; rows with two numbers. | At least three rows to show how two numbers relate. |  |
| **Histogram** | A number by bins; rows with a number. | A number that adds up, such as a count or a sum; averages and distinct counts do not. | Orders by total, in $20 bins |
| **Box plot** | Rows with a number and a category. |  |  |
| **Heatmap** | A number by two categories; a number by time and a category. |  |  |

## Flow and other

| Chart | Draws, at the least | Also needs | Chosen by itself for |
| --- | --- | --- | --- |
| **Sankey** | A number by two categories. | A number that adds up, such as a count or a sum; averages and distinct counts do not. |  |
| **Radar** | A number by a category; rows with a number and a category. | A grouping with 3 to 24 values for the spokes. |  |
| **Candlestick** | Four numbers by time: an open, a high, a low, and a close. |  |  |
| **Map of points** | A latitude and a longitude; rows with a latitude and a longitude. |  | Customers by city |
