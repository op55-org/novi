# Chart types

<!-- Written by `pnpm docs:reference` from the code. Change what it is written from, not this page. -->

The charts of the picker, in its order. What a chart needs is what the
picker says beside one that does not fit the answer. While the type is
**Automatic**, Novi chooses; the last column has examples of what each
chart is chosen for. [Choose a chart](../questions/charts.md) says when to
use which.

## Tables

| Chart | What it needs | Chosen by itself for |
| --- | --- | --- |
| **Table** | Any answer. | Orders, as rows; 400 orders; Orders by weekday and hour |
| **Pivot table** | Needs a number to measure. Needs exactly two groupings: one down, one across. | Orders and revenue by category and status |

## Numbers

| Chart | What it needs | Chosen by itself for |
| --- | --- | --- |
| **Number** | Needs a number to show. | Revenue this year; Delivered on time |
| **Trend** | Needs a number grouped by a time unit, such as revenue by month. Needs one row per period: group by one time unit alone. |  |
| **Gauge** | Needs a number to show on a dial. |  |
| **Progress** | Needs a number to show against a goal. |  |

## Time and comparison

| Chart | What it needs | Chosen by itself for |
| --- | --- | --- |
| **Line** | Needs a number to measure. Needs a grouping, such as a date or a category, and a number to measure. | Revenue by month; Revenue by month and category; Revenue and orders by month; Euro to dollar, by week |
| **Area** | Needs a number to measure. Needs a grouping, such as a date or a category, and a number to measure. |  |
| **Bar** | Needs a number to measure. Needs a grouping, such as a date or a category, and a number to measure. | Orders by status; From revenue to profit; Revenue by category; Checkout; Orders from each channel to each category; Revenue by category and year |
| **Row** | Needs a number to measure. Needs a grouping of names, such as a category, and a number to measure. Needs a second grouping that is not a time, to split by: its rows would be drawn over each other. | Revenue by product |
| **Combo** | Needs two numbers to measure, such as revenue and orders. Needs times grouped by a unit, such as by day: a bar at each single time is too thin to see. Needs one grouping: each number is drawn once per value. |  |
| **Waterfall** | Needs a number to measure. Needs one grouping: a step for each value. Needs a grouping of steps and a number for each. Needs a number that adds up, such as a count or a sum; averages and distinct counts do not. |  |

## Part of a whole

| Chart | What it needs | Chosen by itself for |
| --- | --- | --- |
| **Pie** | Needs a number to measure. Needs one grouping: a slice per value. Needs a grouping of names, such as a category, to slice by. Needs a number that adds up, such as a count or a sum; averages and distinct counts do not. Needs numbers that are zero or more. |  |
| **Funnel** | Needs a number to measure. Needs one grouping: a step per value. Needs a grouping of steps, such as the stages of a checkout. Needs numbers that are zero or more. |  |
| **Treemap** | Needs a number to measure. Needs a grouping of names, such as a category. Needs a number that adds up, such as a count or a sum; averages and distinct counts do not. Needs numbers that are zero or more. |  |
| **Sunburst** | Needs a number to measure. Needs a grouping of names, such as a category. Needs a number that adds up, such as a count or a sum; averages and distinct counts do not. Needs two or three groupings of names, one inside another. Needs numbers that are zero or more. |  |

## Distribution and relation

| Chart | What it needs | Chosen by itself for |
| --- | --- | --- |
| **Scatter** | Needs two numbers: one across, one up. |  |
| **Histogram** | Needs numbers grouped into bins, or rows with a number to bin. | Orders by total, in $20 bins |
| **Box plot** | Needs rows with a number and a grouping of names. Needs rows, not a summary: each box shows how one group's values spread. |  |
| **Heatmap** | Needs a number to measure. Needs exactly two groupings: one across, one down. |  |

## Flow and other

| Chart | What it needs | Chosen by itself for |
| --- | --- | --- |
| **Sankey** | Needs a number to measure. Needs two groupings of names: where flows start, and where they go. Needs a number that adds up, such as a count or a sum; averages and distinct counts do not. |  |
| **Radar** | Needs a number to measure. Needs a grouping with 3 to 24 values for the spokes. |  |
| **Candlestick** | Needs a time grouping and an open, high, low, and close. Needs four numbers: an open, a high, a low, and a close. |  |
| **Map of points** | Needs a latitude and a longitude. | Customers by city |
